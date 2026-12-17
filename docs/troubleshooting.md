## Troubleshooting the browser bridge

- `host_unavailable`: the stdio MCP connection stays open, but the Chrome-owned host is not reachable yet. Open Chrome with the extension enabled and retry the same tool call; restarting the MCP client is unnecessary. Run `browsermcp doctor` if it stays unavailable.
- `browser_unavailable`: no extension connected. Run `doctor`. Chrome must be running with the browsermcp extension enabled; the runtime is spawned by Chrome through Native Messaging (`browsermcp setup` configures the browser connection).
- A protocol revision mismatch in `doctor` blocks browser commands before dispatch. Update the host and extension together; their lifecycle response schemas must agree.
- `dialog_open`: a native JavaScript dialog is blocking the tab. Register `page.on('dialog', d => d.accept())` (or `d.dismiss()`) and repeat the action, or answer it from `pending` in the embedded browser.
- Empty tab lists after finalize are normal. A closed page does not mean the browser disconnected: `page.goto(url)` or claim a tab again.
