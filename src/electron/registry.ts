import { ActError } from '../shared/engine.js';
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { ActionError } from '../api/errors.js';
import type { BrowserEvent } from '../protocol.js';
import { TARGET_KINDS, type TargetKind } from '../shared/api-contract.js';
export { TARGET_KINDS, type TargetKind };

export interface PageScope { workspaceId: string; profileId: string }
/** Who a target belongs to and what opened it; all optional for ordinary tabs. */
export interface TargetMetadata {
  /** Default `tab`. */
  kind?: TargetKind;
  /** The extension that owns this surface (popup, window, panel, options page). */
  extensionId?: string;
  extensionName?: string;
  /** Handle (registerPage id) of the page whose action opened this target; an agent action on that page reports it in openedTabs. */
  opener?: string;
  /** Where the user sees this tab when one scope spans several (e.g. "Work · Profile B"); shown to the agent in openTabs. */
  space?: string;
}
export interface PageRegistration extends TargetMetadata {
  scope: PageScope;
  url: string;
  title?: string;
  contents?: WebContents;
  /** Pinned in the host's tab strip (Chrome's tab.pinned); updatePage keeps it current. */
  pinned?: boolean;
  /** On screen now though not the active page: the front tab of another window, the other half of a split view. The active page always counts as visible. */
  visible?: boolean;
  /** Resolve only after the host's restored page is ready. Honor cancellation when possible. */
  load?: (signal: AbortSignal) => Promise<WebContents>;
  /** Close the logical host tab, including when it has no WebContents. */
  close: () => Promise<void>;
  /**
   * Optional host check called only when a session closes unexpectedly (`closeSession` / disconnect, not explicit
   * `finish()`), before closing an unmarked agent-created tab that is not already active, visible, or pinned.
   * Returning truthy — or throwing / timing out — hands the tab to the user (`tab_released`, `origin: 'user'`)
   * instead of closing it.
   */
  keepOnClose?: () => boolean | Promise<boolean>;
}
export function hostFailure(error: unknown, phase: string, data: Record<string, unknown> = {}): ActionError {
  if (error instanceof ActionError) return new ActionError(error.code, error.message, error.hint, { ...error.data, ...data, phase: error.data?.phase ?? phase });
  // A coded page error (ActError: selector_ambiguous, not_found …) keeps its code, hint and candidates.
  if (error instanceof ActError) return new ActionError(error.code, error.message, error.hint, { ...error.extra, ...data, phase });
  return new ActionError('host_callback_failed', `Host ${phase} failed: ${error instanceof Error ? error.message : String(error)}`,
    'Inspect the host callback and page lifecycle; do not switch to a different tab to retry.',
    { ...data, phase, cause: error instanceof Error ? error.name : typeof error });
}

export interface PageSnapshot {
  handle: string;
  tabId: number;
  scope: PageScope;
  url: string;
  title: string;
  active: boolean;
  lifecycle: 'dormant' | 'loading' | 'ready';
  sessionId?: string;
  origin: 'user' | 'agent';
  retention: 'deliverable' | 'handoff' | null;
  webContentsId?: number;
  kind: TargetKind;
  extensionId?: string;
  extensionName?: string;
  opener?: string;
  space?: string;
  pinned: boolean;
  visible: boolean;
}
export interface EmbeddedPageEvent {
  kind: 'page_registered' | 'page_updated' | 'page_activated' | 'page_unregistered' | 'tab_created' | 'tab_acquired' | 'tab_released' | 'tab_closed' | 'tab_navigated' | 'tab_detached' | 'tab_attached';
  page: PageSnapshot;
  /** Public createSession().id; also present on release/close events. */
  sessionId?: string;
}
export interface RegisteredPage {
  id: string;
  tabId: number;
  contents?: WebContents;
  scope: PageScope;
  url: string;
  title: string;
  active: boolean;
  lifecycle: PageSnapshot['lifecycle'];
  load?: PageRegistration['load'];
  close: PageRegistration['close'];
  keepOnClose?: PageRegistration['keepOnClose'];
  loading?: Promise<ReadyPage>;
  controller?: AbortController;
  owner?: string;
  generation: number;
  closing?: boolean;
  origin: 'user' | 'agent';
  mark?: 'deliverable' | 'handoff';
  kind: TargetKind;
  extensionId?: string;
  extensionName?: string;
  opener?: string;
  space?: string;
  pinned: boolean;
  visible: boolean;
  cleanup(): void;
}
export type ReadyPage = RegisteredPage & { contents: WebContents };
/** The target fields every page listing reports: kind always, the rest only when set. */
export function targetMetadata(page: TargetMetadata & { kind: TargetKind }): { kind: TargetKind; extensionId?: string; extensionName?: string; opener?: string; space?: string } {
  return { kind: page.kind, ...(page.extensionId && { extensionId: page.extensionId }), ...(page.extensionName && { extensionName: page.extensionName }), ...(page.opener && { opener: page.opener }), ...(page.space && { space: page.space }) };
}
const sameScope = (a: PageScope, b: PageScope) => a.workspaceId === b.workspaceId && a.profileId === b.profileId;
const publicSession = (id?: string) => id?.replace(/^mcp:/, '');

/** Logical host tabs survive lazy loading; WebContents is an execution resource, not tab identity. */
export class PageRegistry {
  private readonly pages = new Map<string, RegisteredPage>();
  private readonly scopes = new Map<string, PageScope>();
  /** Scopes a session left through rebindSession, so a stale handle says why it stopped working. */
  private readonly leftScopes = new Map<string, PageScope[]>();
  private readonly listeners = new Set<(event: EmbeddedPageEvent) => void>();
  private nextTabId = 1;
  private readonly removed = new Map<string, { scope: PageScope; owner?: string }>();
  constructor(private readonly emit: (event: BrowserEvent) => void, private readonly validateContents?: (contents: WebContents, scope: PageScope) => void, private readonly log?: (message: string) => void) {}
  private validateScope(scope: PageScope): void {
    if (!scope || typeof scope.workspaceId !== 'string' || !scope.workspaceId.trim() || typeof scope.profileId !== 'string' || !scope.profileId.trim()) throw new ActionError('invalid_scope', 'workspaceId and profileId must be non-empty strings');
  }
  snapshot(page: RegisteredPage): PageSnapshot {
    return { handle: page.id, tabId: page.tabId, scope: { ...page.scope }, url: page.url, title: page.title, active: page.active, lifecycle: page.lifecycle, sessionId: publicSession(page.owner), origin: page.origin, retention: page.mark ?? null, ...(page.contents && { webContentsId: page.contents.id }), ...targetMetadata(page), visible: page.active || page.visible, pinned: page.pinned };
  }
  list(scope: PageScope): PageSnapshot[] { this.validateScope(scope); return [...this.pages.values()].filter(page => sameScope(page.scope, scope)).map(page => this.snapshot(page)); }
  subscribe(listener: (event: EmbeddedPageEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private notify(kind: EmbeddedPageEvent['kind'], page: RegisteredPage, session = page.owner): void {
    for (const listener of this.listeners) {
      try { listener({ kind, page: this.snapshot(page), sessionId: publicSession(session) }); }
      catch (error) { this.log?.(`Embedded event listener failed: ${String(error)}`); }
    }
  }
  private event(kind: 'tab_created' | 'tab_acquired' | 'tab_closed' | 'tab_released' | 'tab_navigated' | 'tab_detached' | 'tab_attached', page: RegisteredPage, session = page.owner): void {
    if (session) this.emit({ kind, session, page: page.id, tabId: page.tabId, url: page.url, title: page.title, origin: page.origin });
    this.notify(kind, page, session);
  }
  bindSession(id: string, scope: PageScope): void {
    this.validateScope(scope);
    if (this.scopes.has(id)) throw new ActionError('session_exists', 'Session scope is already bound');
    this.scopes.set(id, { ...scope });
  }
  scope(session: string): PageScope {
    const scope = this.scopes.get(session);
    if (!scope) throw new ActionError('session_closed', 'No host authorization exists for this session');
    return scope;
  }
  /** Move a bound session to another scope. The caller must release the session's tabs first. */
  rebindSession(id: string, scope: PageScope): void {
    this.validateScope(scope);
    const current = this.scope(id);
    if (sameScope(current, scope)) return;
    if (this.owned(id).length) throw new ActionError('session_busy', 'Release this session\'s tabs before changing its scope');
    const left = (this.leftScopes.get(id) ?? []).filter(item => !sameScope(item, current) && !sameScope(item, scope));
    this.leftScopes.set(id, [...left, { ...current }].slice(-8));
    this.scopes.set(id, { ...scope });
  }
  unbindSession(id: string): void { this.scopes.delete(id); this.leftScopes.delete(id); }
  /** A registered page by handle, without access checks. */
  find(id: string): RegisteredPage | undefined { return this.pages.get(id); }
  private hostPage(id: string): RegisteredPage {
    const page = this.pages.get(id);
    if (!page) throw new ActionError('page_unavailable', 'Page is no longer registered');
    return page;
  }
  register(input: PageRegistration, owner?: string): string {
    this.validateScope(input.scope);
    if (typeof input.url !== 'string' || (input.title !== undefined && typeof input.title !== 'string')) throw new ActionError('invalid_page', 'Page URL and title must be strings');
    if (input.pinned !== undefined && typeof input.pinned !== 'boolean') throw new ActionError('host_contract_violation', 'pinned must be a boolean');
    if (input.visible !== undefined && typeof input.visible !== 'boolean') throw new ActionError('host_contract_violation', 'visible must be a boolean');
    if (input.load !== undefined && typeof input.load !== 'function') throw new ActionError('host_contract_violation', 'load must be a function');
    if (typeof input.close !== 'function') throw new ActionError('host_contract_violation', 'close must be a function');
    if (input.keepOnClose !== undefined && typeof input.keepOnClose !== 'function') throw new ActionError('host_contract_violation', 'keepOnClose must be a function');
    const target = this.checkTarget(input, input.scope);
    const page: RegisteredPage = { id: randomUUID(), tabId: this.nextTabId++, scope: { ...input.scope }, url: input.url, title: input.title ?? '', active: false, generation: 0, lifecycle: 'dormant', load: input.load, close: input.close, keepOnClose: input.keepOnClose, owner, origin: owner ? 'agent' : 'user', ...target, visible: input.visible ?? false, pinned: input.pinned ?? false, cleanup() {} };
    if (input.contents) this.attach(page, input.contents);
    this.pages.set(page.id, page);
    this.notify('page_registered', page);
    if (owner) this.event('tab_created', page);
    return page.id;
  }
  private checkTarget(input: TargetMetadata, scope: PageScope): TargetMetadata & { kind: TargetKind } {
    const kind = input.kind ?? 'tab';
    if (!TARGET_KINDS.includes(kind)) throw new ActionError('host_contract_violation', `kind must be one of ${TARGET_KINDS.join(', ')}`);
    for (const key of ['extensionId', 'extensionName', 'opener', 'space'] as const) {
      if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key])) throw new ActionError('host_contract_violation', `${key} must be a non-empty string`);
    }
    if (kind.startsWith('extension_') && !input.extensionId) throw new ActionError('host_contract_violation', `A ${kind} target needs extensionId`);
    if (input.opener !== undefined) {
      const opener = this.pages.get(input.opener);
      if (!opener || !sameScope(opener.scope, scope)) throw new ActionError('host_contract_violation', 'opener must be the handle of a page registered in the same scope');
    }
    return { kind, ...(input.extensionId && { extensionId: input.extensionId }), ...(input.extensionName && { extensionName: input.extensionName }), ...(input.opener && { opener: input.opener }), ...(input.space && { space: input.space }) };
  }
  checkContents(contents: WebContents, scope: PageScope): void {
    if (!contents || ['isDestroyed', 'getURL', 'getTitle', 'on', 'once', 'removeListener', 'loadURL'].some(name => typeof (contents as unknown as Record<string, unknown>)[name] !== 'function')) {
      throw new ActionError('host_contract_violation', 'Host must supply a live Electron WebContents', 'Return WebContents from createPage/load, not a window, view, undefined, or a destroyed object.');
    }
    if (contents.isDestroyed()) throw new ActionError('stale_page', 'Host supplied a destroyed WebContents', 'Create or restore the execution resource for this same logical tab.');
    this.validateContents?.(contents, scope);
  }
  private attach(page: RegisteredPage, contents: WebContents): void {
    this.checkContents(contents, page.scope);
    if ([...this.pages.values()].some(other => other !== page && other.contents === contents)) throw new ActionError('page_registered', 'This WebContents is already registered');
    page.cleanup();
    page.contents = contents;
    page.lifecycle = contents.getURL() ? 'ready' : 'dormant';
    if (contents.getURL()) { page.url = contents.getURL(); page.title = contents.getTitle(); }
    const onNavigated = () => {
      if (!page.loading) page.lifecycle = 'ready';
      page.url = contents.getURL(); page.title = contents.getTitle();
      this.event('tab_navigated', page);
    };
    const onTitle = () => { page.title = contents.getTitle(); this.notify('page_updated', page); };
    const onDestroyed = () => {
      if (page.closing) this.unregister(page.id, 'tab_closed');
      else this.detach(page.id);
    };
    contents.once('destroyed', onDestroyed);
    contents.on('did-navigate', onNavigated);
    contents.on('did-navigate-in-page', onNavigated);
    contents.on('page-title-updated', onTitle);
    page.cleanup = () => {
      contents.removeListener('destroyed', onDestroyed);
      contents.removeListener('did-navigate', onNavigated);
      contents.removeListener('did-navigate-in-page', onNavigated);
      contents.removeListener('page-title-updated', onTitle);
    };
  }
  /** Rebind an execution resource without changing logical identity or ownership. */
  replace(id: string, contents: WebContents): void {
    const page = this.hostPage(id);
    this.checkContents(contents, page.scope);
    if ([...this.pages.values()].some(other => other !== page && other.contents === contents)) throw new ActionError('page_registered', 'WebContents is already registered');
    this.detach(id);
    this.hostPage(id); // A host observer may unregister the tab during detachment.
    this.attach(page, contents);
    this.event('tab_attached', page);
  }
  detach(id: string): void {
    const page = this.hostPage(id);
    page.generation++; page.controller?.abort(); page.controller = undefined; page.loading = undefined;
    page.cleanup(); page.contents = undefined; page.lifecycle = 'dormant';
    this.event('tab_detached', page);
  }
  mark(session: string, id: string, status: 'deliverable' | 'handoff' | null): void {
    const page = this.get(session, id);
    page.mark = status ?? undefined;
    this.notify('page_updated', page);
  }
  update(id: string, metadata: { url?: string; title?: string; extensionName?: string; space?: string; pinned?: boolean; visible?: boolean }): void {
    const page = this.hostPage(id);
    if (metadata.pinned !== undefined && typeof metadata.pinned !== 'boolean') throw new ActionError('host_contract_violation', 'pinned must be a boolean');
    if (metadata.visible !== undefined && typeof metadata.visible !== 'boolean') throw new ActionError('host_contract_violation', 'visible must be a boolean');
    if (metadata.pinned !== undefined) page.pinned = metadata.pinned;
    if (metadata.visible !== undefined) page.visible = metadata.visible;
    if (metadata.url !== undefined) page.url = metadata.url;
    if (metadata.title !== undefined) page.title = metadata.title;
    if (metadata.extensionName !== undefined) page.extensionName = metadata.extensionName || undefined;
    if (metadata.space !== undefined) page.space = metadata.space || undefined;
    this.notify('page_updated', page);
  }
  setActive(scope: PageScope, id: string | null): void {
    this.validateScope(scope);
    if (id !== null && !sameScope(this.hostPage(id).scope, scope)) throw new ActionError('invalid_scope', 'Active page must belong to this scope');
    const changed = [...this.pages.values()].filter(page => sameScope(page.scope, scope) && page.active !== (page.id === id));
    for (const page of changed) page.active = page.id === id;
    for (const page of changed) this.notify(page.active ? 'page_activated' : 'page_updated', page);
  }
  unregister(id: string, kind: 'tab_closed' | 'tab_released' = 'tab_released'): void {
    const page = this.pages.get(id);
    if (!page) return;
    page.controller?.abort(); page.cleanup(); this.pages.delete(id);
    this.removed.set(id, { scope: { ...page.scope }, owner: page.owner });
    if (this.removed.size > 256) this.removed.delete(this.removed.keys().next().value!);
    const owner = page.owner; page.owner = undefined;
    this.event(kind, page, owner); this.notify('page_unregistered', page, owner);
  }
  visible(session: string): RegisteredPage[] {
    const scope = this.scope(session);
    return [...this.pages.values()].filter(page => sameScope(page.scope, scope) && (!page.owner || page.owner === session));
  }
  /** Pages some session holds now, in every scope: a count only (doctor's claimedTabs). */
  heldCount(): number { let n = 0; for (const page of this.pages.values()) if (page.owner) n++; return n; }
  owned(session: string): RegisteredPage[] { return this.visible(session).filter(page => page.owner === session); }
  private accessible(session: string, id: string): RegisteredPage {
    const scope = this.scope(session);
    if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new ActionError('invalid_tab_id', `Invalid tab handle ${JSON.stringify(id)}`, 'Use the complete tab.id returned by the API.', { tab: id });
    const page = this.pages.get(id);
    if (page && !sameScope(page.scope, scope) && this.leftScopes.get(session)?.some(left => sameScope(left, page.scope))) {
      throw new ActionError('scope_changed', `Tab ${id} belongs to a space this session no longer works in`, 'The browser switched this session to another space; its earlier tabs were released. Find tabs again with browser_tabs {action:"list"} (or context.pages() and user.tabs()).', { tab: id });
    }
    if (!page || !sameScope(page.scope, scope)) {
      const removed = this.removed.get(id);
      const closed = removed && sameScope(removed.scope, scope) && removed.owner === session;
      throw new ActionError(closed ? 'tab_closed' : 'page_unavailable', `Tab ${id} is ${closed ? 'closed or unregistered' : 'not available'}`, 'browser_tabs {action:"list"} shows the open pages and the user\'s tabs.', { tab: id });
    }
    if (page.owner && page.owner !== session) throw new ActionError('already_claimed', `Tab ${id} is controlled by another session`, 'Wait for release; do not substitute a different tab.', { tab: id });
    return page;
  }
  get(session: string, id: string): RegisteredPage {
    const page = this.accessible(session, id);
    if (page.owner !== session) throw new ActionError('page_released', `Tab ${id} is not owned by this session`, 'Claim the tab again using its reported tabId.', { tab: id, state: this.snapshot(page) });
    return page;
  }
  claim(session: string, id: string): RegisteredPage {
    const page = this.accessible(session, id);
    // Borrowing a leftover agent tab on purpose: from now on it goes back to the user, never closed as this session's own.
    if (!page.owner) page.origin = 'user';
    if (page.owner !== session || page.mark === 'handoff') { page.generation++; page.owner = session; page.mark = undefined; this.event('tab_acquired', page); }
    return page;
  }
  async ready(session: string, id: string): Promise<ReadyPage> {
    const page = this.get(session, id);
    const generation = page.generation;
    if (page.lifecycle === 'ready' && page.contents && !page.contents.isDestroyed()) return page as ReadyPage;
    if (!page.load) throw new ActionError('page_not_ready', 'This logical tab has no ready execution resource', 'Host must attachPage(handle, contents) or supply load(signal).', { tab: id, state: this.snapshot(page) });
    if (!page.loading) {
      const controller = new AbortController(); page.controller = controller; page.lifecycle = 'loading';
      page.loading = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort!: () => void;
        try {
          const cancelled = new Promise<never>((_, reject) => {
            onAbort = () => reject(controller.signal.reason instanceof ActionError ? controller.signal.reason : new ActionError('load_cancelled', 'Page loading was cancelled'));
            controller.signal.addEventListener('abort', onAbort, { once: true });
            if (controller.signal.aborted) onAbort();
            timer = setTimeout(() => controller.abort(new ActionError('tab_load_timeout', 'Host load did not finish within 30 seconds')), 30000);
          });
          const contents = await Promise.race([Promise.resolve().then(() => { controller.signal.throwIfAborted(); return page.load!(controller.signal); }), cancelled]);
          if (controller.signal.aborted || this.pages.get(id) !== page || page.owner !== session || page.generation !== generation) throw new ActionError('page_unavailable', 'Page access was revoked during loading');
          this.get(session, id);
          this.checkContents(contents, page.scope);
          if (!contents.getURL()) throw new ActionError('page_not_ready', 'Host load() must resolve after the page has loaded');
          this.attach(page, contents); page.lifecycle = 'ready';
          this.event('tab_attached', page);
          return page as ReadyPage;
        } catch (error) {
          if (this.pages.get(id) === page && page.controller === controller) { page.lifecycle = 'dormant'; this.notify('page_updated', page); }
          throw hostFailure(error, 'load', { tab: id, state: this.snapshot(page) });
        } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', onAbort); if (page.controller === controller) { page.loading = undefined; page.controller = undefined; } }
      })();
      this.notify('page_updated', page);
    }
    const loading = page.loading;
    if (!loading) throw new ActionError('load_cancelled', 'Page loading was revoked');
    await loading;
    if (page.generation !== generation) throw new ActionError('page_unavailable', 'Ownership changed during loading');
    return this.get(session, id) as ReadyPage;
  }
  async acquire(session: string, id: string): Promise<ReadyPage> {
    const candidate = this.visible(session).find(page => page.id === id);
    const previousOwner = candidate?.owner, previousOrigin = candidate?.origin;
    const page = this.claim(session, id);
    const generation = page.generation;
    try { return await this.ready(session, id); }
    catch (error) {
      if (!previousOwner && this.pages.get(id) === page && page.owner === session && page.generation === generation) this.release(session, id, previousOrigin);
      throw hostFailure(error, 'claim', { tab: id, state: this.pages.get(id) === page ? this.snapshot(page) : { lifecycle: 'closed' } });
    }
  }
  /** Hands the tab to the user. `origin: 'agent'` instead leaves it unclaimed as a leftover an ended session could not close. */
  release(session: string, id: string, origin: RegisteredPage['origin'] = 'user'): void {
    const page = this.get(session, id);
    page.generation++; page.controller?.abort(); page.controller = undefined; page.loading = undefined;
    if (page.lifecycle === 'loading') page.lifecycle = 'dormant';
    page.owner = undefined; page.origin = origin; page.mark = undefined;
    this.event('tab_released', page, session);
  }
  dispose(): void { for (const page of this.pages.values()) { page.controller?.abort(); page.cleanup(); } this.pages.clear(); this.scopes.clear(); this.leftScopes.clear(); this.removed.clear(); this.listeners.clear(); }
}
