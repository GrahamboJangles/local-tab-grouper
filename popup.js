const api = globalThis.browser ?? chrome;
const state = { tabs: [], groups: [] };
let followLatestOutput = true;

init();

async function init() {
  const settings = await api.storage.local.get({ baseUrl: "http://localhost:1234/v1", model: "local-model" });
  $("#modelLabel").textContent = `Model: ${settings.model}`;
  $("#settingsButton").addEventListener("click", () => api.runtime.openOptionsPage());
  $("#scanButton").addEventListener("click", scanOrResume);
  $("#allWindowsButton").addEventListener("click", consolidateAllWindows);
  $("#pauseButton").addEventListener("click", () => sendControl("pause-generation"));
  $("#stopButton").addEventListener("click", () => sendControl("stop-generation"));
  $("#applyButton").addEventListener("click", apply);
  $("#streamOutput").addEventListener("scroll", handleStreamScroll);
  $("#streamBottomButton").addEventListener("click", followStreamBottom);
  api.runtime.onMessage.addListener((message) => {
    if (message?.type === "generation-update") renderState(message.state);
  });
  const response = await api.runtime.sendMessage({ type: "get-generation-state" });
  if (response?.ok) renderState(response.state);
}

async function scanOrResume() {
  const current = await api.runtime.sendMessage({ type: "get-generation-state" });
  if (current?.state?.status === "paused" && Array.isArray(current.state.tabs)) {
    await startGeneration(current.state.tabs, "Resuming grouping…", current.state.mode || "current-window", current.state.targetWindowId || null);
    return;
  }
  await scan();
}

async function scan() {
  resetStreamFollow();
  setBusy("Reading tabs…", "Collecting eligible tabs from the current window.");
  $("#applyButton").classList.add("hidden");
  $("#groups").innerHTML = "";
  $("#streamOutput").textContent = "";
  try {
    const allTabs = await api.tabs.query({ currentWindow: true });
    state.tabs = allTabs.filter((tab) => tab.id !== undefined && /^https?:\/\//i.test(tab.url || ""));
    if (state.tabs.length < 2) throw new Error("At least two http(s) tabs are needed to make groups.");
    await startGeneration(state.tabs, "Starting one local model prediction…", "current-window", null);
  } catch (error) {
    setError(error.message);
  }
}

async function consolidateAllWindows() {
  resetStreamFollow();
  setBusy("Reading all windows…", "Collecting tabs and existing group names from every normal browser window.");
  $("#applyButton").classList.add("hidden");
  $("#groups").innerHTML = "";
  $("#streamOutput").textContent = "";
  try {
    const targetWindow = await api.windows.getCurrent();
    const windows = await api.windows.getAll({ populate: true, windowTypes: ["normal"] });
    const existingGroups = await api.tabGroups.query({});
    const groupById = new Map(existingGroups.map((group) => [group.id, group.title || "Untitled existing group"]));
    const tabs = windows.flatMap((window) => (window.tabs || [])
      .filter((tab) => tab.id !== undefined && /^https?:\/\//i.test(tab.url || ""))
      .map((tab) => ({
        id: tab.id,
        title: tab.title || "Untitled",
        url: tab.url,
        sourceWindowId: window.id,
        existingGroup: tab.groupId >= 0 ? groupById.get(tab.groupId) || null : null
      })));
    if (tabs.length < 2) throw new Error("At least two http(s) tabs are needed across the open windows.");
    await startGeneration(tabs, `Starting one prediction across ${windows.length} windows…`, "all-windows", targetWindow.id);
  } catch (error) {
    setError(error.message);
  }
}

async function startGeneration(tabs, title, mode = "current-window", targetWindowId = null) {
  setBusy(title, "The job continues in the background if this popup closes.");
  const response = await api.runtime.sendMessage({ type: "start-generation", tabs, mode, targetWindowId });
  if (!response?.ok) {
    setError(response?.error || "Could not start generation.");
    return;
  }
  renderState(response.state);
}

async function sendControl(type) {
  const response = await api.runtime.sendMessage({ type });
  if (response?.ok) renderState(response.state);
  else setError(response?.error || "Could not control generation.");
}

async function apply() {
  const current = await api.runtime.sendMessage({ type: "get-generation-state" });
  const generation = current?.state || { groups: state.groups };
  $("#applyButton").disabled = true;
  setBusy(generation.mode === "all-windows" ? "Consolidating windows…" : "Applying groups…", generation.mode === "all-windows" ? "Moving eligible tabs into this window and creating native groups." : "Creating native browser tab groups.");
  try {
    const response = await api.runtime.sendMessage({ type: "apply-groups", state: generation });
    if (!response?.ok) throw new Error(response?.error || "Could not apply groups.");
    const skipped = response.result?.skippedIds?.length || 0;
    const successTitle = generation.mode === "all-windows" ? "Windows consolidated" : "Groups applied";
    const successMessage = generation.mode === "all-windows"
      ? (skipped ? `Done. ${skipped} tab${skipped === 1 ? " was" : "s were"} unavailable and left untouched; the remaining tabs were consolidated.` : "Eligible tabs are now in this window with native groups.")
      : (skipped ? `Groups applied. ${skipped} unavailable tab${skipped === 1 ? " was" : "s were"} skipped.` : "Your tabs are now organized in native tab groups.");
    setReady(successTitle, successMessage);
    $("#applyButton").classList.add("hidden");
  } catch (error) {
    setError(error.message);
    $("#applyButton").disabled = false;
  }
}

function renderState(generation) {
  if (!generation) return;
  state.tabs = generation.tabs || state.tabs;
  state.groups = generation.groups || [];
  state.mode = generation.mode || state.mode || "current-window";
  const status = generation.status || "idle";
  const allWindows = generation.mode === "all-windows";
  const running = status === "running";
  const paused = status === "paused";
  const completed = status === "completed";
  const failed = status === "error";

  $("#streamOutput").textContent = decodedStreamText(generation, completed);
  updateStreamScroll();
  $("#streamPanel").classList.toggle("hidden", !generation.content && !running && !paused && !completed && !failed);
  $("#streamMode").textContent = running ? "Decoding plan" : paused ? "Paused" : completed ? "Decoded" : failed ? "Error" : "Idle";

  if (running) {
    setBusy(allWindows ? "Consolidating tabs…" : "Grouping tabs…", "Streaming model output. This continues if the popup closes.");
    $("#pauseButton").classList.remove("hidden");
    $("#stopButton").classList.remove("hidden");
    $("#scanButton").classList.add("hidden");
    $("#allWindowsButton").classList.add("hidden");
    $("#applyButton").classList.add("hidden");
  } else if (paused) {
    setStatus("Generation paused", "Choose Resume to start one fresh prediction, or Stop to discard it.", "busy");
    $("#pauseButton").classList.add("hidden");
    $("#stopButton").classList.remove("hidden");
    $("#scanButton").classList.remove("hidden");
    $("#allWindowsButton").classList.add("hidden");
    $("#scanButton").textContent = "Resume";
    $("#applyButton").classList.add("hidden");
  } else if (completed) {
    renderGroups();
    setReady(`Preview ready: ${state.groups.length} groups`, allWindows ? "Review the plan, then consolidate into this window." : "Review the suggested groups, then choose Apply groups.");
    $("#scanButton").classList.remove("hidden");
    $("#allWindowsButton").classList.toggle("hidden", allWindows);
    $("#scanButton").textContent = "Analyze current window";
    $("#pauseButton").classList.add("hidden");
    $("#stopButton").classList.add("hidden");
    $("#applyButton").textContent = allWindows ? "Consolidate into this window" : "Apply groups";
    $("#applyButton").classList.remove("hidden");
  } else if (failed) {
    setError(generation.error || "Generation failed.");
    $("#scanButton").classList.remove("hidden");
    $("#allWindowsButton").classList.remove("hidden");
    $("#scanButton").textContent = "Try again";
    $("#pauseButton").classList.add("hidden");
    $("#stopButton").classList.add("hidden");
  } else {
    setReady("Ready to scan", "LM Studio stays local. Nothing is sent to a cloud service.");
    $("#scanButton").classList.remove("hidden");
    $("#allWindowsButton").classList.remove("hidden");
    $("#scanButton").textContent = "Analyze current window";
    $("#pauseButton").classList.add("hidden");
    $("#stopButton").classList.add("hidden");
  }
}

function decodedStreamText(generation, completed) {
  const sections = [];
  if (generation.reasoning) sections.push(`Reasoning trace:\n${generation.reasoning}`);
  const parsed = tryParseGroupingJson(generation.content);
  if (parsed?.groups?.length) {
    const byId = new Map((generation.tabs || []).map((tab) => [tab.id, tab]));
    const decoded = parsed.groups.map((group) => {
      const ids = Array.isArray(group.tabIds) ? group.tabIds : [];
      const titles = ids.map((id) => byId.get(Number(id))?.title || `Tab ${id}`);
      return `${group.name || "Unnamed group"} (${titles.length})\n  ${titles.join("\n  ")}`;
    }).join("\n\n");
    sections.push(`Decoded grouping plan:\n${decoded}`);
  } else if (generation.content) {
    sections.push(`Receiving compact grouping plan…\n${generation.content.length} final-response characters received.`);
  } else if (!generation.reasoning) {
    sections.push("Waiting for the compact grouping plan…");
  }
  return sections.join("\n\n");
}

function tryParseGroupingJson(content) {
  if (!content) return null;
  const cleaned = content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try { return JSON.parse(cleaned); } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try { return JSON.parse(match[0]); } catch { return null; }
  }
}

function resetStreamFollow() {
  followLatestOutput = true;
  $("#streamBottomButton").classList.add("hidden");
  $("#streamOutput").scrollTop = $("#streamOutput").scrollHeight;
}

function handleStreamScroll() {
  const output = $("#streamOutput");
  const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
  followLatestOutput = atBottom;
  $("#streamBottomButton").classList.toggle("hidden", atBottom);
}

function updateStreamScroll() {
  const output = $("#streamOutput");
  if (followLatestOutput) output.scrollTop = output.scrollHeight;
  const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
  $("#streamBottomButton").classList.toggle("hidden", atBottom);
}

function followStreamBottom() {
  followLatestOutput = true;
  const output = $("#streamOutput");
  output.scrollTop = output.scrollHeight;
  $("#streamBottomButton").classList.add("hidden");
}

function renderGroups() {
  const byId = new Map(state.tabs.map((tab) => [tab.id, tab]));
  $("#summary").textContent = `${state.tabs.length} tabs analyzed${state.mode === "all-windows" ? " across all windows" : ""} · No changes made yet`;
  $("#summary").classList.remove("hidden");
  $("#groups").innerHTML = state.groups.map((group) => `
    <article class="group-card" style="--group-color: ${colorHex(group.color)}">
      <div class="group-head"><span class="group-name">${escapeHtml(group.name)}</span><span class="group-count">${group.tabIds.length} tabs</span></div>
      <ul class="tab-list">${group.tabIds.map((id) => `<li title="${escapeHtml(byId.get(id)?.title || "")}">${escapeHtml(byId.get(id)?.title || "Untitled")}</li>`).join("")}</ul>
    </article>
  `).join("");
}

function setBusy(title, message) { setStatus(title, message, "busy"); $("#scanButton").disabled = true; $("#allWindowsButton").disabled = true; }
function setReady(title, message) { setStatus(title, message, ""); $("#scanButton").disabled = false; $("#allWindowsButton").disabled = false; }
function setError(message) { setStatus("Could not complete", message, "error"); $("#scanButton").disabled = false; $("#allWindowsButton").disabled = false; }
function setStatus(title, message, type) { $("#statusTitle").textContent = title; $("#statusMessage").textContent = message; $("#statusDot").className = `status-dot ${type}`; }
function colorHex(color) { return ({ blue: "#7095ff", red: "#ef7777", yellow: "#e8bf63", green: "#6fce91", pink: "#dc83be", purple: "#a88ae8", cyan: "#62c7d6", grey: "#8d99aa" })[color] || "#7095ff"; }
function escapeHtml(value) { return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char])); }
function $(selector) { return document.querySelector(selector); }
