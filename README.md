# Local Tab Grouper

Local Tab Grouper is a Manifest V3 extension for Chrome, Brave, and other Chromium-based browsers. It sends the titles and URLs of eligible tabs in the current window to a locally running LM Studio OpenAI-compatible endpoint, renders a preview, and only creates native browser Tab Groups after the user explicitly chooses **Apply groups**.

## Features

The extension uses a preview-first workflow, validates the model's compact JSON grouping plan, and decodes the plan locally into group names and tab assignments. **Consolidate all windows** collects eligible tabs from every normal browser window, includes existing native group titles as context for the model, previews the unified plan, and then moves the eligible tabs into the window where the popup was opened before creating the new groups. The live reasoning trace remains visible in the popup, while the final response is kept compact and decoded locally into the readable plan. The live-output panel follows the newest text automatically by default; scrolling upward pauses following and reveals a **Follow latest output** button that returns the panel to the bottom. The request stays local, grouping is limited to `http` and `https` tabs, every eligible tab is preserved by placing unassigned tabs into an `Other tabs` group, and browser-native group colors are supported. Generation is owned by the background worker, so the popup can be closed and reopened without losing the current job. The extension starts at most one model prediction at a time, streams progress into the popup, and provides Pause and Stop controls. Pause cancels the current request and Resume starts one fresh prediction using the same tab set.

## Setup

1. Start LM Studio's local server and load an instruction-following model. Enable the OpenAI-compatible API and **enable CORS** in the LM Studio server settings. If using the CLI, start it with `lms server start --cors`. Browser extensions send a CORS preflight before the JSON POST; without CORS enabled, LM Studio logs an `OPTIONS` request but the extension cannot continue to the actual request.
2. Open `chrome://extensions` in Chrome or `brave://extensions` in Brave.
3. Enable **Developer mode**, choose **Load unpacked**, and select this directory.
4. Open the extension's Settings page and enter the LM Studio base URL, normally `http://localhost:1234/v1`, together with the exact loaded model identifier.
5. Use the model dropdown to load and select a model returned by LM Studio. The list can be refreshed; a manual model identifier is also supported.
6. Edit **Grouping instructions** to describe your preferred organization. The default favors broad groups such as YouTube, AI, Homelabbing, Work, Shopping, and Personal, but you can replace it with your own categories and rules.
7. Open a window containing at least two normal web tabs. Open the extension, choose **Analyze current window**, review the preview, and choose **Apply groups**. To merge tabs from every normal window into the current window, choose **Consolidate all windows**, review the preview, and choose **Consolidate into this window**. Browser-internal pages, extension pages, local files, and other non-HTTP(S) tabs are excluded because Chromium does not allow them to be handled like ordinary web tabs. Consolidation is best-effort: if a tab is closed or becomes unavailable during a large move, it is skipped and the remaining tabs continue being moved and grouped.

## Local API expectation

The extension calls:

```text
POST http://localhost:1234/v1/chat/completions
```

The request uses the original OpenAI-compatible JSON body with a system message and a user message containing tab IDs, titles, and URLs. The default temperature is 0.1. To reduce latency, the prompt includes `/no_think` and explicit fast-mode instructions, which are recognized by many Qwen-style reasoning models. The model is asked to return JSON in this form:

```json
{
  "groups": [
    {
      "name": "Research",
      "color": "blue",
      "tabIds": [123, 456]
    }
  ]
}
```

## Privacy and safety

Only the current window's eligible `http(s)` tabs are sent to the configured local endpoint. The extension does not transmit data to a cloud service. Browser-internal pages such as `chrome://`, `brave://`, extension pages, and local files are excluded. Applying groups is a separate, explicit action; analyzing tabs does not change the browser.

The model response is sanitized before use: unknown tab IDs are discarded, duplicate assignments are removed, group counts are capped, colors are restricted to the browser's supported palette, and missing tabs are retained in `Other tabs`.

## Troubleshooting

If the extension reports a CORS or preflight error, enable CORS in LM Studio's server settings and restart the server. If using the CLI, run `lms server start --cors`. Confirm that LM Studio's local server is running, that the base URL does not include `/chat/completions`, and that the browser allows the configured local origin. If the server rejects the model, copy the identifier from LM Studio's server or model list. If the model returns prose instead of JSON, use a stronger instruction-following model or a model with reliable JSON output support. The extension preserves the original request format and adds fast-mode instructions plus response parsing safeguards. `/no_think` is model/template-dependent; if a particular model ignores it, selecting a non-thinking instruct model in LM Studio will usually provide the largest speed improvement.

## File layout

| File | Purpose |
|---|---|
| `manifest.json` | Permissions, popup, options page, and service worker registration |
| `popup.html` / `popup.css` / `popup.js` | Preview UI and explicit apply workflow |
| `background.js` | Model discovery, single streaming generation job, response validation, and native tab grouping |
| `options.html` / `options.js` | Local LM Studio configuration and editable grouping prompt |
