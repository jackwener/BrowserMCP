import { compactErrorData } from '../api/errors.js';
import { readDoc } from '../docs/manifest.js';
import { selectApiReference } from '../docs/surface.js';
import { PageFunction } from '../shared/api-contract.js';
/** Persistent REPL with a per-session guest (a worker, or a sandboxed renderer) and a bridge to the existing object model. */
import { Worker } from 'node:worker_threads';
import { Tab } from '../api/tab.js';
import { Browser } from '../api/browser.js';

export interface JsRunResult { value: unknown; writes: string[]; images: Array<{ mimeType: string; base64: string }>; error?: { name: string; message: string; stack?: string; code?: string; hint?: string; data?: Record<string, unknown> } }
export interface JsImage { mimeType?: string; base64?: string; bytes?: Uint8Array | ArrayBuffer }
type ActiveRun = { id: number; phase: 'running' | 'draining'; output: JsRunResult; finish: (result: JsRunResult) => void };

/**
 * Where agent code runs. The guest (js-guest.mjs) speaks the same messages everywhere:
 * host → guest `run` (a cell), `invoke` (an adapter module), `reply`; guest → host `call`, `write`, `log`, `image`,
 * `draining`, `done`, `fatal`.
 */
export interface JsGuest {
  post(message: unknown): void;
  /** Text the guest printed outside the bridge (a module writing to stdout). */
  onOutput?(listener: (text: string) => void): void;
  onMessage(listener: (message: any) => void): void;
  /** The guest is gone (crashed, killed, exited); `reason` says why. */
  onExit(listener: (reason: { code: string; message: string }) => void): void;
  terminate(): Promise<void>;
  /** Keep the host process alive while a run is active (worker threads only). */
  ref?(): void;
  unref?(): void;
}
/** `globals`: the encoded bindings every cell sees. `moduleUrl`: how the guest imports an adapter file. */
export type JsGuestFactory = ((init: { globals: unknown }) => JsGuest) & { moduleUrl?(file: string): string };

/** The local guest: a worker thread with the in-process V8 REPL and full Node. */
export const workerGuest: JsGuestFactory = ({ globals }) => {
  const worker = new Worker(new URL('./js-worker.mjs', import.meta.url), { workerData: { globals }, execArgv: [], stdout: true, stderr: true });
  worker.unref();
  return {
    post: message => worker.postMessage(message),
    // Node modules may print outside the injected console. Never let that corrupt Native Messaging/stdio.
    onOutput: listener => { for (const stream of [worker.stdout, worker.stderr]) stream.on('data', data => listener(String(data))); },
    onMessage: listener => worker.on('message', listener),
    onExit: listener => {
      worker.on('error', error => listener({ code: 'js_worker_failed', message: error.message }));
      worker.on('exit', () => listener({ code: 'js_worker_exited', message: 'The JavaScript worker exited.' }));
    },
    terminate: async () => { await worker.terminate(); },
    ref: () => worker.ref(),
    unref: () => worker.unref(),
  };
};

export interface JsInvokeResult { ok: boolean; value?: unknown; error?: JsRunResult['error'] }

export class JsSession {
  private worker?: JsGuest;
  private active?: ActiveRun;
  private invocations = new Map<number, (result: JsInvokeResult) => void>();
  private tail: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private disposed = false;
  private cleanup?: Promise<void>;
  private cleanupError?: string;
  private references = new Map<number, any>();
  private identities = new WeakMap<object, number>();
  private pendingCalls = 0;
  private drainWaiters = new Set<() => void>();
  runs = 0;

  constructor(private readonly globals: Record<string, unknown>, private readonly onReset?: () => Promise<void>, private readonly guest: JsGuestFactory = workerGuest) {}

  status(): { state: 'idle' | 'running' | 'draining'; generation: number; pendingCalls: number; cleanupError?: string } {
    return { state: this.active ? this.active.phase : (this.pendingCalls || this.cleanup) ? 'draining' : 'idle', generation: this.generation, pendingCalls: this.pendingCalls + (this.cleanup ? 1 : 0), ...(this.cleanupError && { cleanupError: this.cleanupError }) };
  }

  reset(): { reset: true; pendingCalls: number } {
    this.stop('js_reset', 'JavaScript execution was reset.');
    return { reset: true, pendingCalls: this.pendingCalls + (this.cleanup ? 1 : 0) };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stop('js_closed', 'JavaScript session was closed.');
    // A dispatched tab creation may finish after the worker exits. Drain it before browser cleanup.
    if (this.pendingCalls) await new Promise<void>(resolve => { this.drainWaiters.add(resolve); });
    await this.cleanup;
  }

  run(code: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JsRunResult> {
    const generation = this.generation;
    const next = this.tail.then(() => {
      if (opts.signal?.aborted) return this.failure('js_cancelled', 'This call was cancelled before execution.');
      if (this.disposed || generation !== this.generation) return this.failure('js_reset', 'The session changed before this queued call could start.', 'Inspect the session and resubmit only the code you still need.');
      if (this.pendingCalls || this.cleanup) return this.failure('js_busy', 'An earlier browser/API operation is still completing.', 'Call doctor to inspect javascript.pendingCalls before submitting more code.');
      return this.execute(code, opts.timeoutMs ?? 300_000, opts.signal);
    });
    this.tail = next.catch(() => {});
    return next;
  }

  private failure(code: string, message: string, hint?: string): JsRunResult {
    return { value: undefined, writes: [], images: [], error: { name: 'Error', code, message, hint } };
  }

  private stop(code: string, message: string): void {
    const worker = this.worker;
    this.worker = undefined;
    this.generation++;
    if (worker) void worker.terminate().catch(() => {});
    for (const finish of this.invocations.values()) finish({ ok: false, error: { name: 'Error', code: code === 'js_timeout' || code === 'js_cancelled' ? 'command_outcome_unknown' : code, message, hint: 'The adapter ran in this session\'s JavaScript guest, which was stopped. Inspect the page before retrying.' } });
    this.invocations.clear();
    const active = this.active;
    if (active) active.finish({ ...active.output, error: { name: 'Error', code, message,
      hint: 'JavaScript bindings were cleared. Already dispatched API operations may still complete; inspect the page before retrying.',
      data: { bindingsCleared: true, pendingCalls: this.pendingCalls } } });
    this.references.clear();
    this.identities = new WeakMap();
    if (this.onReset && !this.cleanup) {
      this.cleanupError = undefined;
      this.cleanup = (async () => {
        if (this.pendingCalls) await new Promise<void>(resolve => this.drainWaiters.add(resolve));
        await this.onReset!();
      })().catch(error => { this.cleanupError = `Subscription cleanup failed: ${String(error)}. Retry js_reset.`; }).finally(() => { this.cleanup = undefined; });
    }
  }

  private reference(value: object): unknown {
    let id = this.identities.get(value);
    if (id === undefined) { id = this.references.size + 1; this.identities.set(value, id); this.references.set(id, value); }
    const summary = value instanceof Tab || value instanceof Browser ? value.toJSON() : { type: 'API' };
    const props = value instanceof Browser ? { id: value.id, type: value.type } : value instanceof Tab ? { ...summary, tabId: value.tabId } : summary;
    return { $remote: id, callable: typeof value === 'function', props, summary };
  }

  private encode(value: any): any {
    if (value instanceof Tab || value instanceof Browser || typeof value === 'function') return ['remote', this.reference(value)];
    if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return ['value', value];
    return Array.isArray(value) ? ['array', value.map(v => this.encode(v))] : ['object', Object.entries(value).map(([k, v]) => [k, this.encode(v)])];
  }

  private decode(node: any): any {
    if (node === undefined) return undefined;
    const [kind, value] = node;
    if (kind === 'function') return value;
    if (kind === 'array') return value.map((v: unknown) => this.decode(v));
    if (kind === 'object') return Object.fromEntries(value.map(([k, v]: [string, unknown]) => [k, this.decode(v)]));
    return this.decodeCall(node);
  }

  private decodeCall(node: any): any {
    const [kind, value] = node;
    if (kind === 'value') return value;
    if (kind === 'function') return new PageFunction(value);
    if (kind === 'remote') {
      let result = this.references.get(value.$remote);
      for (const key of value.path ?? []) result = result?.[key];
      return result;
    }
    if (kind === 'array') return value.map((v: unknown) => this.decodeCall(v));
    if (kind === 'object') return Object.fromEntries(value.map(([k, v]: [string, unknown]) => [k, this.decodeCall(v)]));
    throw new Error('Invalid RPC argument envelope');
  }

  private appendWrite(output: JsRunResult, entry: string): void {
    const remaining = 24_000 - output.writes.join('\n').length;
    const hint = '[output truncated; keep large data in a variable and return a summary]';
    if (remaining > 0) output.writes.push(entry.length <= remaining ? entry : `${entry.slice(0, remaining)}\n${hint}`);
    else if (!output.writes.at(-1)?.endsWith(hint)) output.writes.push(hint);
  }

  private startWorker(): JsGuest {
    if (this.worker) return this.worker;
    const globals = ['object', Object.entries(this.globals).map(([name, value]) => [name, name === 'sites' ? ['remote', this.reference(value as object)] : this.encode(value)])];
    const worker = this.guest({ globals });
    this.worker = worker;
    worker.onOutput?.(text => { if (worker === this.worker && this.active) this.appendWrite(this.active.output, text); });
    worker.onMessage((message) => {
      if (worker !== this.worker) return;
      if (message.kind === 'fatal') { this.stop('js_worker_failed', message.error.message); return; }
      if (message.kind === 'call') { void this.call(worker, message); return; }
      const invocation = this.invocations.get(message.run);
      if (invocation) {
        if (message.kind !== 'done') return;
        this.invocations.delete(message.run);
        try { invocation(message.ok ? { ok: true, value: this.decode(message.value) } : { ok: false, error: message.error }); }
        catch (error) { invocation({ ok: false, error: { name: 'Error', message: String(error) } }); }
        return;
      }
      const active = this.active;
      if (!active || active.id !== message.run) return;
      try {
        const value = this.decode(message.value);
        if (message.kind === 'draining') { active.phase = 'draining'; return; }
        if (message.kind === 'write' || message.kind === 'log') {
          const fmt = (v: unknown) => typeof v === 'string' ? v : safeStringify(v, 24_000);
          const entry = message.kind === 'log' ? value.values.map(fmt).join(' ') : fmt(value);
          this.appendWrite(active.output, entry);
        } else if (message.kind === 'image') active.output.images.push(normalizeImage(value));
        else if (message.kind === 'done') {
          if (message.ok) active.output.value = extractImages(value, active.output.images);
          else active.output.error ??= message.error;
          active.finish(active.output);
        }
      } catch (error) {
        // Output conversion must not end the call before its RPCs have drained.
        active.output.error ??= { name: 'Error', message: String(error) };
        if (message.kind === 'done') active.finish(active.output);
      }
    });
    worker.onExit(reason => { if (worker === this.worker) this.stop(reason.code, reason.message); });
    return worker;
  }

  /**
   * Run an adapter module inside the guest, with `context` (tab, sites, recon, args) bound to this invocation.
   * Unlike cells, invocations do not queue: an adapter may run while a cell that called it waits.
   */
  invoke(module: string, context: Record<string, unknown>): Promise<JsInvokeResult> {
    if (this.disposed) return Promise.resolve({ ok: false, error: { name: 'Error', code: 'js_closed', message: 'JavaScript session was closed.' } });
    return new Promise(resolve => {
      const worker = this.startWorker();
      const id = ++this.runs;
      worker.ref?.();
      this.invocations.set(id, result => { if (!this.active && !this.invocations.size) worker.unref?.(); resolve(result); });
      worker.post({ kind: 'invoke', run: id, module, context: this.encode(context) });
    });
  }

  private async call(worker: JsGuest, message: any): Promise<void> {
    if (this.active?.id !== message.run && !this.invocations.has(message.run)) {
      worker.post({ kind: 'reply', id: message.id, error: { code: 'js_inactive', message: 'This js call has finished. Await all API operations before returning.' } });
      return;
    }
    this.pendingCalls++;
    try {
      let target = this.references.get(message.target);
      let receiver: any;
      for (const key of message.path) { receiver = target; target = target?.[key]; }
      if (typeof target !== 'function') {
        const root = this.references.get(message.target);
        const className = root instanceof Tab ? 'Tab' : root instanceof Browser ? 'Browser' : undefined;
        const path = message.path as string[];
        const member = className ? [className, ...path.slice(0, -1)].join('.') : '';
        const reference = member ? selectApiReference(readDoc('api-reference') ?? '', member) : null;
        const depth = path.length > 1 ? 4 : 2;
        const signatures = reference?.split('\n').filter(line => new RegExp(`^ {${depth}}[a-zA-Z]\\w*\\(`).test(line)) ?? [];
        const query = path.at(-1)?.toLowerCase() ?? '';
        const playwright = className === 'Tab' && path.length === 1 ? PLAYWRIGHT_ON_TAB[path[0]] : undefined;
        const preferred = playwright?.method ?? (query === 'open' ? 'goto' : query === 'current' ? 'selected' : query);
        signatures.sort((a, b) => Number(b.trimStart().startsWith(preferred)) - Number(a.trimStart().startsWith(preferred)));
        const methods = signatures.slice(0, 6).map(line => line.trim().slice(0, 280));
        throw Object.assign(new Error(`Unknown API method ${path.join('.')}`), {
          code: 'unknown_method',
          hint: playwright ? `Tab is not a Playwright Page. ${playwright.use}` : methods.length ? `Use a method signature from methods for ${member}.${query === 'current' ? ' selected() only searches session-owned tabs; claim the user’s foreground tab with browser.user.claimTab({active:true}).' : ''}` : 'Read docs_get api-reference for the relevant API object.',
          data: { dispatched: false, ...(methods.length ? { methods } : {}) },
        });
      }
      const args = this.decodeCall(message.args);
      const value = await Reflect.apply(target, receiver, args);
      if (worker === this.worker) worker.post({ kind: 'reply', id: message.id, value: this.encode(value) });
    } catch (error) {
      const e = error as (Error & { code?: string; hint?: string; data?: unknown }) | null | undefined;
      if (worker === this.worker) worker.post({ kind: 'reply', id: message.id, error: { name: e?.name ?? 'Error', message: e?.message ?? String(error), code: e?.code, hint: e?.hint, data: e?.data && typeof e.data === 'object' ? compactErrorData(e.data as Record<string, unknown>) : undefined } });
    } finally {
      this.pendingCalls--;
      if (!this.pendingCalls) { for (const resolve of this.drainWaiters) resolve(); this.drainWaiters.clear(); }
    }
  }

  private execute(code: string, timeoutMs: number, signal?: AbortSignal): Promise<JsRunResult> {
    return new Promise(resolve => {
      const worker = this.startWorker();
      worker.ref?.();
      const id = ++this.runs;
      const timer = setTimeout(() => this.stop(this.pendingCalls ? 'command_outcome_unknown' : 'js_timeout', `JavaScript exceeded ${timeoutMs} ms and was stopped.`), timeoutMs);
      const cancel = () => this.stop(this.pendingCalls ? 'command_outcome_unknown' : 'js_cancelled', 'JavaScript execution was cancelled.');
      this.active = { id, phase: 'running', output: { value: undefined, writes: [], images: [] }, finish: result => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.active = undefined;
        if (!this.invocations.size) worker.unref?.();
        resolve(result);
      } };
      signal?.addEventListener('abort', cancel, { once: true });
      worker.post({ kind: 'run', run: id, code });
    });
  }
}

function extractImages(value: any, images: JsRunResult['images']): unknown {
  if (isImageValue(value)) { images.push(normalizeImage(value)); return { image: value.mimeType }; }
  if (value instanceof Tab || value instanceof Browser) return value.toJSON();
  if (!value || typeof value !== 'object' || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  return Array.isArray(value) ? value.map(v => extractImages(v, images)) : Object.fromEntries(Object.entries(value).map(([key, v]) => [key, extractImages(v, images)]));
}

function isImageValue(v: unknown): v is { __image: true; mimeType: string; base64: string } {
  return Boolean(v && typeof v === 'object' && (v as { __image?: boolean }).__image === true && typeof (v as { base64?: unknown }).base64 === 'string');
}

function normalizeImage(img: JsImage): { mimeType: string; base64: string } {
  const mimeType = img.mimeType ?? 'image/png';
  if (img.base64) return { mimeType, base64: img.base64 };
  if (img.bytes) return { mimeType, base64: Buffer.from(img.bytes instanceof ArrayBuffer ? new Uint8Array(img.bytes) : img.bytes).toString('base64') };
  throw new Error('emitImage expects { base64 } or { bytes }');
}

export function safeStringify(v: unknown, limit = 200_000): string {
  const seen = new WeakSet<object>();
  let s: string;
  try {
    s = JSON.stringify(v, (_k, val) => {
      if (typeof val === 'bigint') return val.toString();
      if (typeof val === 'function') return `[function ${val.name || 'anonymous'}]`;
      if (val && typeof val === 'object') { if (seen.has(val)) return '[circular]'; seen.add(val); }
      return val;
    }) ?? String(v);
  } catch { s = String(v); }
  if (s.length <= limit) return s;
  // A cut JSON string is not JSON. Return a valid envelope; preview is the start of the original text.
  const previewBudget = Math.max(0, limit - 80);
  const body = { truncated: true, chars: s.length, limit, preview: s.slice(0, previewBudget) };
  let out = JSON.stringify(body);
  if (out.length > limit && previewBudget > 0) {
    body.preview = s.slice(0, Math.max(0, previewBudget - (out.length - limit)));
    out = JSON.stringify(body);
  }
  return out;
}

/** Playwright Page/Locator names models reach for on a Tab, mapped to the Tab call that does the job. */
const act = (action: string, value = '') => ({ method: 'act', use: `Use await tab.act({target:'e1_3', action:'${action}'${value}}) with a ref from tab.observe(), or target {role, name} / {selector}.` });
const PLAYWRIGHT_ON_TAB: Record<string, { method: string; use: string }> = {
  click: act('click'), dblclick: act('dblclick'), hover: act('hover'), focus: act('focus'),
  fill: act('fill', ", value:'text'"), type: act('type', ", value:'text'"), pressSequentially: act('type', ", value:'text'"), press: act('press', ", value:'Enter'"),
  check: act('check'), uncheck: act('uncheck'), setChecked: act('check'), selectOption: act('select', ", value:'Option label'"),
  setInputFiles: act('upload', ", files:['/path/file']"), dragTo: act('drag', ", to:'e1_7'"), dragAndDrop: act('drag', ", to:'e1_7'"), tap: act('click'),
  goBack: { method: 'back', use: 'Use await tab.back().' }, goForward: { method: 'forward', use: 'Use await tab.forward().' },
  ...Object.fromEntries(['locator', 'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByTestId', 'getByTitle', 'getByAltText', '$', '$$', 'querySelector', 'querySelectorAll'].map(name => [name,
    { method: 'observe', use: 'There are no locator objects: await tab.observe() returns refs (e1_3) for tab.act; await tab.find({selector}) or tab.find({role, name}) lists matches. Act directly with target {role, name} or {selector}.' }])),
  ...Object.fromEntries(['textContent', 'innerText', 'innerHTML', 'content', 'allTextContents', 'allInnerTexts', 'inputValue', 'getAttribute'].map(name => [name,
    { method: 'read', use: 'Use await tab.read({target}) for one element (text, attributes, live value), await tab.read() for page text, or await tab.observe() for the structure.' }])),
  ...Object.fromEntries(['$eval', '$$eval', 'evaluateHandle'].map(name => [name, { method: 'evaluate', use: 'Use await tab.evaluate((arg) => …, arg); it runs in the page and returns JSON.' }])),
  ...Object.fromEntries(['waitForSelector', 'waitForURL', 'waitForLoadState', 'waitForFunction', 'waitForNavigation', 'waitForTimeout', 'waitFor', 'isVisible', 'isEnabled', 'isChecked'].map(name => [name,
    { method: 'expect', use: 'Actions already wait for the page to settle. To wait for or check a state use await tab.expect({text|url|title|target, visible|enabled|checked|value…}); it retries until timeoutMs.' }])),
  ...Object.fromEntries(['mainFrame', 'frame', 'frameLocator'].map(name => [name, { method: 'frames', use: 'Use await tab.frames() to list frames, then pass frame to observe/act/read.' }])),
};
