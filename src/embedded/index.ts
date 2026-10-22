import path from 'node:path';
import { BUILTIN_ADAPTERS_DIR } from '../lib/sources.js';
import { randomUUID } from 'node:crypto';
import { Runtime } from '../runtime/runtime.js';
import { createMcpServer } from '../mcp/server.js';
import { redactText, redactValue } from '../shared/redact.js';
import { captureSecrets } from '../electron/secret-capture.js';
import { createIsolates, isIsolate, type ElectronForIsolates } from '../electron/isolate.js';
import type { Session as ElectronSession, WebContents } from 'electron';
import { ElectronBackend, type ElectronBackendOptions } from '../electron/backend.js';
import type { PageScope, PageRegistration, EmbeddedPageEvent } from '../electron/registry.js';
import type { PendingInput, PendingAnswer, PendingItem } from '../electron/pending.js';
import type { Source } from '../sites/loader.js';
import type { BrowserEvent } from '../protocol.js';

export type AttentionEvent = Extract<BrowserEvent, { kind: 'attention' }>;

export interface EmbeddedOptions {
  /** Absolute writable directory owned by the application, normally under app.getPath('userData'). */
  dataDir: string;
  browser: ElectronBackendOptions;
  /** Read-only adapter sources; defaults to the adapters bundled with this package. Pass [] for user adapters only. Writable adapters in dataDir override these sources. */
  sources?: Source[];
  /**
   * Local sessions run js cells and adapters as Node code in this process; the host acknowledges that. Remote sessions
   * (createSession(scope, { caller: 'remote' })) never do: their code runs in a sandboxed renderer.
   */
  execution: 'trusted-node';
  /** Remote sessions: memory cap of one session's JavaScript sandbox, in MB (default 1024). */
  remote?: { memoryLimitMb?: number };
  version?: string;
  log?: (message: string) => void;
}

/** No setup, global configuration, host discovery, stdio mutation, or process handlers. */
export async function createEmbeddedBrowser(options: EmbeddedOptions) {
  if (!path.isAbsolute(options.dataDir)) throw new Error('Embedded dataDir must be an absolute application-owned path');
  if (options.execution !== 'trusted-node') throw new Error('This evaluator requires explicit trusted-node execution');
  const backend = new ElectronBackend(options.browser);
  const runtime = new Runtime({ backend, sources: options.sources ?? [{ dir: BUILTIN_ADAPTERS_DIR, kind: 'builtin' }], userAdaptersDir: path.join(options.dataDir, 'adapters'), log: options.log });
  await runtime.init();
  let electron: Promise<ElectronForIsolates> | undefined;
  const isolates = createIsolates(() => electron ??= import('electron') as unknown as Promise<ElectronForIsolates>, {
    roots: () => runtime.registry.sourceDirs(), memoryLimitMb: options.remote?.memoryLimitMb, log: options.log,
  });
  const sessions = new Map<string, () => Promise<void>>();
  let disposal: Promise<void> | undefined;
  let disposed = false;
  const captures = new Set<() => void>();
  function registerPage(registration: PageRegistration): string {
    if (disposed) throw new Error('Embedded browser is disposed');
    return backend.register(registration);
  }
  return {
    registerPage,
    attachPage: backend.registry.replace.bind(backend.registry),
    detachPage: backend.registry.detach.bind(backend.registry),
    updatePage: backend.registry.update.bind(backend.registry),
    setActivePage: backend.registry.setActive.bind(backend.registry),
    getPages: backend.registry.list.bind(backend.registry),
    subscribe: (listener: (event: EmbeddedPageEvent) => void) => {
      if (disposed) throw new Error('Embedded browser is disposed');
      return backend.registry.subscribe(listener);
    },
    unregisterPage: backend.unregister.bind(backend),
    /**
     * Something in this scope waits on a decision (extension install, site permission, HTTP login, certificate
     * error, external app). Agents see it in every js result and answer with browser.pending.resolve(id, answer);
     * BrowserMCP validates the answer against choices/fields before calling resolve. Returns the item id.
     * Page-level prompts (JavaScript dialogs, file choosers) are raised by BrowserMCP itself.
     */
    addPending: (scope: PageScope, item: PendingInput, resolve: (answer: PendingAnswer) => Promise<void> | void): string => {
      if (disposed) throw new Error('Embedded browser is disposed');
      return backend.addPending(scope, item, resolve);
    },
    /** The item went away without the agent (the user answered it in the browser UI, the page closed). Unknown ids are ignored. */
    removePending: (id: string): boolean => backend.removePending(id),
    /** Open items in a scope, as agents see them (all sessions). */
    getPending: (scope: PageScope): PendingItem[] => backend.pending.list(scope, () => true),
    /**
     * A session tab needs the user (`waiting:true`: the agent called tab.reportIssue for a login wall, block or error page)
     * or no longer does (`waiting:false`: a later agent call used the tab, or it was closed or released).
     * `page` is the id registerPage returned; `session` is `mcp:<createSession id>`.
     */
    onAttention: (listener: (event: AttentionEvent) => void): (() => void) => {
      if (disposed) throw new Error('Embedded browser is disposed');
      const relay = (event: BrowserEvent): void => { if (event.kind === 'attention') listener(redactValue(event, runtime.allSecrets())); };
      runtime.on('browser-event', relay);
      return () => { runtime.off('browser-event', relay); };
    },
    /**
     * Secrets the host already knows (stored credentials an agent run may fill): redacted as `[redacted secret]` from
     * every session's tool results, wherever they appear (any frame, network body, log). BrowserMCP also redacts the
     * live values of secret fields it can read itself. Call the returned function when the secret is no longer in use.
     */
    /**
     * Watch every page of an Electron session (agent tabs and the user's own) for secrets the user submits: when a form
     * is sent, Enter is pressed in a password field, the field is left or the page unloads, its secret field values are
     * reported to the main process and redacted from all agent output from then on (tab URLs of a GET form included).
     * Call once per profile session, before its tabs load; pages already open get it on their next navigation. The
     * returned function stops it; dispose() stops all.
     */
    captureSecrets: async (session: ElectronSession): Promise<() => void> => {
      if (disposed) throw new Error('Embedded browser is disposed');
      const { ipcMain } = await import('electron');
      const stop = captureSecrets(ipcMain, session, options.dataDir, values => runtime.noteSecrets(values));
      captures.add(stop);
      return () => { captures.delete(stop); stop(); };
    },
    addSecrets: (values: Iterable<string>): (() => void) => {
      if (disposed) throw new Error('Embedded browser is disposed');
      return runtime.addSecrets(values);
    },
    /**
     * The same redaction for host outputs that do not pass through BrowserMCP (page text handed to another agent,
     * activity notes): every secret any session has seen plus the ones from addSecrets.
     */
    redact: (text: string): string => redactText(text, runtime.allSecrets()),
    /** Whether a WebContents is a remote session's JavaScript sandbox (synchronous; usable in `web-contents-created`). Skip it in app-wide hooks. */
    isIsolate,
    /** Whether a tab is currently held by a remote session; the host decides what that tab may do on this computer (e.g. ask before saving a download). */
    isRemoteHeld: (contents: WebContents): boolean => backend.isRemoteHeld(contents),
    /**
     * Scope is supplied by the host, never taken from MCP client input.
     * `caller: 'remote'`: an agent on another computer. It gets every tool, but its js cells and the adapters it runs
     * execute in a sandboxed renderer with no Node and no network of its own, and it can only work in web pages:
     * no cookies, files, downloads, browser-level APIs or non-web tabs, and of what the browser waits on, only page
     * dialogs and HTTP logins.
     */
    createSession(scope: PageScope, opts: { caller?: 'local' | 'remote' } = {}) {
      if (disposed) throw new Error('Embedded browser is disposed');
      const id = randomUUID();
      const remote = opts.caller === 'remote';
      backend.bindSession(`mcp:${id}`, scope, { caller: remote ? 'remote' : 'local' });
      const session = createMcpServer(runtime, id, { version: options.version, ...(remote && { caller: 'remote' as const, guest: isolates.factory }) });
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => closing ??= (async () => {
        await session.close();
        await backend.closeSession(`mcp:${id}`);
        await session.server.close();
        sessions.delete(id);
      })().catch(error => { closing = undefined; throw error; });
      sessions.set(id, close);
      const existingClose = session.server.server.onclose;
      session.server.server.onclose = () => { existingClose?.(); void close().catch(error => options.log?.(`Session cleanup failed: ${String(error)}`)); };
      /**
       * Move this session to another workspace/profile, e.g. at the start of each agent run. Same scope: no-op.
       * Otherwise every tab the session controls is released (tab_released, never closed), and from then on
       * list/claim/open/cookies use only the new scope. Old tab handles fail with `scope_changed`.
       */
      const setScope = (next: PageScope): { changed: boolean; released: string[] } => {
        if (disposed) throw new Error('Embedded browser is disposed');
        return backend.setScope(`mcp:${id}`, next);
      };
      return { id, server: session.server, api: session.api, setScope, close };
    },
    dispose(): Promise<void> {
      if (disposal) return disposal;
      disposed = true;
      for (const stop of captures) stop();
      captures.clear();
      disposal = (async () => {
        const results = await Promise.allSettled([...sessions.values()].map(close => close()));
        const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failed.length) throw new AggregateError(failed.map(result => result.reason), 'Embedded session cleanup failed');
        await isolates.dispose();
        await runtime.shutdown();
      })().catch(error => { disposal = undefined; throw error; });
      return disposal;
    },
  };
}

export { ElectronBackend } from '../electron/backend.js';
export { redactText, redactValue, REDACTED } from '../shared/redact.js';
export { isIsolate, ISOLATE_PARTITION_PREFIX } from '../electron/isolate.js';
export type { ElectronBackendOptions } from '../electron/backend.js';
export type { PageScope, PageRegistration, PageSnapshot, EmbeddedPageEvent, TargetKind, TargetMetadata } from '../electron/registry.js';
export { TARGET_KINDS } from '../electron/registry.js';
export type { PendingInput, PendingAnswer, PendingItem, PendingKind, PendingField } from '../electron/pending.js';
export { PENDING_KINDS } from '../electron/pending.js';
export type { HostMethod, HostMethodContext } from '../electron/chrome.js';
