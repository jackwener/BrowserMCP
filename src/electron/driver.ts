import type { WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { INJECTED_SOURCE } from '../shared/injected-source.js';
import { installEngineJs, pageCallJs, unwrapPageResult, PAGE_GLOBAL, frameSteps, performAct } from '../shared/engine.js';
import { SECRET_SCAN_JS } from '../shared/redact.js';
import type { ActSpec, FrameStep, DialogInfo } from '../protocol.js';
import { ActionError } from '../api/errors.js';
import { InflightRequests } from '../shared/inflight.js';
import { adoptClosedShadowRoots } from '../shared/closed-shadow.js';

/** Page-level prompts the driver sees first; the backend turns them into pending items. */
export interface DriverPrompts {
  /** A JavaScript dialog opened (info) or closed (null). sessionId is the frame target that raised it, absent for the page itself. */
  dialog?(info: DialogInfo | null, sessionId?: string): void;
  /** A file input asked for files while the agent was acting on the page (agentTurn); the OS file dialog was not shown. */
  fileChooser?(chooser: FileChooser): void;
  /**
   * A document went away: a frame navigated (frameId) or detached, or an out-of-process frame's target
   * (sessionId) did. A frame without a parent and without a session is the page's own main frame.
   */
  documentGone?(gone: { frameId?: string; sessionId?: string; main: boolean }): void;
}

/** A file input's chooser the agent intercepted. A directory input (webkitdirectory) reports mode selectSingle. */
export interface FileChooser { mode: 'selectSingle' | 'selectMultiple'; backendNodeId: number; frameId?: string; sessionId?: string }

/**
 * How long file choosers stay intercepted after the agent's last action on the page: a page that opens
 * its chooser a moment after the click (a handler that awaits first) still hands it to the agent.
 */
export const FILE_CHOOSER_GRACE_MS = 1000;

type Evaluation = { result: { value?: unknown; objectId?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } };

/**
 * CDP stays on the application's registered target; no remote-debugging port is opened.
 *
 * The Runtime domain is never enabled (rebrowser-patches', Patchright's): with it on, a page can
 * tell a debugger is attached (console.debug of an Error whose `stack` getter runs when the
 * inspector serializes it — the most common CDP check). Nothing here needs its events: the
 * engine runs in an isolated world made with Page.createIsolatedWorld (its context id comes back
 * with it, invalidated by Page navigation events and recreated once on a stale-context error),
 * the top frame's main world is Runtime.evaluate's default context, and a child frame's main
 * world is reached through its own target session or, same-process, through its document: read
 * in the engine's world, resolved again by node in the page's own world, and the expression
 * called on that object (rebrowser-patches' default lookup: nothing added to the page).
 */
export class ElectronDriver {
  private attached = false;
  private contexts = new Map<string, number>();
  private targets = new Map<string, { sessionId: string; type: string }>();
  /** In-process child frames hosted inside an OOPIF target: frameId → owning OOPIF sessionId. */
  private frameSessions = new Map<string, string>();
  private disposed = false;
  private readonly network = new Map<string, Record<string, unknown>>();
  /** Requests an action started, for its settle; the page's own session only (not child targets). */
  private readonly inflight = new InflightRequests();
  private readonly bodies = new Set<Promise<void>>();
  private capturePattern = '';
  private initialization?: Promise<void>;
  dialogInfo: DialogInfo | null = null;
  private dialogSession?: string;
  /** Commands in flight when a dialog opens: the page is frozen until it is answered, so they fail now instead of timing out. */
  private readonly dialogWaiters = new Set<(info: DialogInfo) => void>();
  /** Commands in flight on a child target session (OOPIF): Electron may drop their reply when the target detaches, so fail them immediately on detach. */
  private readonly sessionWaiters = new Map<string, Set<() => void>>();
  /**
   * File choosers are the agent's only while it acts on the page (agentTurn, and FILE_CHOOSER_GRACE_MS
   * after): your own clicks open the OS file dialog, as in any browser, even on a tab the agent holds.
   * Interception also aborts a page's showOpenFilePicker(), one more reason it is never left on.
   */
  private agentTurns = 0;
  private intercepting = false;
  private releaseTimer?: ReturnType<typeof setTimeout>;
  /** Choosers to open in the OS file dialog once the agent's turn is over (openNativeChooser). */
  private nativeQueue: FileChooser[] = [];
  interceptGraceMs = FILE_CHOOSER_GRACE_MS;
  private readonly onMessage = (_event: unknown, method: string, params: any, sessionId?: string) => {
    // A new document (or a frame gone) takes its isolated worlds with it.
    if (method === 'Page.frameNavigated' || method === 'Page.frameDetached') this.contexts.clear();
    if (method === 'Page.frameNavigated') this.prompts.documentGone?.({ frameId: params.frame?.id, ...(sessionId && { sessionId }), main: !params.frame?.parentId && !sessionId });
    if (method === 'Page.frameDetached') this.prompts.documentGone?.({ frameId: params.frameId, ...(sessionId && { sessionId }), main: false });
    if (method === 'Target.attachedToTarget') {
      const type = String(params.targetInfo?.type ?? '');
      this.targets.set(params.targetInfo.targetId, { sessionId: params.sessionId, type });
      if (!type || type === 'iframe') {
        // Its Page events say when its documents change; Runtime stays off there too.
        void this.send('Page.enable', {}, params.sessionId).catch(() => {});
        // A file input in an out-of-process frame (an extension's or another site's) asks its own target.
        if (this.intercepting) this.quiet('Page.setInterceptFileChooserDialog', { enabled: true }, params.sessionId);
        // Auto-attach is per target: without it here, a frame of another site inside this frame (any depth) would have
        // no session, and routing, evaluation and the secret scan could not reach it.
        void this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, params.sessionId).catch(() => {});
      }
      void this.send('Runtime.runIfWaitingForDebugger', {}, params.sessionId).catch(() => {});
    }
    if (method === 'Target.detachedFromTarget') {
      for (const [id, info] of this.targets) if (info.sessionId === params.sessionId) this.targets.delete(id);
      for (const [id, session] of this.frameSessions) if (session === params.sessionId) this.frameSessions.delete(id);
      this.contexts.clear();
      const waiters = this.sessionWaiters.get(params.sessionId);
      if (waiters) { this.sessionWaiters.delete(params.sessionId); for (const fail of [...waiters]) fail(); }
      this.prompts.documentGone?.({ sessionId: params.sessionId, main: false });
    }
    if (method.startsWith('Network.') && !sessionId) this.inflight.note(method, params);
    if (method === 'Network.requestWillBeSent') {
      const request = params.request;
      if (!this.capturePattern || request.url.includes(this.capturePattern)) {
        this.network.set(params.requestId, { requestId: params.requestId, url: request.url, method: request.method, type: params.type, timestamp: params.timestamp, requestBodyPreview: request.postData?.slice(0, 16000), requestBodyFullSize: request.postData?.length, requestBodyTruncated: Boolean(request.postData && request.postData.length > 16000) });
        while (this.network.size > 500) this.network.delete(this.network.keys().next().value!);
      }
    }
    if (method === 'Network.responseReceived') {
      const entry = this.network.get(params.requestId);
      if (entry) Object.assign(entry, { status: params.response.status, mimeType: params.response.mimeType });
    }
    if (method === 'Network.loadingFailed') {
      const entry = this.network.get(params.requestId);
      if (entry) Object.assign(entry, { finished: true, error: params.errorText });
    }
    if (method === 'Network.loadingFinished') {
      const entry = this.network.get(params.requestId);
      if (entry) {
        const body = (async () => {
          try {
            if (/json|text|javascript|xml/.test(String(entry.mimeType ?? ''))) {
              const result = await this.send('Network.getResponseBody', { requestId: params.requestId }, sessionId);
              const value = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : String(result.body);
              Object.assign(entry, { responsePreview: value.slice(0, 64000), responseBodyFullSize: value.length, responseBodyTruncated: value.length > 64000 });
            }
          } catch (error) { entry.responseBodyError = String(error); }
          finally { entry.finished = true; }
        })();
        this.bodies.add(body); void body.finally(() => this.bodies.delete(body));
      }
    }
    if (method === 'Page.javascriptDialogOpening') {
      this.dialogInfo = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url, openedAt: Date.now() };
      this.dialogSession = sessionId;
      this.prompts.dialog?.(this.dialogInfo, sessionId);
      for (const waiter of [...this.dialogWaiters]) waiter(this.dialogInfo);
    }
    if (method === 'Page.javascriptDialogClosed') { this.dialogInfo = null; this.dialogSession = undefined; this.prompts.dialog?.(null, sessionId); }
    if (method === 'Page.fileChooserOpened' && typeof params.backendNodeId === 'number') {
      this.prompts.fileChooser?.({ mode: params.mode === 'selectMultiple' ? 'selectMultiple' : 'selectSingle', backendNodeId: params.backendNodeId, ...(params.frameId && { frameId: params.frameId }), ...(sessionId && { sessionId }) });
    }
  };
  private readonly onDetach = () => {
    this.debuggerApi.removeListener('message', this.onMessage);
    this.debuggerApi.removeListener('detach', this.onDetach);
    this.attached = false; this.initialization = undefined; this.intercepting = false;
    this.contexts.clear(); this.targets.clear(); this.frameSessions.clear();
    for (const waiters of this.sessionWaiters.values()) for (const fail of [...waiters]) fail();
    this.sessionWaiters.clear();
  };

  private readonly debuggerApi: WebContents['debugger'];
  constructor(readonly contents: WebContents, private readonly pageModule: string = readFileSync(new URL('./page.js', import.meta.url), 'utf8'), private readonly prompts: DriverPrompts = {}) {
    // Keep the emitter: accessing contents.debugger after WebContents destruction throws.
    this.debuggerApi = contents.debugger;
  }

  async ready(): Promise<void> {
    if (this.disposed || this.contents.isDestroyed()) throw new ActionError('stale_page', 'Page is no longer available');
    if (!this.initialization) this.initialization = this.initialize().catch(error => { this.initialization = undefined; throw error; });
    return this.initialization;
  }
  private async initialize(): Promise<void> {
    const debuggerApi = this.debuggerApi;
    if (debuggerApi.isAttached()) throw new ActionError('debugger_in_use', 'The page debugger is already owned by another client');
    debuggerApi.attach('1.3');
    this.attached = true;
    debuggerApi.on('message', this.onMessage);
    debuggerApi.on('detach', this.onDetach);
    try {
      await this.send('Page.enable');
      await this.send('Network.enable');
      await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    } catch (error) { this.dispose(); throw error; }
  }
  /**
   * Run one agent command on the page with file choosers intercepted: a chooser the page opens meanwhile
   * (or within interceptGraceMs after the last command ends) becomes a pending item instead of the OS dialog.
   */
  async agentTurn<T>(run: () => Promise<T>): Promise<T> {
    this.agentTurns++;
    clearTimeout(this.releaseTimer); this.releaseTimer = undefined;
    try {
      await this.ready();
      await this.setIntercept(true);
      return await run();
    } finally {
      if (--this.agentTurns === 0 && !this.disposed) {
        this.releaseTimer = setTimeout(() => { this.releaseTimer = undefined; if (!this.agentTurns) void this.setIntercept(false); }, this.interceptGraceMs);
      }
    }
  }
  /** Whether file choosers go to the agent right now. */
  get interceptsFileChoosers(): boolean { return this.intercepting; }
  private async setIntercept(on: boolean): Promise<void> {
    if (this.intercepting === on || this.disposed || !this.attached) return;
    this.intercepting = on;
    // Every target of the page: a file input in an out-of-process frame asks its own. Not fatal: without it
    // the chooser simply opens the OS dialog. Sent past the dialog guard: the browser side answers while a dialog is open.
    await Promise.all([undefined, ...this.iframeSessions()].map(session => this.quietly('Page.setInterceptFileChooserDialog', { enabled: on }, session)));
    if (!on && !this.intercepting) for (const chooser of this.nativeQueue.splice(0)) void this.openNativeChooser(chooser);
  }
  private quiet(method: string, params: Record<string, unknown>, sessionId?: string): void { void this.quietly(method, params, sessionId); }
  private async quietly(method: string, params: Record<string, unknown>, sessionId?: string): Promise<void> {
    if (this.disposed || this.contents.isDestroyed() || !this.attached) return;
    try { await this.debuggerApi.sendCommand(method, params, sessionId || undefined); } catch { /* target gone */ }
  }
  /** The input behind an intercepted chooser: what it accepts, whether it takes several files or a directory. Null when it is gone. */
  async describeFileInput(chooser: FileChooser): Promise<{ accept?: string; multiple: boolean; directory: boolean } | null> {
    try {
      const { node } = await this.send('DOM.describeNode', { backendNodeId: chooser.backendNodeId }, chooser.sessionId, 5000);
      const attributes: string[] = node?.attributes ?? [];
      const attribute = (name: string) => { const at = attributes.findIndex((value, index) => index % 2 === 0 && value.toLowerCase() === name); return at < 0 ? undefined : attributes[at + 1]; };
      const accept = attribute('accept')?.trim();
      return { ...(accept && { accept }), multiple: chooser.mode === 'selectMultiple', directory: attribute('webkitdirectory') !== undefined };
    } catch { return null; }
  }
  /**
   * Open the input's own chooser in the OS file dialog, for you to answer: what the page asked for (accept,
   * multiple, directory), its change or cancel event as usual. While the agent is acting on the page, it waits
   * for the turn to end (an intercepted chooser would come straight back). False when the input is gone.
   */
  async openNativeChooser(chooser: FileChooser): Promise<boolean> {
    if (this.disposed || this.contents.isDestroyed()) return false;
    if (this.intercepting || this.agentTurns) { this.nativeQueue.push(chooser); return true; }
    let objectId: string | undefined;
    try {
      ({ object: { objectId } } = await this.send('DOM.resolveNode', { backendNodeId: chooser.backendNodeId }, chooser.sessionId, 5000));
      // userGesture: a file input opens its chooser only with the user activation the click had.
      const opened = await this.send('Runtime.callFunctionOn', {
        objectId, returnByValue: true, userGesture: true,
        functionDeclaration: 'function () { if (!this.isConnected || this.disabled) return false; try { this.showPicker(); } catch { this.click(); } return true; }',
      }, chooser.sessionId, 5000);
      return opened?.result?.value === true;
    } catch { return false; }
    finally { if (objectId) await this.send('Runtime.releaseObject', { objectId }, chooser.sessionId).catch(() => {}); }
  }
  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15000): Promise<any> {
    if (this.disposed || this.contents.isDestroyed() || !this.attached) throw new ActionError('stale_page', 'Debugger target is unavailable');
    const answering = method === 'Page.handleJavaScriptDialog';
    if (this.dialogInfo && !answering) throw dialogOpen(this.dialogInfo, method);
    let timer: ReturnType<typeof setTimeout>;
    let waiter: ((info: DialogInfo) => void) | undefined;
    let sessionFail: (() => void) | undefined;
    const command = this.debuggerApi.sendCommand(method, params, sessionId || undefined);
    // Avoid unhandled rejections if a timeout, dialog, or target detach settles the race before sendCommand rejects.
    command.catch(() => {});
    return Promise.race([
      command,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ActionError('command_outcome_unknown', `${method} timed out; it may have executed`)), timeoutMs);
        if (!answering) { waiter = info => reject(dialogOpen(info, method)); this.dialogWaiters.add(waiter); }
        if (sessionId) {
          sessionFail = () => reject(new ActionError('frame_unreachable', `Session with given id not found (${method} interrupted by target detach)`));
          let set = this.sessionWaiters.get(sessionId);
          if (!set) this.sessionWaiters.set(sessionId, set = new Set());
          set.add(sessionFail);
        }
      }),
    ]).finally(() => {
      clearTimeout(timer);
      if (waiter) this.dialogWaiters.delete(waiter);
      if (sessionId && sessionFail) {
        const set = this.sessionWaiters.get(sessionId);
        set?.delete(sessionFail);
        if (set && !set.size) this.sessionWaiters.delete(sessionId);
      }
    });
  }
  sessionFor(frameId: string): string | undefined { return this.targets.get(frameId)?.sessionId ?? this.frameSessions.get(frameId); }
  private iframeSessions(): string[] { return [...new Set([...this.targets.values()].filter(t => !t.type || t.type === 'iframe').map(t => t.sessionId))]; }
  async evaluate(expression: string, contextId?: number, frameId?: string, timeoutMs = 15000, byValue = true): Promise<unknown> {
    await this.ready();
    const result: Evaluation = await this.send('Runtime.evaluate', { expression, ...(contextId !== undefined && { contextId }), awaitPromise: true, returnByValue: byValue, userGesture: true }, frameId ? this.sessionFor(frameId) : undefined, timeoutMs);
    if (result.exceptionDetails) throw new ActionError('page_error', result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Page evaluation failed');
    return byValue ? result.result.value : result.result.objectId;
  }
  async rootFrame(): Promise<string> { await this.ready(); return (await this.send('Page.getFrameTree')).frameTree.frame.id; }
  async engineContext(frameId: string): Promise<number> {
    const existing = this.contexts.get(frameId);
    if (existing !== undefined) return existing;
    const { executionContextId } = await this.send('Page.createIsolatedWorld', { frameId, worldName: 'browsermcp-engine' }, this.sessionFor(frameId));
    await this.evaluate(installEngineJs(INJECTED_SOURCE, this.pageModule), executionContextId, frameId);
    this.contexts.set(frameId, executionContextId);
    return executionContextId;
  }
  /**
   * Secret field values in every frame, cross-origin iframes included: a small scan (SECRET_SCAN_JS) in an isolated
   * world of each frame, without installing the page engine there. Each process's frame tree is walked through its
   * own session. Frames that do not answer in time are skipped.
   */
  async secretValues(timeoutMs = 500): Promise<string[]> {
    await this.ready();
    const sessions: Array<string | undefined> = [undefined, ...this.iframeSessions()];
    const frames: Array<{ frameId: string; session?: string }> = [];
    const walk = (tree: any, session?: string): void => { if (frames.length >= 24) return; frames.push({ frameId: tree.frame.id, session }); for (const child of tree.childFrames ?? []) walk(child, session); };
    await Promise.all(sessions.map(async (session) => { try { walk((await this.send('Page.getFrameTree', {}, session, timeoutMs)).frameTree, session); } catch { /* target gone */ } }));
    const out = new Set<string>();
    await Promise.all(frames.map(async ({ frameId, session }) => {
      const key = `secrets:${session ?? ''}:${frameId}`;
      try {
        let context = this.contexts.get(key);
        if (context === undefined) { context = (await this.send('Page.createIsolatedWorld', { frameId, worldName: 'browsermcp-secrets' }, session, timeoutMs)).executionContextId as number; this.contexts.set(key, context); }
        const r = await this.send('Runtime.evaluate', { expression: SECRET_SCAN_JS, contextId: context, returnByValue: true }, session, timeoutMs);
        if (r.exceptionDetails) { this.contexts.delete(key); return; }
        for (const v of Array.isArray(r.result?.value) ? r.result.value : []) if (typeof v === 'string' && v.length >= 4) out.add(v);
      } catch { this.contexts.delete(key); /* a frame of another process, or gone */ }
    }));
    return [...out];
  }
  async callIn(frameId: string, fn: string, args?: unknown, timeoutMs?: number): Promise<unknown> {
    return unwrapPageResult(await this.inEngine(frameId, context => this.evaluate(pageCallJs(fn, args), context, frameId, timeoutMs)));
  }
  /**
   * Run in the frame's engine world; a world gone with its document since (no Runtime events
   * to say so: a navigation the Page events haven't reported yet) is made again, once.
   */
  private async inEngine<T>(frameId: string, run: (context: number) => Promise<T>): Promise<T> {
    try { return await run(await this.engineContext(frameId)); }
    catch (error) {
      if (!isStaleContext(error)) throw error;
      this.contexts.delete(frameId);
      return run(await this.engineContext(frameId));
    }
  }
  /** Answer the open JavaScript dialog on the target that raised it. */
  async answerDialog(accept: boolean, promptText?: string): Promise<void> {
    await this.ready();
    await this.send('Page.handleJavaScriptDialog', { accept, ...(promptText !== undefined && { promptText }) }, this.dialogSession);
  }
  /** Give a suppressed file chooser its files; an empty list leaves the input unchanged (cancel). */
  async answerFileChooser(chooser: { backendNodeId: number; sessionId?: string }, files: string[]): Promise<void> {
    if (!files.length) return;
    await this.ready();
    await this.send('DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId }, chooser.sessionId);
  }
  private async enterProbedFrame(
    parentFrameId: string,
    parentSession: string | undefined,
    probe: { x: number; y: number },
    offset: { x: number; y: number },
    topOffset: { x: number; y: number },
  ): Promise<{ frameId: string; sessionId?: string }> {
    const objectId = await this.inEngine(parentFrameId, context => this.evaluate(`globalThis.${PAGE_GLOBAL}.frameElement()`, context, parentFrameId, 5000, false));
    if (typeof objectId !== 'string') throw new ActionError('frame_unreachable', 'Frame owner disappeared');
    try {
      const { node } = await this.send('DOM.describeNode', { objectId }, parentSession);
      if (!node.frameId) throw new ActionError('frame_unreachable', 'Frame is not ready');
      const childFrameId = String(node.frameId);
      const ownSession = this.targets.get(childFrameId)?.sessionId;
      const nextSession = ownSession ?? parentSession;
      if (!ownSession && parentSession) this.frameSessions.set(childFrameId, parentSession);
      topOffset.x += probe.x; topOffset.y += probe.y;
      // Crossing into an OOPIF target switches to its own RenderWidgetHost: Input.* on that session takes OOPIF-local
      // coordinates and delivers in background tabs where top-session hit-testing does not reach hidden OOPIFs.
      if (nextSession !== parentSession) { offset.x = 0; offset.y = 0; }
      else { offset.x += probe.x; offset.y += probe.y; }
      return { frameId: childFrameId, sessionId: nextSession };
    } finally {
      await this.send('Runtime.releaseObject', { objectId }, parentSession).catch(() => {});
      await this.callIn(parentFrameId, 'clearFrameProbe', undefined, 2000).catch(() => {});
    }
  }
  async route(frame?: FrameStep | FrameStep[], scroll = false): Promise<{ frameId: string; sessionId?: string; offset: { x: number; y: number }; topOffset: { x: number; y: number } }> {
    let frameId = await this.rootFrame();
    let sessionId: string | undefined;
    const offset = { x: 0, y: 0 };
    const topOffset = { x: 0, y: 0 };
    for (const step of frameSteps(frame)) {
      // An extension's in-page menu (a password manager's) often hangs its iframe inside a closed shadow root.
      await this.exposeClosedShadowRoots(frameId);
      const probe = await this.callIn(frameId, 'frameProbe', { step, scroll }) as { found: boolean; x: number; y: number };
      if (!probe.found) throw new ActionError('frame_not_found', `No iframe matches ${JSON.stringify(step)}`);
      ({ frameId, sessionId } = await this.enterProbedFrame(frameId, sessionId, probe, offset, topOffset));
    }
    return { frameId, sessionId, offset, topOffset };
  }
  /** Descend from a starting frame into any iframe (including inside closed shadow roots) under viewport point (x, y). */
  private async routePoint(
    start: { frameId: string; sessionId?: string; offset: { x: number; y: number }; topOffset: { x: number; y: number } },
    x: number,
    y: number,
  ): Promise<{ frameId: string; sessionId?: string; offset: { x: number; y: number }; topOffset: { x: number; y: number }; x: number; y: number; unenterableFrame: boolean }> {
    let frameId = start.frameId;
    let sessionId = start.sessionId;
    const offset = { ...start.offset };
    const topOffset = { ...start.topOffset };
    let localX = x, localY = y;
    let unenterableFrame = false;
    for (let depth = 0; depth < 8; depth++) {
      await this.exposeClosedShadowRoots(frameId);
      const probe = await this.callIn(frameId, 'frameAtPoint', { x: localX, y: localY }) as { found: boolean; x: number; y: number };
      if (!probe.found) break;
      const nextOffset = { ...offset }, nextTop = { ...topOffset };
      try {
        const next = await this.enterProbedFrame(frameId, sessionId, probe, nextOffset, nextTop);
        await this.engineContext(next.frameId);
        frameId = next.frameId;
        sessionId = next.sessionId;
        offset.x = nextOffset.x; offset.y = nextOffset.y;
        topOffset.x = nextTop.x; topOffset.y = nextTop.y;
        localX -= probe.x; localY -= probe.y;
      } catch {
        unenterableFrame = true;
        break;
      }
    }
    return { frameId, sessionId, offset, topOffset, x: localX, y: localY, unenterableFrame };
  }
  /** Hand the frame's closed shadow roots to its engine world (see src/shared/closed-shadow.ts). */
  exposeClosedShadowRoots(frameId: string): Promise<number> {
    return adoptClosedShadowRoots({
      evaluateHandle: async expression => await this.inEngine(frameId, context => this.evaluate(expression, context, frameId, 5000, false)) as string | undefined,
      cdp: (method, params) => this.send(method, params, this.sessionFor(frameId), 5000),
      engineContextId: () => this.engineContext(frameId),
    });
  }
  async pageCall(fn: string, args?: unknown, timeoutMs?: number, frame?: FrameStep | FrameStep[]): Promise<unknown> {
    const { frameId } = await this.route(frame);
    // Page-module reads (observe, find, read, expect) see controls inside closed shadow roots once they are adopted.
    await this.exposeClosedShadowRoots(frameId);
    return this.callIn(frameId, fn, args, timeoutMs);
  }
  /**
   * The page's own world (its globals): the top frame's is Runtime.evaluate's default; a frame
   * in a process of its own, its session's default. A same-process child frame's has no id
   * without Runtime's events, so it is reached through an object living in it: the frame's
   * document, read in the engine's world, resolved by node in the page's world (DOM.resolveNode
   * resolves there by default), and the expression run with Runtime.callFunctionOn on it.
   */
  async evaluateMain(expression: string, frame?: FrameStep | FrameStep[], timeoutMs = 15000): Promise<unknown> {
    if (!frameSteps(frame).length) return this.evaluate(expression, undefined, undefined, timeoutMs);
    const { frameId, sessionId } = await this.route(frame);
    if (this.targets.has(frameId)) return this.evaluate(expression, undefined, frameId, timeoutMs);
    const isolated = await this.inEngine(frameId, context => this.evaluate('document', context, frameId, 5000, false));
    if (typeof isolated !== 'string') throw new ActionError('frame_unreachable', 'Frame document is not ready');
    let main: string | undefined;
    try {
      const { node } = await this.send('DOM.describeNode', { objectId: isolated }, sessionId);
      main = (await this.send('DOM.resolveNode', { backendNodeId: node.backendNodeId }, sessionId)).object?.objectId;
      if (!main) throw new ActionError('frame_unreachable', 'Frame main world is not ready');
      const result: Evaluation = await this.send('Runtime.callFunctionOn', {
        objectId: main,
        functionDeclaration: `function () { return (0, eval)(${JSON.stringify(expression)}); }`,
        awaitPromise: true, returnByValue: true, userGesture: true,
      }, sessionId, timeoutMs);
      if (result.exceptionDetails) throw new ActionError('page_error', result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'Page evaluation failed');
      return result.result.value;
    } finally {
      await this.send('Runtime.releaseObject', { objectId: isolated }, sessionId).catch(() => {});
      if (main) await this.send('Runtime.releaseObject', { objectId: main }, sessionId).catch(() => {});
    }
  }
  async startCapture(pattern = ''): Promise<void> { await this.ready(); this.capturePattern = pattern; }
  async readCapture(): Promise<unknown[]> {
    await Promise.all([...this.bodies]);
    const entries: unknown[] = [];
    for (const [id, entry] of this.network) if (entry.finished) { entries.push(entry); this.network.delete(id); }
    return entries;
  }
  async frames(): Promise<Array<{ index: number; route: number[]; frameId: string; name: string; url: string; crossOrigin: boolean; oopif: boolean }>> {
    await this.ready();
    const sessions: Array<string | undefined> = [undefined, ...this.iframeSessions()];
    const meta = new Map<string, { id: string; url: string; name: string; oopif: boolean }>();
    let rootId = '';
    let rootOrigin: string | null = null;
    const originOf = (u: string) => { try { return new URL(u).origin; } catch { return null; } };
    const collectTree = (tree: any, session?: string, isRootSession = false): void => {
      if (!tree?.frame?.id) return;
      const id = String(tree.frame.id);
      const isOopif = Boolean(session && this.targets.has(id));
      if (session && !this.targets.has(id)) this.frameSessions.set(id, session);
      if (isRootSession && !rootId) { rootId = id; rootOrigin = originOf(String(tree.frame.url ?? '')); }
      meta.set(id, { id, url: String(tree.frame.url ?? ''), name: String(tree.frame.name ?? ''), oopif: isOopif });
      for (const child of tree.childFrames ?? []) collectTree(child, session, false);
    };
    await Promise.all(sessions.map(async (session) => {
      try { collectTree((await this.send('Page.getFrameTree', {}, session, 5000)).frameTree, session, session === undefined); }
      catch { /* target gone */ }
    }));
    if (!rootId || meta.size <= 1) return [];
    const out: Array<{ index: number; route: number[]; frameId: string; name: string; url: string; crossOrigin: boolean; oopif: boolean }> = [];
    const seen = new Set<string>([rootId]);
    const walk = async (frameId: string, parentRoute: number[], depth: number): Promise<void> => {
      if (depth >= 4 || out.length >= 24) return;
      const session = this.sessionFor(frameId);
      await this.exposeClosedShadowRoots(frameId);
      const list = await this.inEngine(frameId, context => this.evaluate(`(() => { const f = globalThis.${PAGE_GLOBAL}.frameElements?.(); return f && f.length ? f : null; })()`, context, frameId, 5000, false)).catch(() => undefined) as string | undefined;
      if (!list) return;
      const handles: string[] = [list];
      const children: Array<{ index: number; frameId: string }> = [];
      try {
        const { result } = await this.send('Runtime.getProperties', { objectId: list, ownProperties: true }, session, 5000) as { result: Array<{ name: string; value?: { objectId?: string } }> };
        const elems = result.filter(p => /^\d+$/.test(p.name) && p.value?.objectId).sort((a, b) => Number(a.name) - Number(b.name));
        for (const e of elems) handles.push(e.value!.objectId!);
        const described = await Promise.all(elems.map(e =>
          this.send('DOM.describeNode', { objectId: e.value!.objectId! }, session, 5000)
            .then(r => ({ index: Number(e.name), frameId: r?.node?.frameId ? String(r.node.frameId) : '' }))
            .catch(() => ({ index: Number(e.name), frameId: '' })),
        ));
        for (const item of described) if (item.frameId) children.push(item);
      } finally {
        await Promise.all(handles.map(objectId => this.send('Runtime.releaseObject', { objectId }, session).catch(() => {})));
      }
      for (const child of children) {
        if (out.length >= 24 || seen.has(child.frameId)) continue;
        seen.add(child.frameId);
        const ownSession = this.targets.get(child.frameId)?.sessionId;
        if (!ownSession && session) this.frameSessions.set(child.frameId, session);
        let info = meta.get(child.frameId);
        if (!info && ownSession) {
          try {
            collectTree((await this.send('Page.getFrameTree', {}, ownSession, 3000)).frameTree, ownSession, false);
            info = meta.get(child.frameId);
          } catch { /* target gone */ }
        }
        const url = info?.url ?? '';
        const oopif = Boolean(ownSession || info?.oopif);
        const o = originOf(url);
        const route = [...parentRoute, child.index];
        out.push({ index: out.length, route, frameId: child.frameId, name: info?.name ?? '', url, crossOrigin: oopif || o === null || o === 'null' || o !== rootOrigin, oopif });
        await walk(child.frameId, route, depth + 1);
      }
    };
    await walk(rootId, [], 0);
    return out;
  }
  async act(spec: ActSpec) {
    const root = await this.rootFrame();
    const steps = frameSteps(spec.target.frame);
    const isPoint = typeof spec.target.x === 'number' && typeof spec.target.y === 'number';
    let route = steps.length
      ? await this.route(steps, true)
      : { frameId: root, sessionId: undefined as string | undefined, offset: { x: 0, y: 0 }, topOffset: { x: 0, y: 0 } };
    let target = spec.target;
    let unenterableFrame = false;
    if (isPoint) {
      const pointed = await this.routePoint(route, spec.target.x as number, spec.target.y as number);
      route = { frameId: pointed.frameId, sessionId: pointed.sessionId, offset: pointed.offset, topOffset: pointed.topOffset };
      target = { ...spec.target, x: pointed.x, y: pointed.y };
      unenterableFrame = pointed.unenterableFrame;
    }
    await this.exposeClosedShadowRoots(route.frameId);
    return performAct({
      call: async (fn, args, timeout) => {
        const result = await this.callIn(route.frameId, fn, args, timeout);
        // resolve scrolls the element and can move ancestor iframes: re-measure offsets before dispatching input.
        if (!isPoint && steps.length && fn === 'resolve' && (result as { ok?: boolean })?.ok) {
          const current = await this.route(steps, false);
          if (current.frameId !== route.frameId) throw new ActionError('frame_unreachable', 'The frame changed during element resolution', 'Observe and locate the target again.');
          route.sessionId = current.sessionId;
          Object.assign(route.offset, current.offset);
          Object.assign(route.topOffset, current.topOffset);
        }
        return result;
      },
      // Dispatch Input.* to the frame's owning session (OOPIF session with local coords works in foreground and background tabs).
      cdp: (method, params) => this.send(method, params, route.sessionId),
      pointOffset: route.offset,
      topOffset: route.topOffset,
      network: since => this.inflight.activity(since),
      // A click in a frame often changes the page around it (closes the dialog that holds the frame).
      ...(route.frameId !== root && { callTop: (fn: string, args?: unknown, timeout?: number) => this.callIn(root, fn, args, timeout) }),
      ...(unenterableFrame && { unenterableFrameAtPoint: true }),
      setFiles: async files => {
        const objectId = await this.inEngine(route.frameId, context => this.evaluate(`globalThis.${PAGE_GLOBAL}.actionTarget()`, context, route.frameId, 5000, false));
        try { await this.send('DOM.setFileInputFiles', { objectId, files }, this.sessionFor(route.frameId)); }
        finally { await this.send('Runtime.releaseObject', { objectId }, this.sessionFor(route.frameId)).catch(() => {}); }
      },
      waitForNavigation: async (classifyMs, timeoutMs) => {
        const before = this.contents.getURL();
        await new Promise(resolve => setTimeout(resolve, classifyMs));
        const navigated = this.contents.isLoadingMainFrame() || this.contents.getURL() !== before;
        const deadline = Date.now() + timeoutMs;
        while (!this.contents.isDestroyed() && this.contents.isLoadingMainFrame() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
        return { navigated, url: this.contents.isDestroyed() ? undefined : this.contents.getURL() };
      },
    }, { ...spec, target });
  }
  dispose(detach = true): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.releaseTimer); this.releaseTimer = undefined; this.nativeQueue = [];
    this.debuggerApi.removeListener('message', this.onMessage);
    this.debuggerApi.removeListener('detach', this.onDetach);
    if (detach && this.attached && !this.contents.isDestroyed() && this.debuggerApi.isAttached()) this.debuggerApi.detach();
    this.attached = false; this.contexts.clear(); this.targets.clear(); this.frameSessions.clear();
  }
}

/** The page is frozen by a JavaScript dialog; whatever caused it (a click) has already happened. */
function dialogOpen(info: DialogInfo, method: string): ActionError {
  return new ActionError('dialog_open', `The page opened a ${info.type} dialog ("${info.message.slice(0, 120)}"); ${method} cannot finish until it is answered`,
    'Find it in this result\'s pending list and answer it with browser.pending.resolve(id, { choice: "accept" | "dismiss" }); an action that opened it has already happened, so do not repeat it.',
    { dialog: info });
}

/** A context id that no longer names a context (its document went). */
function isStaleContext(error: unknown): boolean {
  return /Cannot find context with specified id|Execution context was destroyed|Cannot find default execution context/i.test(String((error as Error)?.message ?? error));
}
