const defaults = {
  baseUrl: "http://localhost:1234/v1",
  model: "local-model",
  temperature: 0.1,
  groupingPrompt: "Use broad, useful groups rather than many narrow categories. Prefer groups such as YouTube, AI, Homelabbing, Work, Shopping, and Personal when they fit. Keep the number of groups low and avoid splitting tabs by individual subject unless clearly necessary."
};
const $ = (id) => document.getElementById(id);

(async () => {
  const settings = await chrome.storage.local.get(defaults);
  $("baseUrl").value = settings.baseUrl;
  $("temperature").value = settings.temperature;
  $("groupingPrompt").value = settings.groupingPrompt;
  $("manualModel").value = settings.model === "local-model" ? "" : settings.model;
  await loadModels(settings.model);
})();

$("baseUrl").addEventListener("change", () => loadModels($("baseUrl").value.trim()));
$("refreshModels").addEventListener("click", () => loadModels($("baseUrl").value.trim()));

async function loadModels(selectedModel = "") {
  $("modelStatus").textContent = "Loading models from LM Studio…";
  const response = await chrome.runtime.sendMessage({ type: "list-models", baseUrl: $("baseUrl").value.trim() });
  const select = $("model");
  select.innerHTML = "";
  if (!response?.ok || !response.models.length) {
    select.innerHTML = '<option value="">No models returned</option>';
    $("modelStatus").textContent = response?.error || "No models were returned. You can enter an identifier manually below.";
    return;
  }
  response.models.forEach((model) => {
    const option = document.createElement("option");
    option.value = model;
    option.textContent = model;
    select.appendChild(option);
  });
  if (response.models.includes(selectedModel)) select.value = selectedModel;
  $("modelStatus").textContent = `${response.models.length} model${response.models.length === 1 ? "" : "s"} available from LM Studio.`;
}

$("settingsForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const baseUrl = $("baseUrl").value.trim().replace(/\/$/, "");
  const selectedModel = $("model").value.trim();
  const manualModel = $("manualModel").value.trim();
  const model = manualModel || selectedModel;
  const temperature = Math.min(1, Math.max(0, Number($("temperature").value) || 0.1));
  const groupingPrompt = $("groupingPrompt").value.trim() || defaults.groupingPrompt;
  if (!/^https?:\/\//i.test(baseUrl) || !model) {
    $("modelStatus").textContent = "Enter or select a model before saving.";
    return;
  }
  await chrome.storage.local.set({ baseUrl, model, temperature, groupingPrompt });
  $("saved").textContent = "Saved";
  setTimeout(() => { $("saved").textContent = ""; }, 1800);
});
