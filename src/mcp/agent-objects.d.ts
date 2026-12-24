/**
 * The objects browser_run_code binds besides Playwright's `page`, `context` and `expect`. docs/api-reference.md is
 * generated from this file (scripts/gen-api-reference.mjs); the implementation is src/mcp/js-playwright.mjs and
 * src/api/pw-host.ts.
 */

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

declare const user: User;
declare const session: Session;
declare const pending: Pending;
declare const chrome: Chrome;
declare const webmcp: WebMCP;
