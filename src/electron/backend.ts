import { closeMismatch, discoverTabs, type CloseTabFailure, type CloseTabRequest } from '../shared/api-contract.js';
import type { Session, WebContents } from 'electron';
import type { BrowserBackend } from '../backends/backend.js';
import type { PageOptions } from '../backends/managed-page.js';
import type { BrowserEvent, BrowserFeature, Command } from '../protocol.js';
import { createExtensionPage } from '../backends/extension-page.js';
import { ElectronDriver, type FileChooser } from './driver.js';
import { ElectronChrome, type HostMethod } from './chrome.js';
import { PendingQueue, type PendingInput, type PendingAnswer, type PendingItem } from './pending.js';
import { ElectronStreams } from './streams.js';
import { PageRegistry, hostFailure, targetMetadata, type PageScope, type RegisteredPage, type ReadyPage, type PageRegistration, type EmbeddedPageEvent } from './registry.js';
import type { ActResult } from '../protocol.js';
import { ActionError } from '../api/errors.js';
import { checkRemoteCommand, checkRemoteTarget, isRemoteTarget, REMOTE_PENDING_KINDS } from './remote-policy.js';

/** Which MCP session a host callback serves (the public createSession() id). */
export interface HostSessionContext { sessionId: string }

export interface ElectronBackendOptions {
  /** Open a new agent tab for this session. Its WebContents may use any Electron Session (profile): pages keep their own. */
  createPage(scope: PageScope, ctx: HostSessionContext): Promise<Omit<PageRegistration, 'scope' | 'url'> & { contents: WebContents }>;
  /** Cookie store used when a cookie call names no tab, e.g. the profile of the space this session's conversation is in. */
  profile(scope: PageScope, ctx: HostSessionContext): Session;
  activatePage?(contents: WebContents): Promise<void>;
  pageModuleSource?: string;
  /** Browser capabilities beyond pages (extensions, downloads, bookmarks, spaces...), called as browser.chrome.call(name, args). See HostMethod. */
  methods?: Record<string, HostMethod>;
  log?: (message: string) => void;
  /** How long a file chooser waits for the agent before it opens in the OS file dialog for the user (FILE_CHOOSER_WAIT_MS). */
  fileChooserWaitMs?: number;
  /** How long a page's keepOnClose() probe may take on session close before failing safe and releasing the tab to the user (KEEP_ON_CLOSE_TIMEOUT_MS). */
  keepOnCloseTimeoutMs?: number;
}

/**
 * How long an intercepted file chooser waits for the agent's answer. Unanswered by then, the agent isn't
 * handling it (or is waiting on you): the input's chooser opens in the OS file dialog for you to answer.
 */
export const FILE_CHOOSER_WAIT_MS = 30_000;
/** How long a host keepOnClose() probe may take during session close before failing safe and handing the tab to the user. */
export const KEEP_ON_CLOSE_TIMEOUT_MS = 5_000;

/** Lives in Electron main; the host supplies registered pages and MCP transports. */
export class ElectronBackend implements BrowserBackend {
  readonly kind = 'electron' as const;
  available = true;
  readonly registry: PageRegistry;
  readonly streams = new ElectronStreams();
  private readonly chrome: ElectronChrome;
  private readonly listeners = new Set<(event: BrowserEvent) => void>();
  private readonly drivers = new Map<string, ElectronDriver>();
  private readonly closingPages = new Map<string, Promise<void>>();
  private readonly selected = new Map<string, string>();
  private readonly scopes = new Map<string, PageScope>();
  /** Sessions of agents on another computer: web pages only (remote-policy.ts). */
  private readonly remote = new Set<string>();
  readonly pending: PendingQueue;
  /** Pending items a page driver raised (dialog, file chooser), dropped with the driver. */
  private readonly driverPending = new Map<string, Set<string>>();
  /** A page's file chooser waiting for the agent: at most one per page (a tab shows one chooser at a time). */
  private readonly choosers = new Map<string, { id: string; chooser: FileChooser; timer: ReturnType<typeof setTimeout> }>();
  /** Choosers each page opened so far: of two in quick succession, only the newer becomes pending. */
  private readonly chooserCount = new Map<string, number>();

  constructor(private readonly options: ElectronBackendOptions) {
    this.pending = new PendingQueue(page => this.registry.find(page)?.tabId);
    this.registry = new PageRegistry(event => {
      if ('page' in event && event.page && ['tab_closed', 'tab_released', 'tab_detached', 'tab_attached'].includes(event.kind)) {
        if (['tab_closed', 'tab_released'].includes(event.kind) && 'session' in event && this.selected.get(event.session) === event.page) this.selected.delete(event.session);
        this.drivers.get(event.page)?.dispose(event.kind !== 'tab_closed'); this.drivers.delete(event.page);
        this.dropDriverPending(event.page);
      }
      this.streams.browserEvent(event);
      for (const listener of this.listeners) listener(event);
    });
    this.registry.subscribe(event => {
      if (event.kind === 'page_activated' && event.sessionId) this.streams.emit(`mcp:${event.sessionId}`, 'tabs.onActivated', [{ tabId: event.page.tabId, windowId: -1 }]);
      if (event.kind === 'page_unregistered') this.pending.removePage(event.page.handle);
    });
    this.chrome = new ElectronChrome({ registry: this.registry, create: (session, url) => this.newPage(session, url), navigate: (page, run) => this.navigate(page, run), close: (session, id) => this.closeAccessiblePage(session, id), profile: (session, page) => this.cookieStore(session, page),
      methods: options.methods,
      context: session => ({ sessionId: session.replace(/^mcp:/, ''), setScope: scope => this.setScope(session, scope) }),
      ...(options.activatePage && { activate: async (page: RegisteredPage) => {
        await this.hostCall('activate', () => options.activatePage!((page as ReadyPage).contents));
        this.registry.setActive(page.scope, page.id);
      } }),
    });
  }
  bindSession(session: string, scope: PageScope, opts: { caller?: 'local' | 'remote' } = {}): void {
    if (!this.available) throw new ActionError('service_closed', 'Browser service is closed');
    this.registry.bindSession(session, scope); this.scopes.set(session, scope);
    if (opts.caller === 'remote') this.remote.add(session);
  }
  /** Whether this WebContents is a tab a remote session currently holds (the host asks before saving its downloads). */
  claimedTabs(): number { return this.registry.heldCount(); }
  isRemoteHeld(contents: WebContents): boolean {
    for (const session of this.remote) if (this.registry.owned(session).some(page => page.contents === contents)) return true;
    return false;
  }
  /** Move a session to another workspace/profile. Same scope: no-op. Otherwise every tab it controls is released (never closed) and later calls see only the new scope. */
  setScope(session: string, scope: PageScope): { changed: boolean; released: string[] } {
    if (!this.available) throw new ActionError('service_closed', 'Browser service is closed');
    const current = this.registry.scope(session);
    if (current.workspaceId === scope?.workspaceId && current.profileId === scope?.profileId) return { changed: false, released: [] };
    this.registry.list(scope);
    const released: string[] = [];
    for (const page of this.registry.owned(session)) { this.registry.release(session, page.id); released.push(page.id); }
    this.selected.delete(session); this.streams.reset(session);
    this.registry.rebindSession(session, scope); this.scopes.set(session, { ...scope });
    return { changed: true, released };
  }
  async closeSession(session: string): Promise<void> {
    if (!this.scopes.has(session)) return;
    const finalized = await this.finalize(session, [], true);
    // Nobody is left to retry: let go of what would not close, or it stays claimed by a dead session and out of everyone's reach.
    for (const { page: id, reason } of finalized.failed) {
      const page = this.registry.owned(session).find(page => page.id === id);
      if (!page) continue;
      this.options.log?.(`Session ended but tab ${page.tabId} did not close: ${reason}`);
      this.registry.release(session, id, page.origin);
    }
    this.streams.reset(session); this.selected.delete(session);
    this.registry.unbindSession(session); this.scopes.delete(session); this.remote.delete(session);
  }
  register(registration: PageRegistration): string {
    if (!this.available) throw new ActionError('service_closed', 'Browser service is closed');
    return this.registry.register(registration);
  }
  unregister(page: string): void { this.registry.unregister(page); }
  /** Something in this scope waits on a decision; the agent answers it with browser.pending.resolve(id, answer). Returns its id. */
  addPending(scope: PageScope, item: PendingInput, resolve: (answer: PendingAnswer) => Promise<void> | void): string {
    if (!this.available) throw new ActionError('service_closed', 'Browser service is closed');
    this.registry.list(scope);
    if (item?.page !== undefined) {
      const page = this.registry.find(item.page);
      if (!page || page.scope.workspaceId !== scope.workspaceId || page.scope.profileId !== scope.profileId) throw new ActionError('host_contract_violation', 'page must be the handle of a page registered in the same scope');
    }
    return this.pending.add(scope, item, resolve);
  }
  removePending(id: string): boolean { return this.pending.remove(id); }
  /** What this session's browser is waiting on, for a model to answer. */
  pendingFor(session: string): PendingItem[] {
    const visible = new Set(this.registry.visible(session).map(page => page.id));
    const items = this.pending.list(this.registry.scope(session), page => visible.has(page));
    return this.remote.has(session) ? items.filter(item => REMOTE_PENDING_KINDS.has(item.kind)) : items;
  }
  /** Tabs this session may see: for a remote session, web pages only. */
  private usable(session: string): RegisteredPage[] {
    const pages = this.registry.visible(session);
    return this.remote.has(session) ? pages.filter(page => isRemoteTarget(page)) : pages;
  }
  private dropDriverPending(page: string): void {
    for (const id of this.driverPending.get(page) ?? []) this.pending.remove(id);
    this.driverPending.delete(page);
    this.dropChooser(page); this.chooserCount.delete(page);
  }
  /** The page's waiting file chooser goes away (answered, superseded, its document gone); its pending item with it. */
  private dropChooser(page: string, only?: string): FileChooser | undefined {
    const waiting = this.choosers.get(page);
    if (!waiting || (only && waiting.id !== only)) return undefined;
    clearTimeout(waiting.timer); this.choosers.delete(page);
    this.pending.remove(waiting.id); this.driverPending.get(page)?.delete(waiting.id);
    return waiting.chooser;
  }
  private async fileChooser(page: ReadyPage, driver: ElectronDriver, chooser: FileChooser): Promise<void> {
    // The page asked again (a second click): the newer chooser is the one it waits on.
    const count = (this.chooserCount.get(page.id) ?? 0) + 1;
    this.chooserCount.set(page.id, count);
    this.dropChooser(page.id);
    const input = await driver.describeFileInput(chooser);
    if (!input || this.drivers.get(page.id) !== driver || this.chooserCount.get(page.id) !== count) return;
    const multiple = input.multiple && !input.directory;
    const what = input.directory ? 'a folder' : multiple ? 'files' : 'a file';
    const id = this.pending.add(page.scope, {
      kind: 'file_chooser', page: page.id,
      title: `The page asks for ${what}${input.accept ? ` (accepts ${input.accept})` : ''}`,
      detail: { mode: input.directory ? 'selectFolder' : chooser.mode, ...(input.accept && { accept: input.accept }) },
      choices: ['select', 'cancel', 'user'],
      fields: { files: { type: 'string[]', description: `Absolute local paths${input.directory ? ' (one folder)' : multiple ? '' : ' (one file)'}; required with choice "select". Choice "user" opens the OS file dialog for the user to pick; "cancel" leaves the input empty.` } },
    }, async answer => {
      if (answer.choice === 'user') {
        if (!await driver.openNativeChooser(chooser)) throw new ActionError('stale_element', 'The file input is gone; the page no longer waits on this chooser');
      } else if (answer.choice !== 'cancel') {
        const files = answer.files as string[] | undefined;
        if (!files?.length) throw new ActionError('invalid_args', 'choice "select" needs files: ["/absolute/path"]');
        if (!multiple && files.length > 1) throw new ActionError('invalid_args', input.directory ? 'This input takes one folder' : 'This file input takes one file');
        if (files.some(file => !file.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(file))) throw new ActionError('invalid_args', 'files must be absolute paths');
        await driver.answerFileChooser(chooser, files);
      }
      this.dropChooser(page.id, id);
    });
    this.trackDriverPending(page.id, id);
    // Unanswered in time, it is the user's: the input's own chooser opens in the OS file dialog.
    const timer = setTimeout(() => { if (this.dropChooser(page.id, id)) void driver.openNativeChooser(chooser); }, this.options.fileChooserWaitMs ?? FILE_CHOOSER_WAIT_MS);
    this.choosers.set(page.id, { id, chooser, timer });
  }
  private trackDriverPending(page: string, id: string): void {
    const ids = this.driverPending.get(page) ?? new Set<string>();
    ids.add(id); this.driverPending.set(page, ids);
  }
  features(): BrowserFeature[] { return ['pending', 'chrome-api', 'streams', 'page-evaluate', 'frame-evaluate', 'cdp', 'network', 'frames', 'dialogs', 'viewport', 'secrets']; }
  subscribe(listener: (event: BrowserEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async createPage(options: PageOptions) {
    this.registry.scope(options.session);
    return createExtensionPage({ extensionFeatures: this.features(), send: (action, params = {}) => this.dispatch(action, params) }, options);
  }
  command(action: Command['action'], params: Partial<Command>): Promise<{ data: unknown; page?: string }> { return this.dispatch(action, params); }

  /** Cookies of the page's own Electron session when a page is named, else the host's default for this session. */
  private cookieStore(session: string, page?: RegisteredPage) {
    if (!page) return this.options.profile(this.registry.scope(session), { sessionId: session.replace(/^mcp:/, '') }).cookies;
    if (!page.contents || page.contents.isDestroyed()) throw new ActionError('page_not_ready', 'This tab has no loaded page, so its profile is unknown', 'Claim or load the tab first, or omit tabId to use the default profile.');
    return page.contents.session.cookies;
  }
  private visiblePage(session: string, id: string): RegisteredPage {
    const page = this.registry.visible(session).find(page => page.id === id);
    if (!page) throw new ActionError('page_unavailable', 'Tab is not registered or accessible to this session');
    return page;
  }
  private async hostCall<T>(phase: string, callback: () => Promise<T>): Promise<T> {
    try { return await callback(); } catch (error) { throw hostFailure(error, phase); }
  }
  /**
   * Every navigation BrowserMCP starts goes through here: the page's debugger attaches before the navigation starts,
   * otherwise what it loads (the document, scripts, API calls) is never seen and page.requests() comes back empty.
   */
  private async navigate(page: ReadyPage, run: (contents: WebContents) => unknown): Promise<void> {
    // A WebContents that never loaded has no renderer, and the debugger's Page domain waits for one: give it a blank document first.
    if (!page.contents.getURL()) await page.contents.loadURL('about:blank');
    await this.driver(page).ready();
    await run(page.contents);
  }
  private async newPage(session: string, url = 'about:blank'): Promise<ReadyPage> {
    if (url !== 'about:blank' && !/^(https?:\/\/|data:text\/html)/i.test(url)) throw new ActionError('invalid_url', 'Only HTTP(S) and data:text/html navigation is supported');
    const scope = this.registry.scope(session);
    const created = await this.hostCall('create', () => this.options.createPage({ ...scope }, { sessionId: session.replace(/^mcp:/, '') }));
    if (!created || typeof created.close !== 'function') throw new ActionError('host_contract_violation', 'createPage must return { contents, close, load?, keepOnClose? }', 'close() must close the logical host tab even after its WebContents changes.');
    const contents = created.contents;
    try {
      this.registry.checkContents(contents, scope);
      if (created.keepOnClose !== undefined && typeof created.keepOnClose !== 'function') throw new ActionError('host_contract_violation', 'keepOnClose must be a function');
      if (!this.scopes.has(session)) throw new ActionError('session_closed', 'Session closed during page creation');
    } catch (error) {
      try { await created.close(); } catch (cleanup) { throw hostFailure(error, 'create', { cleanupError: String(cleanup) }); }
      throw error;
    }
    const id = this.registry.register({ ...created, scope, url: contents.getURL(), title: contents.getTitle() }, session);
    this.selected.set(session, id);
    try {
      // Not ready() yet: a fresh WebContents has no URL, so the registry counts it dormant until this first load.
      await this.navigate(this.registry.get(session, id) as ReadyPage, () => this.hostCall('navigate', () => contents.loadURL(url)));
    }
    catch (error) {
      try { if (this.registry.owned(session).some(page => page.id === id)) await this.closePage(session, id); }
      catch (cleanup) { throw hostFailure(error, 'navigate', { cleanupError: String(cleanup) }); }
      throw error;
    }
    return this.registry.ready(session, id);
  }
  private async closeAccessiblePage(session: string, id: string): Promise<void> {
    const { owner: previousOwner, origin: previousOrigin } = this.registry.visible(session).find(page => page.id === id) ?? {};
    const page = this.registry.claim(session, id);
    const generation = page.generation;
    try { await this.closePage(session, id); }
    catch (error) {
      if (!previousOwner && this.registry.visible(session).includes(page) && page.owner === session && page.generation === generation) this.registry.release(session, id, previousOrigin);
      throw error;
    }
  }
  private closePage(session: string, id: string): Promise<void> {
    const page = this.registry.get(session, id);
    const existing = this.closingPages.get(id);
    if (existing) return existing;
    page.closing = true;
    const closing = (async () => {
      await this.hostCall('close', () => page.close());
      this.registry.unregister(id, 'tab_closed');
    })().finally(() => { page.closing = false; this.closingPages.delete(id); });
    this.closingPages.set(id, closing);
    return closing;
  }
  /** On unexpected session close, hand a tab to the user instead of closing it if it is visible, pinned, or the host says to keep it (fail-safe on error/timeout). */
  private async shouldKeepOnClose(page: RegisteredPage): Promise<boolean> {
    if (page.active || page.visible || page.pinned) return true;
    if (!page.keepOnClose) return false;
    const timeoutMs = this.options.keepOnCloseTimeoutMs ?? KEEP_ON_CLOSE_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const probe = Promise.resolve().then(() => page.keepOnClose!());
      probe.catch(() => {});
      const kept = Number.isFinite(timeoutMs)
        ? await Promise.race([
          probe,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`keepOnClose timed out after ${timeoutMs}ms`)), timeoutMs);
          }),
        ])
        : await probe;
      return Boolean(kept);
    } catch (error) {
      this.options.log?.(`keepOnClose failed for tab ${page.tabId}; releasing tab to user: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  private async finalize(session: string, keep: Array<{ page: string; status: 'deliverable' | 'handoff' }>, closing = false) {
    for (const item of keep) this.registry.get(session, item.page);
    const closed: string[] = [], released: string[] = [], retained: string[] = [], failed: Array<{ page: string; reason: string }> = [];
    for (const page of this.registry.owned(session)) {
      try {
        if (this.registry.find(page.id) !== page || page.owner !== session) continue;
        const status = keep.find(item => item.page === page.id)?.status ?? page.mark;
        if (status === 'handoff' && !closing) { page.mark = 'handoff'; retained.push(page.id); }
        else if (status === 'deliverable' || status === 'handoff' || page.origin === 'user') { this.registry.release(session, page.id); released.push(page.id); }
        else if (closing) {
          const keepOnClose = await this.shouldKeepOnClose(page);
          if (this.registry.find(page.id) !== page || page.owner !== session) continue;
          const liveStatus = keep.find(item => item.page === page.id)?.status ?? page.mark;
          if (keepOnClose || liveStatus === 'deliverable' || liveStatus === 'handoff' || page.active || page.visible || page.pinned) {
            this.registry.release(session, page.id); released.push(page.id);
          } else {
            await this.closePage(session, page.id); closed.push(page.id);
          }
        }
        else { await this.closePage(session, page.id); closed.push(page.id); }
      } catch (error) { failed.push({ page: page.id, reason: String(error) }); }
    }
    this.streams.reset(session);
    return { closed, released, retained, failed };
  }
  private async target(session: string, page?: string): Promise<ReadyPage> {
    const id = page ?? this.selected.get(session);
    if (id) return this.registry.ready(session, id);
    throw new ActionError('no_tab', 'Open or claim a page first');
  }
  private driver(page: ReadyPage): ElectronDriver {
    let driver = this.drivers.get(page.id);
    if (!driver) {
      let dialogItem: string | undefined;
      const created: ElectronDriver = new ElectronDriver(page.contents, this.options.pageModuleSource, {
        dialog: info => {
          if (dialogItem) { this.pending.remove(dialogItem); this.driverPending.get(page.id)?.delete(dialogItem); dialogItem = undefined; }
          if (!info) return;
          const prompt = info.type === 'prompt';
          dialogItem = this.pending.add(page.scope, {
            kind: 'js_dialog', page: page.id,
            title: `${info.type} dialog: ${info.message.length > 160 ? `${info.message.slice(0, 160)}…` : info.message}`,
            detail: { type: info.type, message: info.message, ...(info.defaultPrompt !== undefined && { defaultPrompt: info.defaultPrompt }), ...(info.url && { url: info.url }) },
            choices: ['accept', 'dismiss'],
            ...(prompt && { fields: { text: { type: 'string', description: 'Text to enter before accepting; defaults to defaultPrompt.' } } }),
          }, answer => created.answerDialog(answer.choice === 'accept', prompt ? (answer.text as string | undefined) : undefined));
          this.trackDriverPending(page.id, dialogItem);
        },
        fileChooser: chooser => { void this.fileChooser(page, created, chooser); },
        documentGone: gone => {
          const waiting = this.choosers.get(page.id);
          if (waiting && (gone.main || (gone.frameId !== undefined && gone.frameId === waiting.chooser.frameId) || (gone.frameId === undefined && gone.sessionId !== undefined && gone.sessionId === waiting.chooser.sessionId))) this.dropChooser(page.id);
        },
      });
      driver = created;
      this.drivers.set(page.id, driver);
    }
    return driver;
  }
  /** Targets the host registers with this page as opener while an action runs join the session and are reported in openedTabs. */
  private async withOpened<T>(session: string, page: ReadyPage, run: () => Promise<T>): Promise<{ result?: T; error?: unknown; opened: NonNullable<ActResult['openedTabs']> }> {
    const opened: string[] = [];
    const stop = this.registry.subscribe((event: EmbeddedPageEvent) => { if (event.kind === 'page_registered' && event.page.opener === page.id) opened.push(event.page.handle); });
    let result: T | undefined, error: unknown;
    try { result = await run(); } catch (caught) { error = caught; } finally { stop(); }
    const entries: NonNullable<ActResult['openedTabs']> = [];
    for (const id of opened) {
      try {
        const child = this.registry.claim(session, id);
        const meta = targetMetadata(child);
        entries.push({ page: child.id, tabId: child.tabId, url: child.url, title: child.title, ...(meta.kind !== 'tab' && { kind: meta.kind }), ...(meta.extensionId && { extensionId: meta.extensionId }), ...(meta.extensionName && { extensionName: meta.extensionName }) });
      } catch { /* closed again, or another session took it */ }
    }
    return { result, error, opened: entries };
  }
  private userTab(page: RegisteredPage) {
    const opener = page.opener ? this.registry.find(page.opener) : undefined;
    return {
      ...(page.kind !== 'tab' && { kind: page.kind }),
      ...(page.extensionId && { extensionId: page.extensionId }),
      ...(page.extensionName && { extensionName: page.extensionName }),
      ...(opener && { openerTabId: opener.tabId }),
      ...(page.space && { space: page.space }),
      pinned: page.pinned,
      visible: page.active || page.visible,
      origin: page.origin,
    };
  }
  private async dispatch(action: Command['action'], params: Partial<Command>): Promise<{ data: unknown; page?: string }> {
    try { return await this.execute(action, params); }
    catch (error) {
      let tabs: unknown;
      try { tabs = this.registry.visible(params.session ?? '').map(page => this.registry.snapshot(page)); } catch { /* Session is already closed. */ }
      throw hostFailure(error, action, { operation: action, ...(params.page && { tab: params.page }), ...(tabs !== undefined ? { tabs } : {}) });
    }
  }
  private async execute(action: Command['action'], params: Partial<Command>): Promise<{ data: unknown; page?: string }> {
    if (!this.available) throw new ActionError('service_closed', 'Browser service is closed');
    const session = params.session ?? '';
    this.registry.scope(session);
    const remote = this.remote.has(session);
    if (remote) checkRemoteCommand(action, params);
    if (action === 'chrome-describe') return { data: this.chrome.describe(params.chromeMethod ?? '') };
    if (action === 'chrome-call') return { data: await this.chrome.call(session, params.chromeMethod ?? '', params.chromeArgs) };
    if (action === 'stream-watch') {
      if (params.streamSource !== 'chrome') throw new ActionError('capability_unavailable', 'Only Chrome event subscriptions are currently provided');
      return { data: this.streams.watch(session, params.eventName ?? '', params.streamOptions?.capacity) };
    }
    if (action === 'stream-read') return { data: this.streams.read(session, params.streamId ?? '', params.streamRead) };
    if (action === 'stream-close') { this.streams.close(session, params.streamId ?? ''); return { data: null }; }
    if (action === 'streams-reset') { this.streams.reset(session); return { data: null }; }
    if (action === 'session-name') return { data: null };
    if (action === 'session-finalize') return { data: await this.finalize(session, params.keep ?? [], params.closing) };
    if (action === 'cookies') return { data: await this.cookieStore(session, params.page !== undefined ? this.visiblePage(session, params.page) : undefined).get({ ...(params.url && { url: params.url }), ...(params.domain && { domain: params.domain }) }) };
    if (action === 'user-tabs') {
      return { data: discoverTabs(this.usable(session).map(page => ({
        supported: true, owned: Boolean(page.owner),
        tab: { tabId: page.tabId, url: page.url, title: page.title, windowId: -1, active: page.active, lifecycle: page.lifecycle,
          availability: page.lifecycle === 'ready' ? 'ready' as const : page.load ? 'load_required' as const : 'host_attachment_required' as const, ...this.userTab(page) },
      })), { query: params.query, limit: params.limit, offset: params.offset, ...(params.kind && { kind: params.kind }) }) };
    }
    if (action === 'close-user-tabs') {
      const closed: number[] = [], failed: CloseTabFailure[] = [];
      for (const { tabId, expect } of params.closeTabs ?? params.tabIds?.map((tabId): CloseTabRequest => ({ tabId })) ?? []) {
        try {
          const page = this.usable(session).find(page => page.tabId === tabId);
          if (!page) { failed.push({ tabId, code: 'tab_unavailable', reason: 'Tab is gone or controlled by another session' }); continue; }
          // Nothing awaits between this check and the host's close(): the tab cannot change in between.
          const mismatch = closeMismatch(tabId, expect, { url: page.url, active: page.active, visible: page.active || page.visible, pinned: page.pinned, origin: page.origin });
          if (mismatch) { failed.push(mismatch); continue; }
          await this.closeAccessiblePage(session, page.id); closed.push(tabId);
        } catch (error) { failed.push({ tabId, code: 'close_failed', reason: String(error) }); }
      }
      return { data: { closed, failed, complete: failed.length === 0 } };
    }
    if (action === 'claim') {
      const match = params.claim ?? {};
      const pages = this.usable(session).filter(page => (match.tabId === undefined || page.tabId === match.tabId) && (!match.active || page.active) && (!match.url || page.url === match.url) && (!match.title || page.title === match.title));
      if (pages.length !== 1) throw new ActionError(pages.length ? 'ambiguous_tab' : 'tab_not_found', `Expected one matching tab, found ${pages.length}`);
      const candidate = pages[0];
      if ((match.expectedUrl && candidate.url !== match.expectedUrl) || (match.expectedTitle && candidate.title !== match.expectedTitle)) throw new ActionError('tab_changed', 'Tab no longer matches the expected identity');
      const page = await this.registry.acquire(session, candidate.id); this.selected.set(session, page.id);
      return { page: page.id, data: { tabId: page.tabId, url: page.url, title: page.title, ...this.userTab(page) } };
    }
    if (action === 'tabs') {
      if (params.op === 'list') return { data: this.registry.owned(session).filter(page => !remote || isRemoteTarget(page)).map(page => ({ page: page.id, tabId: page.tabId, url: page.url, title: page.title, selected: this.selected.get(session) === page.id, active: page.active, lifecycle: page.lifecycle, state: page.mark === 'handoff' ? 'handoff' : 'active', ...this.userTab(page) })) };
      if (params.op === 'new') { const page = await this.newPage(session, params.url); return { page: page.id, data: null }; }
      const id = params.page ?? this.selected.get(session);
      if (!id) throw new ActionError('no_tab', 'Open or claim a page first');
      const page = this.registry.get(session, id);
      if (params.op === 'close') await this.closePage(session, page.id);
      else if (params.op === 'release') this.registry.release(session, page.id);
      else throw new ActionError('invalid_args', 'Unknown tab operation');
      if (this.selected.get(session) === page.id) this.selected.delete(session);
      return { data: null };
    }
    if (action === 'pending-list') return { data: this.pendingFor(session) };
    if (action === 'pending-resolve') {
      if (remote && !this.pendingFor(session).some(item => item.id === params.pendingId)) {
        const waiting = this.pending.list(this.registry.scope(session), () => true).some(item => item.id === params.pendingId);
        if (waiting) throw new ActionError('not_available_remotely', 'Only page dialogs and HTTP logins can be answered by a remote session.', 'Permissions, devices, installs, files, certificates and external apps are decided by the user on this computer.');
      }
      const visible = new Set(this.registry.visible(session).map(page => page.id));
      const item = await this.pending.resolve(this.registry.scope(session), page => visible.has(page), params.pendingId ?? '', params.answer);
      return { data: { resolved: item, pending: this.pendingFor(session) } };
    }
    if (action === 'mark') {
      if (!params.page) throw new ActionError('invalid_tab_id', 'A tab handle is required');
      this.registry.mark(session, params.page, params.mark ?? null);
      return { page: params.page, data: null };
    }
    const page = await this.target(session, params.page);
    if (remote) checkRemoteTarget(page);
    const driver = this.driver(page);
    // Attach before any page action: navigations (navigate, history) and anything a page action triggers are seen from their start.
    await driver.ready();
    const result = (data: unknown) => ({ page: page.id, data });
    if (action === 'navigate') { await this.navigate(page, contents => contents.loadURL(params.url!)); return result(null); }
    if (action === 'secrets') return result(await driver.secretValues(params.timeoutMs));
    if (action === 'exec') {
      // Page code the agent runs can open a chooser (input.click()): it is the agent's, as its clicks' are.
      return result(await driver.agentTurn(async () => {
        if (params.world === 'engine') {
          const route = await driver.route(params.frame);
          // Page-module reads (observe, find, read, expect) see controls inside closed shadow roots once they are adopted.
          await driver.exposeClosedShadowRoots(route.frameId);
          return driver.evaluate(params.code!, await driver.engineContext(route.frameId), route.frameId, params.timeoutMs);
        }
        return driver.evaluateMain(params.code!, params.frame, params.timeoutMs);
      }));
    }
    if (action === 'act') {
      const { result: acted, error, opened } = await this.withOpened(session, page, () => driver.agentTurn(() => driver.act(params.act!)));
      if (error) {
        if (opened.length && error instanceof ActionError) throw new ActionError(error.code, error.message, error.hint, { ...error.data, openedTabs: opened });
        throw error;
      }
      return result({ ...(acted as object), ...(opened.length && { openedTabs: opened }) });
    }
    if (action === 'cdp') {
      const method = params.cdpMethod ?? '';
      if (/^(Target|Browser)\./.test(method)) throw new ActionError('capability_unavailable', 'Browser-wide CDP commands are outside this page authorization');
      // Raw input (Input.dispatchMouseEvent) is the agent's too.
      return result(await driver.agentTurn(() => driver.send(method, params.cdpParams, params.cdpTarget?.frameId ? driver.sessionFor(params.cdpTarget.frameId) : undefined)));
    }
    if (action === 'screenshot') {
      await driver.ready();
      let clip: Record<string, number> | undefined;
      if (params.fullPage) {
        const metrics = await driver.send('Page.getLayoutMetrics');
        const size = metrics.cssContentSize ?? metrics.contentSize;
        clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 };
      }
      const shot = await driver.send('Page.captureScreenshot', { format: params.format ?? 'png', ...(params.quality !== undefined && { quality: params.quality }), ...(clip && { clip }), captureBeyondViewport: Boolean(params.fullPage) });
      return result(shot.data);
    }
    if (action === 'dialog') { if (params.dialogOp !== 'get') await driver.answerDialog(params.dialogOp === 'accept', params.text); return result({ dialog: driver.dialogInfo }); }
    if (action === 'history') {
      await this.navigate(page, contents => params.historyOp === 'reload' ? contents.reload() : params.historyOp === 'back' ? contents.navigationHistory.goBack() : contents.navigationHistory.goForward());
      const deadline = Date.now() + (params.timeoutMs ?? 20000);
      while (page.contents.isLoadingMainFrame() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      return result({ url: page.url, title: page.title, timedOut: page.contents.isLoadingMainFrame() });
    }
    if (action === 'frames') return result(await driver.frames());
    if (action === 'network-capture-start') { await driver.startCapture(params.pattern); return result(true); }
    if (action === 'network-capture-read') return result(await driver.readCapture());
    throw new ActionError('capability_unavailable', `Electron backend does not provide ${action}`);
  }
  async dispose(): Promise<void> {
    if (!this.available) return;
    for (const session of [...this.scopes.keys()]) await this.closeSession(session);
    this.available = false;
    for (const driver of this.drivers.values()) driver.dispose();
    for (const page of [...this.choosers.keys()]) this.dropChooser(page);
    this.drivers.clear(); this.pending.clear(); this.driverPending.clear(); this.registry.dispose(); this.streams.dispose(); this.listeners.clear();
  }
}
