/** How the session's code runs, by who the caller is (createSession(scope, { caller })). */
export const EMBEDDED_CALLER: Record<'local' | 'remote', string> = {
  local: 'The host opted into trusted Node execution: browser_run_code is not a security sandbox.',
  remote: `## Remote session
You are an agent on another computer. Your code runs in a browser sandbox: no Node (require, process, Buffer, files) and no network of its own; web APIs (URL, TextEncoder, crypto, atob/btoa, timers) work. Read sites through the page: page.evaluate, page.request, page.requests().
You work in web pages only. Refused with not_available_remotely: cookies, chrome.call/describe/watch, downloads, file uploads, addresses other than http(s) and about:blank, extension and internal tabs (also once a page navigates to one), and CDP beyond input, emulation, page reads and the page's script world. Of pending items, only page dialogs (js_dialog) and HTTP logins (http_auth) are yours to answer; the user decides the rest on that computer.`,
};

/** Backend-specific instructions: never send an embedded client through Chrome setup. */
export const EMBEDDED_DOCS: Record<string, string> = {
  'capabilities/chrome': `## chrome.* in the embedded browser
chrome.call(method, args), chrome.describe(member) and chrome.watch(event) are available. chrome.describe("*") lists every implemented method: tabs.query/get/create/update/remove/reload, cookies.getAll/get/set/remove, and the browser-level methods the application provides (extensions via management.* and action.openPopup(extensionId), downloads.*, bookmarks.*, history.*, contentSettings.*, and application ones such as kaze.spaces.list).
Methods acting for an extension take its extensionId first: chrome.call('action.openPopup', [id]). A popup, extension window or options page it opens joins this session: it shows in ### Changes → opened and in context.pages(); start await context.waitForEvent('page') before the call to get it as a Page.
A method that switches to a space in another profile moves this session there: its pages are released and old Page objects fail with scope_changed.
Events: tabs.onCreated/onUpdated/onRemoved/onActivated for this session's registered pages.
Only registered tabs in this session's scope are visible. A scope can span several profiles: each tab lists its space and keeps its own profile's logins. Tab ids are stable logical identities; windowId is -1 (the application owns the layout).
Cookie calls take an optional tabId to use that tab's profile; context.cookies() uses the current page's profile. storeId and partitionKey are rejected. Unimplemented methods fail with capability_unavailable.`,
  troubleshooting: `## Embedded recovery
browser_docs {topic:"status"} shows the runtime and JavaScript state, and how many sessions are connected (sessions), at work now (busySessions: a call or JavaScript running) and how many tabs they hold (claimedTabs), counted over every client. The host application supplies the browser; there is no setup or extension to install.
tab_not_found: no registered tab matches; list user.tabs() and use a reported tabId. page_released: claim the tab again. already_claimed: another session owns it. page_unavailable: unknown or outside this session's scope.
page_not_ready/stale_page: the host must restore the tab. load_cancelled/tab_load_timeout: loading was revoked or timed out; check ownership before retrying.
debugger_in_use: another debugger owns the target; ask the host to release it.
capability_unavailable: chrome.describe("*") lists what is implemented.
scope_changed: this session moved to another space/profile; list tabs again.
pending_not_found / pending_resolve_failed: list pending again.
command_outcome_unknown: inspect the page before repeating a write.`,
};

/** What the embedded browser adds to the common instructions. */
export const EMBEDDED_NOTES = `## In this browser
The application owns pages, spaces/profiles, logins and storage. The user's tabs may be dormant; listing them does not load them, and user.claim loads one first. "active" is the application's selected tab.
The whole browser is operable: extension popups, extension windows and side panels, little windows and peek previews are listed by user.tabs({kind}) and borrowed like tabs. Browser-level work (extensions, downloads, permissions, bookmarks, history, spaces) goes through chrome.call with Chrome's method names; chrome.describe("*") lists them.
Anything the browser waits on (a dialog, file chooser, extension install, permission, HTTP login, certificate error, external app) appears under "Waiting for a decision"; answer it with pending.resolve(id, answer). A file chooser your action opens waits for you: {choice:'select', files:[...]}, or {choice:'user'} to let the user pick in the OS file dialog (it goes there by itself after 30 s). The user's own clicks always get the OS file dialog.
{{caller}}`;
