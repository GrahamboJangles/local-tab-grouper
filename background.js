const DEFAULTS = {
  baseUrl: "http://localhost:1234/v1",
  model: "local-model",
  temperature: 0.1,
  groupingPrompt: "Use broad, useful groups rather than many narrow categories. Prefer groups such as YouTube, AI, Homelabbing, Work, Shopping, and Personal when they fit. Keep the number of groups low and avoid splitting tabs by individual subject unless clearly necessary."
};

let activeController = null;
let activeJobId = null;
let cancelMode = null;

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(DEFAULTS);
  await chrome.storage.local.set({ ...DEFAULTS, ...current });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "start-generation") {
    startGeneration(message.tabs, message.mode || "current-window", message.targetWindowId)
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "get-generation-state") {
    getGenerationState().then((state) => sendResponse({ ok: true, state }));
    return true;
  }
  if (message?.type === "pause-generation" || message?.type === "stop-generation") {
    cancelGeneration(message.type === "pause-generation" ? "paused" : "stopped")
      .then((state) => sendResponse({ ok: true, state }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "apply-groups") {
    applyGroups(message.state || { groups: message.groups })
      .then((result) => sendResponse({ ok: true, result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "list-models") {
    listModels(message.baseUrl)
      .then((models) => sendResponse({ ok: true, models }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
});

async function startGeneration(tabs, mode = "current-window", targetWindowId = null) {
  const existing = await getGenerationState();
  if (existing.status === "running") throw new Error("A grouping generation is already running.");
  if (!Array.isArray(tabs) || tabs.length < 2) throw new Error("At least two http(s) tabs are needed to make groups.");

  const jobId = crypto.randomUUID();
  activeJobId = jobId;
  cancelMode = null;
  const state = {
    jobId,
    status: "running",
    mode,
    targetWindowId,
    tabs,
    groups: [],
    content: "",
    reasoning: "",
    error: "",
    startedAt: Date.now(),
    updatedAt: Date.now()
  };
  await saveState(state);
  runGeneration(state).catch(async (error) => {
    const latest = await getGenerationState();
    if (latest.jobId !== jobId || latest.status !== "running") return;
    await saveState({ ...latest, status: "error", error: error.message, updatedAt: Date.now() });
  });
  return state;
}

async function runGeneration(state) {
  const settings = await chrome.storage.local.get(DEFAULTS);
  if (!settings.model || settings.model === "local-model") throw new Error("Choose a loaded LM Studio model in Settings first.");
  const compactTabs = state.tabs.map(({ id, title, url, sourceWindowId, existingGroup }) => ({ id, title: title || "Untitled", url, sourceWindowId, existingGroup: existingGroup || null }));
  const prompt = [
    "/no_think",
    "Fast mode: do not explain your reasoning or list your analysis. Decide internally and emit only the compact grouping plan.",
    settings.groupingPrompt || DEFAULTS.groupingPrompt,
    "Return JSON only, with this exact shape: {\"groups\":[{\"name\":\"short title\",\"color\":\"blue\",\"tabIds\":[123]}]}.",
    "Every tab ID must appear exactly once. Use at most 8 groups. Prefer fewer, broader groups when the user's instructions call for that. Valid colors: grey, blue, red, yellow, green, pink, purple, cyan.",
    "Do not include commentary, descriptions, explanations, markdown fences, or tabs not present in the input. The JSON object is the complete grouping plan; list only group names, colors, and tab IDs.",
    JSON.stringify(compactTabs)
  ].join("\n");

  activeController = new AbortController();
  const response = await fetch(`${settings.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: settings.model,
      temperature: Number(settings.temperature) || 0.1,
      stream: true,
      messages: [
        { role: "system", content: "You are a precise browser tab organization assistant. Respond immediately with only the requested JSON object; do not include analysis, planning, or a chain of thought." },
        { role: "user", content: prompt }
      ]
    }),
    signal: activeController.signal
  });
  if (!response.ok) throw new Error(`LM Studio returned HTTP ${response.status}. Is the local server running and CORS enabled?`);
  if (!response.body) throw new Error("LM Studio did not return a streaming response body.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop() || "";
    for (const event of events) await consumeStreamEvent(event, state.jobId);
  }
  if (buffer.trim()) await consumeStreamEvent(buffer, state.jobId);
  activeController = null;

  const latest = await getGenerationState();
  if (latest.jobId !== state.jobId || latest.status !== "running") return;
  const content = normalizeContent(latest.content);
  if (!content) {
    if (latest.reasoning) throw new Error("The model streamed reasoning but no final JSON. Try a non-thinking instruct model or keep /no_think enabled.");
    throw new Error("LM Studio returned no final message content.");
  }
  const groups = validateGroups(parseJson(content), state.tabs.map((tab) => tab.id));
  await saveState({ ...latest, status: "completed", groups, updatedAt: Date.now() });
}

async function consumeStreamEvent(event, jobId) {
  const dataLines = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  for (const data of dataLines) {
    if (!data || data === "[DONE]") continue;
    let payload;
    try { payload = JSON.parse(data); } catch { continue; }
    const delta = payload?.choices?.[0]?.delta || {};
    const latest = await getGenerationState();
    if (latest.jobId !== jobId || latest.status !== "running") return;
    const next = {
      ...latest,
      content: latest.content + normalizeContent(delta.content),
      reasoning: latest.reasoning + normalizeContent(delta.reasoning_content),
      updatedAt: Date.now()
    };
    await saveState(next);
  }
}

async function cancelGeneration(mode) {
  const state = await getGenerationState();
  if (state.status !== "running") return state;
  cancelMode = mode;
  if (activeController) activeController.abort();
  const next = { ...state, status: mode, updatedAt: Date.now() };
  await saveState(next);
  return next;
}

async function getGenerationState() {
  const result = await chrome.storage.local.get({ generationState: { status: "idle", groups: [], content: "", reasoning: "", error: "" } });
  return result.generationState;
}

async function saveState(state) {
  await chrome.storage.local.set({ generationState: state });
  try { await chrome.runtime.sendMessage({ type: "generation-update", state }); } catch { /* popup may be closed */ }
}

async function listModels(baseUrl) {
  const settings = await chrome.storage.local.get(DEFAULTS);
  const endpoint = String(baseUrl || settings.baseUrl).replace(/\/$/, "") + "/models";
  const response = await fetch(endpoint);
  if (!response.ok) throw new Error(`LM Studio returned HTTP ${response.status} while listing models.`);
  const payload = await response.json();
  return Array.isArray(payload?.data) ? payload.data.map((model) => model.id).filter(Boolean) : [];
}

function normalizeContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => typeof part === "string" ? part : part?.text || "").join("");
  return "";
}

function parseJson(content) {
  const cleaned = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try { return JSON.parse(cleaned); } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("The model response was not valid JSON. Try a model with reliable JSON output.");
    try { return JSON.parse(match[0]); } catch { throw new Error("The model response was not valid JSON."); }
  }
}

function validateGroups(result, expectedIds) {
  const allowedColors = new Set(["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan"]);
  if (!result || !Array.isArray(result.groups) || result.groups.length === 0) throw new Error("The model returned no groups.");
  const expected = new Set(expectedIds);
  const seen = new Set();
  const groups = result.groups.slice(0, 8).map((group, index) => {
    const tabIds = Array.isArray(group.tabIds) ? group.tabIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && expected.has(id) && !seen.has(id)) : [];
    tabIds.forEach((id) => seen.add(id));
    return { name: String(group.name || `Group ${index + 1}`).slice(0, 40), color: allowedColors.has(group.color) ? group.color : "blue", tabIds };
  }).filter((group) => group.tabIds.length > 0);
  const missing = expectedIds.filter((id) => !seen.has(id));
  if (missing.length) groups.push({ name: "Other tabs", color: "grey", tabIds: missing });
  if (!groups.length) throw new Error("The model did not assign any usable tabs.");
  return groups;
}

async function applyGroups(generation) {
  const groups = generation?.groups;
  if (!Array.isArray(groups) || !groups.length) throw new Error("There are no groups to apply.");
  const validColors = new Set(["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan"]);
  const targetWindowId = generation.mode === "all-windows" ? generation.targetWindowId : null;
  const skippedIds = [];
  const availableIds = new Set();
  const allIds = [...new Set(groups.flatMap((group) => group.tabIds).filter((id) => Number.isInteger(id)))];

  if (targetWindowId !== null && targetWindowId !== undefined) {
    const targetWindow = await chrome.windows.get(targetWindowId);
    if (!targetWindow || targetWindow.type !== "normal") throw new Error("The target window is no longer available.");
    for (const id of allIds) {
      try {
        const tab = await chrome.tabs.get(id);
        await chrome.tabs.move(id, { windowId: targetWindowId, index: -1 });
        availableIds.add(id);
      } catch {
        skippedIds.push(id);
      }
    }
  } else {
    for (const id of allIds) {
      try { await chrome.tabs.get(id); availableIds.add(id); } catch { skippedIds.push(id); }
    }
  }

  let appliedGroups = 0;
  for (const group of groups) {
    const ids = group.tabIds.filter((id) => Number.isInteger(id) && availableIds.has(id));
    if (!ids.length) continue;
    let groupId;
    try {
      groupId = await chrome.tabs.group({ tabIds: ids, ...(targetWindowId !== null && targetWindowId !== undefined ? { createProperties: { windowId: targetWindowId } } : {}) });
    } catch {
      // A large batch can change while it is being grouped. Retry one tab at a time.
      for (const id of ids) {
        try {
          const singleGroupId = await chrome.tabs.group({ tabIds: [id], ...(targetWindowId !== null && targetWindowId !== undefined ? { createProperties: { windowId: targetWindowId } } : {}) });
          await chrome.tabGroups.update(singleGroupId, { title: String(group.name || "Grouped tabs").slice(0, 40), color: validColors.has(group.color) ? group.color : "blue", collapsed: false });
          appliedGroups++;
        } catch { skippedIds.push(id); }
      }
      continue;
    }
    await chrome.tabGroups.update(groupId, { title: String(group.name || "Grouped tabs").slice(0, 40), color: validColors.has(group.color) ? group.color : "blue", collapsed: false });
    appliedGroups++;
  }
  return { skippedIds: [...new Set(skippedIds)], movedCount: targetWindowId !== null && targetWindowId !== undefined ? availableIds.size : 0, appliedGroups };
}
