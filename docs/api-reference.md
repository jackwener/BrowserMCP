## API reference (generated from code — do not edit)

`browser_run_code` binds Playwright's `page`, `context` and `expect`, with the members below (names, parameters, defaults and results as in Playwright 1.63.0; `*` marks a BrowserMCP addition). A Playwright member that is not listed fails with `not_supported`. For one member's signature: browser_docs {topic:"api", member:"Locator.click"}; for a class: member:"Locator".

- **Page**: $$eval, $eval, addListener, ariaSnapshot, bringToFront, check, click, close, consoleMessages, content, context, dblclick, dispatchEvent, dragAndDrop, evaluate, fill, focus, frame, frameLocator, frames, getAttribute, getByAltText, getByLabel, getByPlaceholder, getByRef*, getByRole, getByTestId, getByText, getByTitle, goBack, goForward, goto, hover, innerHTML, innerText, inputValue, isChecked, isClosed, isDisabled, isEditable, isEnabled, isHidden, isVisible, keyboard, locator, mainFrame, mouse, off, on, once, opener, pageErrors, press, reload, removeAllListeners, removeListener, request, requests, screenshot, selectOption, setChecked, setDefaultNavigationTimeout, setDefaultTimeout, setInputFiles, tap, textContent, title, type, uncheck, url, viewportSize, waitForEvent, waitForFunction, waitForLoadState, waitForRequest, waitForResponse, waitForSelector, waitForTimeout, waitForURL
- **Frame**: $$eval, $eval, childFrames, content, evaluate, frameLocator, getByAltText, getByLabel, getByPlaceholder, getByRef*, getByRole, getByTestId, getByText, getByTitle, goto, isDetached, locator, name, page, parentFrame, title, url, waitForTimeout
- **Locator**: all, allInnerTexts, allTextContents, and, ariaSnapshot, blur, boundingBox, check, clear, click, contentFrame, count, dblclick, describe, dispatchEvent, dragTo, evaluate, evaluateAll, fill, filter, first, focus, frameLocator, getAttribute, getByAltText, getByLabel, getByPlaceholder, getByRef*, getByRole, getByTestId, getByText, getByTitle, highlight, hover, innerHTML, innerText, inputValue, isChecked, isDisabled, isEditable, isEnabled, isHidden, isVisible, last, locator, nth, or, page, press, pressSequentially, screenshot, scrollIntoViewIfNeeded, selectOption, selectText, setChecked, setInputFiles, tap, textContent, type, uncheck, waitFor
- **FrameLocator**: first, frameLocator, getByAltText, getByLabel, getByPlaceholder, getByRef*, getByRole, getByTestId, getByText, getByTitle, last, locator, nth, owner
- **BrowserContext**: addCookies, clearCookies, cookies, newCDPSession, newPage, pages, setDefaultNavigationTimeout, setDefaultTimeout, waitForEvent
- **Keyboard**: down, insertText, press, type, up
- **Mouse**: click, dblclick, down, move, up, wheel
- **Response**: allHeaders, body, finished, frame, headerValue, headers, json, ok, request, status, statusText, text, url
- **Request**: allHeaders, failure, frame, headers, isNavigationRequest, method, postData, postDataJSON, resourceType, response, url
- **APIRequestContext**: delete, fetch, get, head, patch, post, put
- **APIResponse**: body, dispose, headers, headersArray, json, ok, status, statusText, text, url
- **Dialog**: accept, defaultValue, dismiss, message, page, type
- **Download**: failure, page, path, saveAs, suggestedFilename, url
- **FileChooser**: isMultiple, page, setFiles
- **ConsoleMessage**: args, location, page, text, type

Differences from Playwright:
- `page` is the session's current page at the start of each call; `await page.goto(url)` opens a tab when the session has none. `context.pages()` lists this session's pages.
- Element handles (`$`, `elementHandle`, `evaluateHandle`) and request interception (`route`) do not exist; use locators and `page.requests()`.
- `page.request` sends requests from inside the page: it carries the page's cookies and follows its same-origin rules.
- Page listeners (`page.on`) run for 'dialog' and 'filechooser'; for other events use `page.waitForEvent(event)` started before the action.
- `page.screenshot()` returns the bytes and also shows the image in the result.
- Action timeout defaults to 5000 ms, navigation to 15000 ms (`page.setDefaultTimeout`). A locator that matches nothing on a page that has stopped changing fails after about 2 s, unless you pass a timeout.
- `page.getByRef('e12')` (or `page.locator('aria-ref=e12')`) targets the element a snapshot line `[ref=e12]` names.

BrowserMCP objects:

```ts
/** A tab the user has open in their own browser. */
interface UserTab {
  tabId: number;
  windowId: number;
  active: boolean;
  /** The user can see it now: in front in any window, or the other half of a split view. Check this, not `active`, before closing. Absent where the browser does not say. */
  visible?: boolean;
  /** Pinned in the browser's tab strip (closing one may lose the user's place); absent where the browser does not say. */
  pinned?: boolean;
  /** 'agent': an agent session opened it, ended, and could not close it (a leftover). 'user': all others, also tabs an agent opened and handed over. Tabs a session still holds are not listed. Absent where the browser does not say. */
  origin?: 'agent' | 'user';
  title?: string;
  url?: string;
  /** Not a plain tab: an extension popup/window/panel, or an embedding browser's little window / peek. */
  kind?: 'tab' | 'extension_popup' | 'extension_window' | 'extension_panel' | 'little_window' | 'peek';
  extensionName?: string;
  /** The embedding browser's space (profile) the tab belongs to. */
  space?: string;
  /** ready: loaded; load_required: discarded, loads when claimed. */
  availability?: 'ready' | 'load_required' | 'host_attachment_required';
}

/** The user's own browser tabs. Borrowing one makes it this session's `page` until it is released or the session finishes. */
interface User {
  /** Tabs the user has open that this session may borrow. `query` matches a substring of the URL or title. */
  tabs(options?: { query?: string; kind?: UserTab['kind']; limit?: number }): Promise<UserTab[]>;
  /** Borrow one: by tabId, the tab in front ({active: true}), or a unique url/title. It becomes `page`. */
  claim(tab: { tabId?: number; active?: true; url?: string; title?: string }): Promise<Page>;
  /**
   * Close user tabs by id without borrowing them. With `expect`, a tab closes only if every condition still holds right
   * before it closes (url compares exactly); otherwise it stays open and is in `failed`, and the others still close.
   */
  close(tabs: Array<number | { tabId: number; expect?: { url?: string; active?: boolean; visible?: boolean; pinned?: boolean; origin?: 'agent' | 'user' } }>): Promise<{ complete: boolean; closed: number[]; failed: Array<{ tabId: number; reason: string; code?: 'tab_unavailable' | 'expectation_failed' | 'close_failed'; mismatch?: Array<'url' | 'active' | 'visible' | 'pinned' | 'origin'> }> }>;
}

/** This agent session. */
interface Session {
  /** End the task: pages this session opened close, borrowed tabs go back to the user (left open), kept pages stay. */
  finish(options?: { keep?: Array<{ page: Page; as?: 'deliverable' | 'handoff' }> }): Promise<{ closed: number; returnedToUser: number; kept: number; failed?: Array<{ page: string; reason: string }> }>;
  /** Mark a page to stay open when the session finishes: 'deliverable' for the user, 'handoff' to keep using it next turn. */
  keep(page: Page, as?: 'deliverable' | 'handoff'): Promise<void>;
  /** Give a page back to the user now; it stays open. */
  release(page: Page): Promise<void>;
  /** Tell the user this page needs them (a login wall or captcha, a block, an error page). The browser shows which tab. */
  reportIssue(page: Page, code: 'auth_required' | 'blocked' | 'error_page', options?: { note?: string }): Promise<{ reported: string; tab: string }>;
  /** Name this session's tabs for the user, e.g. '🔎 Flight search'. */
  name(name: string): Promise<void>;
}

/** Something the browser waits on the agent for: a page dialog, a file chooser, an extension install, a permission prompt, an HTTP login, a certificate error. Embedded browser only. */
interface PendingDecision {
  id: string;
  kind: 'js_dialog' | 'file_chooser' | 'extension_install' | 'permission' | 'http_auth' | 'certificate' | 'external_protocol' | 'device_chooser' | string;
  title: string;
  detail?: Record<string, unknown>;
  /** The answers it takes, e.g. ['accept', 'dismiss'] or ['select', 'cancel']. */
  choices?: string[];
  /** Fields an answer may carry, e.g. files for a file chooser. */
  fields?: Record<string, unknown>;
  tabId?: number;
}
interface Pending {
  list(): Promise<PendingDecision[]>;
  /** Answer one, e.g. resolve(id, { choice: 'accept' }) or resolve(id, { choice: 'select', files: ['/abs/path'] }). */
  resolve(id: string, answer: { choice: string; [field: string]: unknown }): Promise<{ resolved: PendingDecision; pending: PendingDecision[] }>;
}

/** chrome.* extension APIs of the user's browser (tabs, windows, tabGroups, bookmarks, history, downloads, cookies …). */
interface Chrome {
  /** call('tabs.query', [{ active: true }]) — positional arguments, JSON results. */
  call(method: string, args?: unknown[]): Promise<unknown>;
  /** Signature, parameters and permissions of one member, e.g. describe('tabGroups.update'). */
  describe(member: string): Promise<unknown>;
  /** Buffer an event, e.g. watch('tabs.onCreated'); read with stream.read(). */
  watch(event: string, options?: { capacity?: number }): Promise<{ read(options?: { limit?: number }): Promise<{ entries: unknown[]; hasMore: boolean }>; close(): Promise<void> }>;
}

/** Tools a page registers itself through WebMCP (navigator.modelContext). */
interface WebMCP {
  list(page: Page, options?: { name?: string }): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>>;
  call(page: Page, name: string, input?: Record<string, unknown>): Promise<unknown>;
}

declare const user: User;        // the user's own tabs
declare const session: Session;  // this agent session
declare const pending: Pending;  // embedded browser only
declare const chrome: Chrome;
declare const webmcp: WebMCP;
```
