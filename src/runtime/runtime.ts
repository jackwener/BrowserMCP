import type { BrowserBackend } from '../backends/backend.js';
import type { ManagedRuntimePage } from '../backends/managed-page.js';
/**
 * Runtime — the resident kernel: per-MCP-session state and page backends.
 * Lives inside the Chrome-spawned host. The stdio launcher proxies to this runtime.
 */
import type { ObserveResult } from '../api/tab.js';
import { EventEmitter } from 'node:events';
import type { ExtensionBridge } from '../host/bridge.js';
import type { BrowserEvent } from '../protocol.js';
import { PROTOCOL_REVISION, type BrowserFeature } from '../protocol.js';
import { createExtensionPage } from '../backends/extension-page.js';
import type { RuntimePage } from '../backends/page-types.js';
import type { JsSession } from '../mcp/js-session.js';

export type Backend = 'extension' | 'electron' | 'none';

export interface RuntimeOptions {
  bridge?: ExtensionBridge | null;
  backend?: BrowserBackend;
  cursor?: boolean;
  log?: (msg: string) => void;
}

export interface SessionState {
  id: string;
  name?: string;
  createdAt: number;
  browserPage?: RuntimePage;
  browserPagePromise?: Promise<RuntimePage>;
  /** One page object per tab (same bridge, own identity); the session page above carries no tab and serves session-scope calls. */
  pages: Map<string, RuntimePage>;
  /** Per-tab serialization of page operations. */
  tabLocks: Map<string, Promise<void>>;
  capabilities: Set<string>;
  js?: JsSession;
  observationSeq: number;
  /** Most recent immutable observation per tab; replaced on fresh capture, cleared on release. */
  observations: Map<string, ObserveResult>;
  webmcpCatalogs: Map<string, string>;
  /** Document namespace → frame route, shared by handles for the same tab. */
  refFrames: Map<string, Map<string, import('../protocol.js').FrameStep[]>>;
  lastObserve: Map<string, { id: string; text: string }>;
  /** Network entries seen per tab, with monotonically increasing sequence numbers for cursor-based reads. */
  netLog: Map<string, { seq: number; entries: Array<Record<string, unknown> & { seq: number }>; seen: Set<string>; bodyChars: number }>;
  /** Side effects seen in this session, in order; each js call reports the ones recorded while it ran. */
  changes: { seq: number; entries: Array<SessionChange & { seq: number }> };
  /** Secret field values seen in this session's tabs; removed from every tool result (see shared/redact.ts). */
  secrets: Set<string>;
  /** Tabs this session flagged as needing the user (reportIssue); cleared when the agent next uses the tab. */
  attention: Map<string, PageIssue & { atRun: number }>;
  /** Last failed tab.act per tab, so a following evaluate or dom click on that tab is reported as a fallback. */
  actFailures: Map<string, { run: number; code: string; target?: string }>;
  finalized: boolean;
  /** The page `page` names at the start of each js call (Playwright API); the last one opened, claimed or brought to front. */
  current?: string;
  /** Per tab: Playwright-style short refs (e12) ↔ the page module's document-scoped element ids. */
  refAliases: Map<string, { toShort: Map<string, string>; toLong: Map<string, string>; next: number }>;
  /** Per tab: the last mouse position set through page.mouse. */
  mouse: Map<string, { x: number; y: number }>;
  /** Per tab: when its secret fields were last scanned (reads within a second reuse that scan). */
  secretScans: Map<string, number>;
  /**
   * `remote`: an agent on another computer. Its js cells execute in the session's sandboxed guest, never in this
   * process, and the backend lets it work only in web pages. Set once, at creation.
   */
  caller: 'local' | 'remote';
  /** Tool calls of this session running now (the MCP server's run()): what makes it busy in doctor(). */
  calls: number;
}

/** A problem a page shows the agent: detected from the main document's HTTP status, or reported by the agent with tab.reportIssue. */
export type IssueCode = 'auth_required' | 'blocked' | 'rate_limited' | 'http_error' | 'error_page';
export interface PageIssue { code: IssueCode; source: 'detected' | 'agent'; url?: string; status?: number; retryAfterMs?: number; note?: string }
export type SessionChange =
  | { kind: 'opened'; tab: string; tabId: number; url?: string }
  | { kind: 'closed'; tab: string; tabId: number }
  | { kind: 'navigated'; tab: string; url?: string }
  | { kind: 'dialog'; tab: string; dialogType: string; message?: string }
  | { kind: 'issue'; tab: string; issue: PageIssue }
  | { kind: 'toolError'; error: ToolError }
  | { kind: 'fallback'; fallback: ToolFallback }
  | { kind: 'action'; tab: string; since?: number; action: ActionNote; download?: { tab: string; afterSequence: number; started: Array<{ seq: number; guid?: string; url: string; suggestedFilename: string }> } };
/** An action outcome the agent should know about: no effect, an unverified fill, tabs it opened, a download, a page still loading. */
export interface ActionNote { call: string; effect?: string; verified?: false; actual?: string; settled?: false; pendingRequests?: number; opened?: Array<{ page?: string; url?: string }>; download?: string[] }
const MAX_CHANGES = 200;
/** An error a browser API call raised during a js call, whether or not the code caught it. */
export interface ToolError { code: string; api: string; tab?: string; action?: string; target?: string; retryable: boolean }
/** The code took another route after a tool failed on the same tab, e.g. tab.act failed and tab.evaluate followed. */
export interface ToolFallback { from: string; to: string; tab: string; code: string; target?: string }
/** What a js call's result reports about tool friction; absent when nothing failed. */
export interface ToolFriction { toolErrors?: ToolError[]; fallbacks?: ToolFallback[] }
/** Reported with each js call that caused it. Absent fields mean nothing of that kind happened. */
export interface ChangeSummary {
  opened?: Array<{ tab: string; url?: string }>;
  navigated?: Array<{ tab: string; url?: string }>;
  closed?: string[];
  dialogs?: Array<{ tab: string; type: string; message?: string }>;
  issues?: Array<PageIssue & { tab: string }>;
  /** Actions whose outcome needs a look: no effect, a fill that did not stick, tabs opened, downloads, a page still loading. */
  actions?: ActionNote[];
}

export interface DoctorReport {
  backend: Backend;
  browser: { connected: boolean; features: BrowserFeature[] };
  extension: { connected: boolean; protocolMatches: boolean | null; protocolWarning: string | null; version: string | null; protocolRevision: number | null; hostProtocolRevision: number; features: BrowserFeature[] };
  /** Every session connected now, idle or not. */
  sessions: number;
  /**
   * Sessions at work now, of every client: a call of a tool that uses the browser running (not browser_docs), or
   * JavaScript still running or draining.
   */
  busySessions: number;
  /** Tabs some session holds now (claimed or opened by it), of every session: a count only, never which or whose. */
  claimedTabs: number;
  cursor: boolean;
}

export interface RuntimeEvents {
  'browser-event': [BrowserEvent];
  'features-changed': [BrowserFeature[]];
  log: [string];
}

export class Runtime extends EventEmitter<RuntimeEvents> {
  readonly sessions = new Map<string, SessionState>();
  bridge: ExtensionBridge | null;
  private readonly browserBackend?: BrowserBackend;
  private readonly unsubscribeBackend?: () => void;
  readonly cursorEnabled: boolean;
  readonly startedAt = Date.now();

  constructor(opts: RuntimeOptions = {}) {
    super();
    this.bridge = opts.bridge ?? null;
    this.browserBackend = opts.backend;
    this.cursorEnabled = opts.cursor ?? false;
    if (opts.log) this.on('log', opts.log);
    const onEvent = (e: BrowserEvent): void => {
      if ('page' in e && e.page && 'session' in e) {
        const id = e.session.replace(/^mcp:/, ''); const state = this.sessions.get(id);
        if (e.kind === 'tab_closed' || e.kind === 'tab_released' || e.kind === 'tab_detached' || e.kind === 'tab_attached') this.forgetPage(id, e.page);
        if ((e.kind === 'tab_closed' || e.kind === 'tab_released') && state?.current === e.page) state.current = undefined;
        if (e.kind === 'tab_navigated' && state) for (const key of state.lastObserve.keys()) if (key.startsWith(`${e.page}:`)) state.lastObserve.delete(key);
        if (state) {
          if (e.kind === 'tab_created') this.recordChange(id, { kind: 'opened', tab: e.page, tabId: e.tabId, ...(e.url && { url: e.url }) });
          else if (e.kind === 'tab_closed') { this.recordChange(id, { kind: 'closed', tab: e.page, tabId: e.tabId }); this.clearAttention(id, e.page); }
          else if (e.kind === 'tab_released') this.clearAttention(id, e.page);
          else if (e.kind === 'tab_navigated') this.recordChange(id, { kind: 'navigated', tab: e.page, ...(e.url && { url: e.url }) });
        }
      }
      if (e.kind === 'dialog' && e.page) {
        for (const state of this.sessions.values()) if (state.pages.has(e.page) || state.changes.entries.some(c => 'tab' in c && c.tab === e.page)) { this.recordChange(state.id, { kind: 'dialog', tab: e.page, dialogType: e.dialogType, ...(e.message && { message: e.message.slice(0, 200) }) }); break; }
      }
      this.emit('browser-event', e);
    };
    this.bridge?.on('event', onEvent);
    this.unsubscribeBackend = this.browserBackend?.subscribe(onEvent);
    this.bridge?.on('hello', () => this.emit('features-changed', this.features()));
    this.bridge?.on('close', () => { for (const s of this.sessions.values()) { s.browserPage = undefined; s.pages.clear(); } this.emit('features-changed', []); });
  }

  backend(): Backend {
    if (this.browserBackend) return this.browserBackend.available ? this.browserBackend.kind : 'none';
    if (this.bridge?.connected) return 'extension';
    return 'none';
  }
  async browserCommand(action: import('../protocol.js').Command['action'], params: Partial<import('../protocol.js').Command> = {}): Promise<{ data: unknown }> {
    if (this.browserBackend?.command) return this.browserBackend.command(action, params);
    if (this.bridge) return this.bridge.send(action, params);
    throw Object.assign(new Error('This browser capability is unavailable'), { code: 'capability_unavailable' });
  }

  browserAvailable(): boolean { return this.backend() !== 'none'; }
  features(): BrowserFeature[] { if (this.browserBackend) return this.browserBackend.features(); return this.bridge?.connected ? this.bridge.extensionFeatures : []; }
  hasFeature(feature: BrowserFeature): boolean { return this.features().includes(feature); }

  session(id: string): SessionState {
    let s = this.sessions.get(id);
    if (!s) {
      s = { id, createdAt: Date.now(), pages: new Map(), tabLocks: new Map(), capabilities: new Set(), observationSeq: 0, observations: new Map(), refFrames: new Map(), webmcpCatalogs: new Map(), lastObserve: new Map(), netLog: new Map(), changes: { seq: 0, entries: [] }, secrets: new Set(), attention: new Map(), actFailures: new Map(), finalized: false, caller: 'local', calls: 0, refAliases: new Map(), mouse: new Map(), secretScans: new Map() };
      this.sessions.set(id, s);
    }
    return s;
  }

  /** One interactive browser page per MCP session (tabs are page identities on it). */
  async getBrowserPage(sessionId: string): Promise<RuntimePage> {
    const s = this.session(sessionId);
    if (s.browserPage) return s.browserPage;
    if (!s.browserPagePromise) {
      s.browserPagePromise = this.createPage({ session: `mcp:${sessionId}` }).then((p) => { s.browserPage = p; return p; }).finally(() => { s.browserPagePromise = undefined; });
    }
    return s.browserPagePromise;
  }

  /** The page object bound to one tab of a session: commands carry the tab's identity, nothing is switched or shared. */
  async pageFor(sessionId: string, pageId: string): Promise<RuntimePage> {
    const s = this.session(sessionId);
    const existing = s.pages.get(pageId);
    if (existing) return existing;
    const page = await this.createPage({ session: `mcp:${sessionId}`, page: pageId });
    s.pages.set(pageId, page);
    return page;
  }
  recordChange(sessionId: string, change: SessionChange): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const log = state.changes;
    log.entries.push({ ...change, seq: ++log.seq });
    if (log.entries.length > MAX_CHANGES) log.entries.splice(0, log.entries.length - MAX_CHANGES);
  }
  /** The agent says the tab needs the user (login, block, error page). The embedding browser shows it; the next use of the tab clears it. */
  flagAttention(sessionId: string, page: { id: string; tabId?: number }, issue: PageIssue, atRun: number): void {
    const state = this.session(sessionId);
    state.attention.set(page.id, { ...issue, atRun });
    this.emit('browser-event', { kind: 'attention', session: `mcp:${sessionId}`, page: page.id, ...(page.tabId !== undefined && { tabId: page.tabId }), reason: issue.code, waiting: true, ...(issue.url && { url: issue.url }), ...(issue.note && { note: issue.note }) });
  }
  clearAttention(sessionId: string, pageId: string, tabId?: number): void {
    const state = this.sessions.get(sessionId);
    const issue = state?.attention.get(pageId);
    if (!state || !issue) return;
    state.attention.delete(pageId);
    this.emit('browser-event', { kind: 'attention', session: `mcp:${sessionId}`, page: pageId, ...(tabId !== undefined && { tabId }), reason: issue.code, waiting: false });
  }
  /** What happened in this session since change `from`: tabs opened/closed/navigated, dialogs, issues and action notes. */
  changesSince(sessionId: string, from: number): ChangeSummary | undefined {
    const state = this.sessions.get(sessionId);
    if (!state) return undefined;
    const entries = state.changes.entries.filter((c) => c.seq > from);
    const opened = new Map<string, { tab: string; url?: string }>();
    const navigated = new Map<string, { tab: string; url?: string }>();
    const closed: string[] = []; const dialogs: Array<{ tab: string; type: string; message?: string }> = []; const issues: Array<PageIssue & { tab: string }> = []; const actions: ActionNote[] = [];
    for (const c of entries) {
      if (c.kind === 'opened') opened.set(c.tab, { tab: c.tab, ...(c.url && { url: c.url }) });
      else if (c.kind === 'navigated') {
        const into = opened.get(c.tab) ?? navigated.get(c.tab) ?? { tab: c.tab };
        if (c.url) into.url = c.url;
        if (!opened.has(c.tab)) navigated.set(c.tab, into);
      } else if (c.kind === 'closed') { if (!closed.includes(c.tab)) closed.push(c.tab); }
      else if (c.kind === 'dialog') dialogs.push({ tab: c.tab, type: c.dialogType, ...(c.message && { message: c.message }) });
      // A click whose navigation committed after the action's own wait still navigated: not "no effect".
      else if (c.kind === 'action') { if (!(c.action.effect === 'none' && entries.some(n => n.kind === 'navigated' && n.tab === c.tab && n.seq > (c.since ?? c.seq)))) actions.push(c.action); }
      else if (c.kind === 'toolError' || c.kind === 'fallback') continue;
      else if (c.kind === 'issue' && !issues.some((i) => i.tab === c.tab && i.code === c.issue.code && i.url === c.issue.url && i.source === c.issue.source)) issues.push({ tab: c.tab, ...c.issue });
    }
    const summary: ChangeSummary = {
      ...(opened.size && { opened: [...opened.values()] }),
      ...(navigated.size && { navigated: [...navigated.values()] }),
      ...(closed.length && { closed }),
      ...(dialogs.length && { dialogs: dialogs.slice(0, 8) }),
      ...(issues.length && { issues: issues.slice(0, 8) }),
      ...(actions.length && { actions: actions.slice(-8) }),
    };
    return Object.keys(summary).length ? summary : undefined;
  }
  /** Open browser decisions for this session, compact: answer with browser.pending.resolve(id, answer). */
  pendingFor(sessionId: string): Array<{ id: string; kind: string; title: string; tabId?: number; choices?: string[]; fields?: Record<string, string> }> | undefined {
    if (!this.browserBackend?.pendingFor || !this.browserBackend.available) return undefined;
    let items;
    try { items = this.browserBackend.pendingFor(`mcp:${sessionId}`); } catch { return undefined; }
    if (!items.length) return undefined;
    return items.slice(0, 8).map(({ id, kind, title, tabId, choices, fields }) => ({ id, kind, title, ...(tabId !== undefined && { tabId }), ...(choices?.length && { choices }),
      ...(fields && Object.keys(fields).length && { fields: Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, `${field.type}${field.required ? '' : '?'}`])) }) }));
  }
  /** Tool errors and fallbacks recorded since change `from`, in call order. Repeats of one error collapse into a count. */
  frictionSince(sessionId: string, from: number): ToolFriction | undefined {
    const state = this.sessions.get(sessionId);
    if (!state) return undefined;
    const toolErrors: Array<ToolError & { count?: number }> = []; const fallbacks: ToolFallback[] = [];
    for (const c of state.changes.entries) {
      if (c.seq <= from) continue;
      if (c.kind === 'toolError') {
        const last = toolErrors[toolErrors.length - 1];
        if (last && last.code === c.error.code && last.api === c.error.api && last.tab === c.error.tab && last.target === c.error.target && last.action === c.error.action) last.count = (last.count ?? 1) + 1;
        else toolErrors.push({ ...c.error });
      } else if (c.kind === 'fallback') fallbacks.push(c.fallback);
    }
    if (!toolErrors.length && !fallbacks.length) return undefined;
    return { ...(toolErrors.length && { toolErrors: toolErrors.slice(0, 12) }), ...(fallbacks.length && { fallbacks: fallbacks.slice(0, 8) }) };
  }
  /**
   * Secret field values in this session's tabs now, added to the ones seen before: a password typed earlier can still
   * sit in a captured request body after the page moved on. A tab that does not answer quickly (a dialog is open, it is
   * loading) is skipped this time.
   */
  async sessionSecrets(sessionId: string): Promise<Set<string>> {
    const state = this.sessions.get(sessionId);
    if (!state) return new Set([...this.knownSecrets.keys(), ...this.observedSecrets]);
    await Promise.all([...state.pages.values()].map((p) => this.scanSecrets(sessionId, p, 800)));
    return this.knownSecrets.size || this.observedSecrets.size ? new Set([...state.secrets, ...this.knownSecrets.keys(), ...this.observedSecrets]) : state.secrets;
  }
  /**
   * Remember the secret field values on one page. Tab operations call this before they run: a submit, navigation or
   * close in the same js call would otherwise remove the field before the result is redacted.
   */
  async scanSecrets(sessionId: string, page: RuntimePage, timeoutMs = 500): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const values = await Promise.resolve().then(() => (page.secretValues ? page.secretValues(timeoutMs) : page.pageCall('secretValues', undefined, timeoutMs) as Promise<string[]>)).catch(() => [] as string[]);
    for (const v of Array.isArray(values) ? values : []) if (typeof v === 'string' && v.length >= 4 && state.secrets.size < 256) state.secrets.add(v);
  }
  /** Every secret any session has seen plus the host's: for host outputs that do not pass through a tool result. */
  allSecrets(): Set<string> {
    const out = new Set([...this.knownSecrets.keys(), ...this.observedSecrets]);
    for (const state of this.sessions.values()) for (const v of state.secrets) out.add(v);
    return out;
  }
  /** Secret values the browser saw outside any session (the user submitted a form): newest kept, at most 512. */
  private observedSecrets = new Set<string>();
  /**
   * Record secret field values the browser itself observed, e.g. a password the user typed and submitted in a tab no
   * agent touched. They are redacted from every session's output for the life of this process.
   */
  noteSecrets(values: Iterable<string>): void {
    for (const v of values) {
      if (typeof v !== 'string' || v.length < 4) continue;
      this.observedSecrets.delete(v); this.observedSecrets.add(v);
      if (this.observedSecrets.size > 512) this.observedSecrets.delete(this.observedSecrets.values().next().value as string);
    }
  }
  /** Secrets the host already knows (stored credentials): redacted everywhere, including frames the page scan cannot read. */
  private knownSecrets = new Map<string, number>();
  /** Redact these values from every session's tool results until the returned function is called. Values under 4 characters are ignored. */
  addSecrets(values: Iterable<string>): () => void {
    const added = [...new Set(values)].filter((v) => typeof v === 'string' && v.length >= 4);
    for (const v of added) this.knownSecrets.set(v, (this.knownSecrets.get(v) ?? 0) + 1);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      for (const v of added) { const n = (this.knownSecrets.get(v) ?? 1) - 1; if (n > 0) this.knownSecrets.set(v, n); else this.knownSecrets.delete(v); }
    };
  }
  forgetPage(sessionId: string, pageId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.observations.delete(pageId);
    state.refFrames.delete(pageId);
    state.pages.delete(pageId);
    state.tabLocks.delete(pageId);
    for (const cache of [state.webmcpCatalogs, state.lastObserve]) {
      for (const key of cache.keys()) if (key.startsWith(`${pageId}:`)) cache.delete(key);
    }
  }

  private async createPage(opts: { session: string; page?: string }): Promise<RuntimePage> {
    if (this.browserBackend) return this.browserBackend.createPage(opts);
    const backend = this.backend();
    if (backend === 'extension' && this.bridge) return createExtensionPage(this.bridge, opts);
    throw Object.assign(new Error('No browser backend is connected'), { code: 'browser_unavailable', hint: 'Run `browsermcp doctor`. Chrome with the browsermcp extension must be running.' });
  }

  isManagedPage(page: RuntimePage): page is ManagedRuntimePage { return typeof (page as ManagedRuntimePage).claim === 'function'; }

  async closeSession(id: string, opts: { finalize?: boolean } = {}): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return;
    await s.js?.dispose();
    this.sessions.delete(id);
    const page = s.browserPage;
    if (page && opts.finalize !== false && !s.finalized) {
      try {
        if (this.isManagedPage(page)) await page.finalize([], { closing: true });
        else await page.closeWindow();
      } catch (err) { this.emit('log', `finalize on close failed: ${(err as Error).message}`); }
    }
  }

  async shutdown(): Promise<void> {
    for (const id of [...this.sessions.keys()]) await this.closeSession(id);
    this.unsubscribeBackend?.();
    await this.browserBackend?.dispose();
  }

  /**
   * Sessions that are only connected count in `sessions` alone, so a caller can tell idle clients from busy ones.
   * The status request itself is a docs call, which is not work (usesBrowser), so it never makes its caller busy.
   */
  doctor(): DoctorReport {
    let busySessions = 0;
    for (const s of this.sessions.values()) {
      if (s.calls > 0 || (s.js && s.js.status().state !== 'idle')) busySessions++;
    }
    // Without a backend that knows its holders, the tabs each session has a page object for.
    const claimedTabs = this.browserBackend?.claimedTabs?.() ?? [...this.sessions.values()].reduce((n, s) => n + s.pages.size, 0);
    return {
      backend: this.backend(),
      browser: { connected: this.browserAvailable(), features: this.features() },
      extension: { connected: Boolean(this.bridge?.connected), protocolMatches: this.backend() === 'electron' ? null : Boolean(this.bridge?.protocolMatches), protocolWarning: this.bridge?.protocolWarning ?? null, version: this.bridge?.extensionVersion ?? null, protocolRevision: this.bridge?.protocolRevision ?? null, hostProtocolRevision: PROTOCOL_REVISION, features: this.features() },
      sessions: this.sessions.size,
      busySessions,
      claimedTabs,
      cursor: this.cursorEnabled,
    };
  }
}
