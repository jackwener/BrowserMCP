/** How the session's code runs, by who the caller is (createSession(scope, { caller })). */
export const EMBEDDED_CALLER: Record<'local' | 'remote', string> = {
  local: 'The host opted into trusted Node execution: REPL and adapter code are not a security sandbox.',
  remote: `## Remote session
You are an agent on another computer. Every tool is available, and your js cells and the adapters you run execute in a browser sandbox: no Node (require, process, Buffer, files) and no network of their own; web APIs (URL, TextEncoder, crypto, atob/btoa, timers) work. Read sites through the page: tab.evaluate, tab.fetchJson, tab.network.
You work in web pages only. Refused with not_available_remotely: cookies, browser.chrome.call/describe, browser event subscriptions, downloads, file uploads, opening addresses other than http(s) and about:blank, extension and internal tabs (also once a page navigates to one), and page CDP outside input, emulation, page reads and the page's script world. Of pending items, only page dialogs (js_dialog) and HTTP logins (http_auth) are listed and yours to answer; the user decides the rest on that computer.
Adapters can be searched and run, not defined: tools.define/try/activate/remove are refused.`,
};

/** Backend-specific instructions: never send an embedded client through Chrome setup. */
export const EMBEDDED_DOCS: Record<string, string> = {
  instructions: `# Embedded BrowserMCP
Use existing site adapters for matching site tasks: sites_search finds commands and arguments; site_run executes them directly. No enabling step is needed. Use js as a persistent workspace for tasks not covered by an adapter. Pre-bound: helper, browser, sites, tools, recon, agent, session, nodeRepl.
Bundled adapters are available by default; the host may override sources or pass [] to load only application-created adapters. New adapters are stored under the application dataDir/adapters, never a global home directory.
The host application owns pages, workspace/profile selection, login sessions, and storage. No setup or extension installation is needed.
Registered tabs can be dormant; listing them does not load them. claimTab loads a dormant tab before returning. active reflects the host-selected tab, not keyboard focus.
Use tabs_list to discover and reuse a session tab, or claim_tab to acquire a registered tab. navigate_tab changes its URL in place; only open_tab creates a new page. close_tab closes an explicit session tab; release_tab leaves it open. tab_observe and tab_act use the same tabId. All these commands are available with identical schemas through helper in js and session.api.helper in the host. Observe, act, and verify the actual result. Await API calls. Copy refs from current observations.
The whole browser is operable, not only pages. Extension popups, extension windows and side panels, little windows and peek previews are targets like tabs: browser.user.openTabs({kind}) lists them with extensionName, claimTab takes them, and an action that opens one reports it in result.openedTabs (already in this session: browser.tabs.get(entry)).
Browser-level capabilities (extensions, downloads, site permissions, bookmarks, history, spaces/profiles) are browser.chrome.call(method, args) with Chrome's own method names where Chrome has one; browser.chrome.describe("*") lists every implemented method with its arguments.
Anything the browser waits on a decision for (JavaScript dialog, file chooser, extension install, permission, HTTP login, certificate error, external app) appears as \`pending\` in the js result; answer it with browser.pending.resolve(id, answer) using the item's choices and fields. A file chooser the page opens during your action (a click on an upload button) is pending for you: resolve with {choice:'select', files:[...]}, or {choice:'user'} to open the OS file dialog for the user; unanswered for 30 s, it opens there for the user. The user's own clicks always open the OS file dialog.
Use tab.cdp.send for page-scoped Chromium protocol operations. Browser-wide Target/Browser commands are not available.
Create and update adapters with tools.define, tools.try and tools.activate. A draft is inactive until verified and activated. Existing adapter code remains shared; execution follows the calling session's profile.
Finish with session_finish. Borrowed user tabs stay open. Use await tab.markDeliverable() for results and await tab.markHandoff() for later work; clearRetention() removes a mark. Full tab.id is required in explicit keep entries; invalid entries abort all cleanup. WebContents replacement preserves logical tab identity, ownership and marks. Read URLs with await tab.url(); list rows have URL snapshot fields. Keep deliverables explicitly; handoff pages keep usable handles until the session closes. Cleanup returns closed, released, retained and failed separately.
js_reset stops the REPL but already dispatched operations can still finish. Inspect doctor and the page before retrying a mutation.
{{caller}}
Read docs_get for API signatures and recovery guidance.`,
  'capabilities/chrome': `# Chrome API in the embedded browser
browser.chrome.call(method, argsArray), describe(member), and watch(event, options) are available.
browser.chrome.describe("*") lists every implemented method with argument names and a description: built-in tabs.query/get/create/update/remove/reload and cookies.getAll/get/set/remove, plus the browser-level methods the application provides (extensions via management.* and action.openPopup(extensionId), downloads.*, bookmarks.*, history.*, contentSettings.*, and application ones such as kaze.spaces.list).
Methods acting for an extension take its extensionId first, e.g. browser.chrome.call('action.openPopup', [id]). A call that opens a popup, window or options page returns { tab, tabId, kind, extensionId, ... }: it is already in this session, so const popup = await browser.tabs.get(result) then observe/act on it.
A method that switches to a space in another profile moves this session there: its tabs are released, and old tab handles fail with scope_changed.
Supported events: tabs.onCreated/onUpdated/onRemoved/onActivated. Events cover this session's registered pages; activation requires a host callback.
Use describe for positional argument names, semantics and availability. Unimplemented methods/options fail with capability_unavailable.
Only registered tabs in this session's scope are visible; another session's owned pages are excluded. A scope can span several profiles: each tab then lists its space, and keeps its own profile's logins. Tab ids are stable BrowserMCP logical identities, not Electron webContents ids. windowId is -1 because application tab/window layout is host-owned.
Cookie calls take an optional tabId to use that tab's profile; without it they use the host's default profile for this session. tab.cookies() on a Tab uses that tab's profile. Unsupported Chrome fields such as storeId and partitionKey are rejected.
Use browser.tabs.new and browser.user.claimTab when you need a Tab handle. A raw Chrome call returns a Chrome-shaped value, not a Tab.
A watch handle supports read({cursor,limit}) and close(). Reads report dropped/reset information. js_reset and session finalization release subscriptions.
Native Messaging, Chrome profiles, tabGroups and extension service workers are not involved.`,
  troubleshooting: `# Embedded recovery
Run doctor for runtime and JavaScript state. The host application supplies the backend; do not run CLI setup or install an extension.
tab_not_found: no registered tab matches. List browser.user.openTabs and use a reported tabId; active selection must be supplied by the host.
invalid_tab_id: malformed handle; use the full tab.id, not a variable name or numeric tabId.
page_released: claim the same tab again. tab_closed: the logical tab was removed. already_claimed: another session owns it. page_unavailable: the id is unknown or outside this session scope.
page_not_ready/stale_page: the host must restore or attach a live execution resource for this logical tab.
host_callback_failed/host_contract_violation: inspect the reported phase and tab state; correct the host callback.
load_cancelled/tab_load_timeout: loading was revoked or exceeded its deadline; inspect current ownership before retrying.
debugger_in_use: another debugger owns the target. Ask the host to release it; do not steal its attachment.
capability_unavailable: inspect browser.chrome.describe("*") or browser.capabilities.list; do not assume every Chrome API is implemented.
scope_changed: this session moved to another space/profile; list tabs again.
pending_not_found / pending_resolve_failed: list browser.pending again; see docs_get capabilities/pending.
command_outcome_unknown: inspect current page/site state before repeating a write.
cleanup_failed: the host could not close an owned page. Retry service cleanup after correcting the host callback.`,
};
