/**
 * The JavaScript guest of a remote session: a sandboxed renderer in a WebContentsView that is never attached to a
 * window. Chromium's sandbox keeps it off this computer (no Node, no files, no processes); its Electron session has
 * no network (every request except its own source files is refused); it can reach the browser only through the
 * js bridge, whose calls the backend checks like every other remote command (remote-policy.ts).
 *
 * Cells run with the same V8 REPL semantics as a local worker (CDP Runtime.evaluate replMode: top-level await,
 * redeclarable let). Adapters are imported as ES modules from the registered adapter directories, read-only.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { App, Session, WebContents, WebContentsView } from 'electron';
import { pack, unpack } from '../mcp/js-guest.mjs';
import type { JsGuest, JsGuestFactory } from '../mcp/js-session.js';

export const ISOLATE_PARTITION_PREFIX = 'browsermcp-isolate:';
const BINDING = '__browsermcpPost';
const GUEST_FILE = fileURLToPath(new URL('../mcp/js-guest.mjs', import.meta.url));
const SDK_FILE = createRequire(import.meta.url).resolve('@jackwener/browsermcp/adapter-sdk');
const HOST = /^browsermcp-[0-9a-f]{32}\.invalid$/;

/** Sessions whose pages are isolates; checked synchronously, e.g. in the host's `web-contents-created` handler. */
const isolateSessions = new WeakSet<Session>();
export function isIsolate(contents: WebContents): boolean {
  try { return isolateSessions.has(contents.session); } catch { return false; }
}

export interface ElectronForIsolates {
  app: Pick<App, 'getAppMetrics'>;
  session: { fromPartition(partition: string, options?: { cache?: boolean }): Session };
  WebContentsView: new (options: { webPreferences: Record<string, unknown> }) => WebContentsView;
}

export interface IsolateOptions {
  /** Directories adapter modules may be imported from (the registry's sources). */
  roots: () => string[];
  /** Resident memory of one isolate's renderer, in MB; past it the isolate is killed. Default 1024. */
  memoryLimitMb?: number;
  log?: (message: string) => void;
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>browsermcp sandbox</title>
<script type="importmap">{"imports":{"@jackwener/browsermcp/adapter-sdk":"/sdk/index.js"}}</script>
<script type="module" src="/boot.mjs"></script>`;

// The guest in the page. connect() takes the host's binding off the global object, so cell code holds only the API.
const BOOT = `import { createGuest, pack, unpack, locateSyntaxError } from '/guest.mjs';
let send;
const post = message => send(pack(message));
const guest = createGuest({ post, web: true });
addEventListener('unhandledrejection', event => {
  const reason = event.reason;
  post({ kind: 'fatal', error: { name: reason?.name ?? 'Error', message: 'Unhandled promise rejection: ' + (reason?.message ?? String(reason)) } });
});
Object.defineProperty(globalThis, '__browsermcp', { value: Object.freeze({
  connect(globals) {
    if (send) throw new Error('already connected');
    send = globalThis.${BINDING};
    delete globalThis.${BINDING};
    Object.assign(globalThis, guest.globals(unpack(globals)));
  },
  begin(id) { guest.begin(id); },
  end(id, ok, value, code, line, column) {
    if (!ok && value && value.name === 'SyntaxError' && Number.isInteger(line)) locateSyntaxError(value, code, line, column ?? 0);
    return guest.end(id, ok ? { ok: true, value } : { ok: false, error: value });
  },
  receive(text) { guest.receive(unpack(text)); },
}) });
`;

const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

/**
 * One per embedded browser: an in-memory Electron session shared by its isolates (each on its own origin and
 * renderer), and the guest factory. `electron` is loaded on first use, so hosts that never create a remote session
 * never touch it.
 */
export function createIsolates(loadElectron: () => Promise<ElectronForIsolates>, options: IsolateOptions) {
  const partition = `${ISOLATE_PARTITION_PREFIX}${randomUUID()}`;
  let configured: Session | undefined;
  const live = new Set<() => Promise<void>>();

  function sandboxSession(electron: ElectronForIsolates): Session {
    if (configured) return configured;
    const ses = electron.session.fromPartition(partition, { cache: false });
    isolateSessions.add(ses);
    // Its own files, read-only, and nothing else: no network, no local files, no websockets.
    ses.protocol.handle('https', request => serve(request.url));
    for (const scheme of ['http', 'file']) ses.protocol.handle(scheme, () => new Response('Not available in the JavaScript sandbox', { status: 403 }));
    ses.webRequest.onBeforeRequest((details, callback) => {
      let allowed = false;
      try { const url = new URL(details.url); allowed = url.protocol === 'https:' && HOST.test(url.hostname); } catch { /* refuse */ }
      callback({ cancel: !allowed });
    });
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on('will-download', event => event.preventDefault());
    // WebRTC and anything else that bypasses the URL loader go through a proxy that does not exist.
    void ses.setProxy({ proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' });
    configured = ses;
    return ses;
  }

  async function serve(raw: string): Promise<Response> {
    const url = new URL(raw);
    if (!HOST.test(url.hostname)) return new Response('Not available in the JavaScript sandbox', { status: 403 });
    const js = (body: string) => new Response(body, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' } });
    try {
      if (url.pathname === '/') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store' } });
      if (url.pathname === '/boot.mjs') return js(BOOT);
      if (url.pathname === '/guest.mjs') return js(await readFile(GUEST_FILE, 'utf8'));
      if (url.pathname === '/sdk/index.js') return js(await readFile(SDK_FILE, 'utf8'));
      const match = /^\/m\/(\d+)\/(.+)$/.exec(url.pathname);
      if (match) {
        const root = options.roots()[Number(match[1])];
        const file = root && path.resolve(root, decodeURIComponent(match[2]));
        if (root && file.startsWith(path.resolve(root) + path.sep) && /\.m?js$/.test(file)) return js(await readFile(file, 'utf8'));
      }
    } catch { /* missing file */ }
    return new Response('Not found', { status: 404 });
  }

  const factory: JsGuestFactory = Object.assign(({ globals }: { globals: unknown }): JsGuest => {
    const messageListeners = new Set<(message: any) => void>();
    const exitListeners = new Set<(reason: { code: string; message: string }) => void>();
    // The view is held for the guest's lifetime: an unreferenced view is garbage-collected with its WebContents.
    let view: WebContentsView | undefined;
    let contents: WebContents | undefined;
    let memory: ReturnType<typeof setInterval> | undefined;
    let exited = false;
    let contextId: number | undefined;
    let ready = false;
    let queue: unknown[] = [];
    let chain: Promise<unknown> = Promise.resolve();
    const exit = (code: string, message: string): void => {
      if (exited) return;
      exited = true;
      for (const listener of exitListeners) listener({ code, message });
      void terminate();
    };
    const send = <T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (!contents || contents.isDestroyed()) return Promise.reject(new Error('The JavaScript sandbox is closed'));
      return contents.debugger.sendCommand(method, params) as Promise<T>;
    };
    const deliver = (message: unknown): void => {
      chain = chain.then(() => send('Runtime.evaluate', { expression: `__browsermcp.receive(${JSON.stringify(pack(message))})` })).catch(() => {});
    };

    async function runCell(message: { run: number; code: string }): Promise<void> {
      await (chain = chain.then(() => send('Runtime.evaluate', { expression: `__browsermcp.begin(${message.run})` })));
      const group = `cell-${message.run}`;
      let evaluated: any;
      try {
        evaluated = await send('Runtime.evaluate', { expression: message.code, replMode: true, awaitPromise: true, objectGroup: group, allowUnsafeEvalBlockedByCSP: true });
      } catch (error) {
        evaluated = { exceptionDetails: { text: String((error as Error).message ?? error) } };
      }
      const details = evaluated.exceptionDetails;
      const remote = details ? details.exception : evaluated.result;
      const arg = !remote ? { value: { name: 'Error', message: details?.text ?? 'Evaluation failed' } }
        : remote.objectId ? { objectId: remote.objectId }
          : remote.unserializableValue !== undefined ? { unserializableValue: remote.unserializableValue } : { value: remote.value };
      try {
        await send('Runtime.callFunctionOn', {
          functionDeclaration: 'function (id, ok, value, code, line, column) { return __browsermcp.end(id, ok, value, code, line, column); }',
          executionContextId: contextId,
          arguments: [{ value: message.run }, { value: !details }, arg, { value: message.code }, { value: details?.lineNumber }, { value: details?.columnNumber }],
        });
      } finally { void send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => {}); }
    }

    function dispatch(message: any): void {
      if (message?.kind === 'run') void runCell(message).catch(error => exit('js_sandbox_failed', `The JavaScript sandbox failed: ${String((error as Error)?.message ?? error)}`));
      else deliver(message);
    }

    async function terminate(): Promise<void> {
      exited = true;
      live.delete(terminate);
      if (memory) clearInterval(memory);
      if (!contents || contents.isDestroyed()) return;
      try { contents.debugger.detach(); } catch { /* not attached */ }
      try { contents.forcefullyCrashRenderer(); } catch { /* no renderer */ }
      try { contents.close({ waitForBeforeUnload: false }); } catch { /* already closing */ }
      view = undefined;
    }
    live.add(terminate);

    async function start(): Promise<void> {
      const electron = await loadElectron();
      if (exited) return;
      view = new electron.WebContentsView({ webPreferences: {
        session: sandboxSession(electron), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        webSecurity: true, backgroundThrottling: false, spellcheck: false, webviewTag: false, plugins: false, enableWebSQL: false, safeDialogs: true, navigateOnDragDrop: false,
      } });
      const wc = contents = view.webContents;
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', event => event.preventDefault());
      wc.on('will-redirect', event => event.preventDefault());
      wc.on('will-attach-webview', event => event.preventDefault());
      wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      wc.on('render-process-gone', (_event, details) => exit('js_sandbox_failed', `The JavaScript sandbox ended (${details.reason}).`));
      wc.on('unresponsive', () => exit('js_sandbox_unresponsive', 'The JavaScript sandbox stopped responding and was stopped.'));
      wc.on('destroyed', () => exit('js_sandbox_failed', 'The JavaScript sandbox was closed.'));
      const limitMb = options.memoryLimitMb ?? 1024;
      memory = setInterval(() => {
        try {
          const pid = wc.getOSProcessId();
          const metric = electron.app.getAppMetrics().find(entry => entry.pid === pid);
          if (metric && metric.memory.workingSetSize > limitMb * 1024) exit('js_sandbox_memory', `The JavaScript sandbox used more than ${limitMb} MB and was stopped.`);
        } catch { /* already gone */ }
      }, 1000);
      memory.unref?.();
      wc.debugger.on('message', (_event, method, params) => {
        if (method === 'Runtime.executionContextCreated' && params.context?.auxData?.isDefault) contextId = params.context.id;
        if (method !== 'Runtime.bindingCalled' || params.name !== BINDING) return;
        let message: any;
        try { message = unpack(params.payload); } catch { return; }
        for (const listener of messageListeners) listener(message);
      });
      wc.debugger.attach('1.3');
      // A view that has never navigated has no renderer to answer CDP yet: send both, then load, then connect the
      // page (its module ran before the load finished) once the binding exists.
      await Promise.all([send('Runtime.enable'), send('Runtime.addBinding', { name: BINDING }), wc.loadURL(`https://browsermcp-${randomUUID().replaceAll('-', '')}.invalid/`)]);
      const connected = await send('Runtime.evaluate', { expression: `__browsermcp.connect(${JSON.stringify(pack(globals))})` });
      if (connected.exceptionDetails) throw new Error(connected.exceptionDetails.exception?.description ?? connected.exceptionDetails.text);
      ready = true;
      const waiting = queue; queue = [];
      for (const item of waiting) dispatch(item);
    }
    void start().catch(error => exit('js_sandbox_failed', `The JavaScript sandbox could not start: ${String((error as Error)?.message ?? error)}`));

    return {
      post: message => { if (ready) dispatch(message); else queue.push(message); },
      onMessage: listener => { messageListeners.add(listener); },
      onExit: listener => { exitListeners.add(listener); },
      terminate,
    };
  }, {
    moduleUrl(file: string): string {
      const roots = options.roots();
      const index = roots.findIndex(root => file.startsWith(path.resolve(root) + path.sep));
      if (index < 0) throw Object.assign(new Error(`${file} is not in an adapter source`), { code: 'adapter_load' });
      return `/m/${index}/${path.relative(roots[index], file).split(path.sep).map(encodeURIComponent).join('/')}`;
    },
  });

  return {
    factory,
    isIsolate,
    async dispose(): Promise<void> { await Promise.all([...live].map(stop => stop())); },
  };
}
