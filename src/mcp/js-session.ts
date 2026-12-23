import { ActionError, compactErrorData } from '../api/errors.js';
import { PageFunction } from '../shared/api-contract.js';
/** Persistent REPL with a per-session guest (a worker, or a sandboxed renderer) and a bridge to the existing object model. */
import { Worker } from 'node:worker_threads';
import { Tab } from '../api/tab.js';
import { Browser } from '../api/browser.js';

export interface JsRunResult { value: unknown; writes: string[]; images: Array<{ mimeType: string; base64: string }>; error?: { name: string; message: string; stack?: string; code?: string; hint?: string; data?: Record<string, unknown> } }
export interface JsImage { mimeType?: string; base64?: string; bytes?: Uint8Array | ArrayBuffer }
type ActiveRun = { id: number; phase: 'running' | 'draining'; startedAt: number; output: JsRunResult; finish: (result: JsRunResult) => void };

/**
 * Where agent code runs. The guest (js-guest.mjs) speaks the same messages everywhere:
 * host → guest `run` (a cell), `reply`; guest → host `call`, `write`, `log`, `image`,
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
/** `globals`: the encoded bindings every cell sees. */
export type JsGuestFactory = (init: { globals: unknown }) => JsGuest;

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

/** How long a call waits for work dispatched by an earlier, stopped cell to complete. */
const DRAIN_WAIT_MS = 15_000;

export class JsSession {
  private worker?: JsGuest;
  private active?: ActiveRun;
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

  /** `prelude`: what each cell starts from (the current page for `page`), computed by the host before the cell runs. */
  constructor(private readonly globals: Record<string, unknown>, private readonly onReset?: () => Promise<void>, private readonly guest: JsGuestFactory = workerGuest, private readonly prelude?: () => Promise<unknown>) {}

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

  /** `onStart` and `onEnd` run inside the cell's turn: what a call reports about the session is read there, before the next call changes it. */
  run(code: string, opts: { timeoutMs?: number; signal?: AbortSignal; onStart?: () => void; onEnd?: () => Promise<void> } = {}): Promise<JsRunResult> {
    const generation = this.generation;
    const next = this.tail.then(() => {
      if (opts.signal?.aborted) return this.failure('js_cancelled', 'This call was cancelled before execution.');
      if (this.disposed || generation !== this.generation) return this.failure('js_reset', 'The session changed before this queued call could start.', 'Inspect the session and resubmit only the code you still need.');
      // Work an earlier cell dispatched (it was stopped or timed out) may still be completing: wait for it, briefly.
      return this.settled(DRAIN_WAIT_MS).then(done => {
        if (!done) return this.failure('js_busy', 'An earlier browser operation is still completing.', 'browser_docs {topic:"status"} shows javascript.pendingCalls; run again when it is 0.');
        if (opts.signal?.aborted) return this.failure('js_cancelled', 'This call was cancelled before execution.');
        opts.onStart?.();
        return this.withPrelude().then(prelude => this.execute(code, opts.timeoutMs ?? 300_000, opts.signal, prelude));
      });
    }).then(async result => { await opts.onEnd?.(); return result; });
    this.tail = next.catch(() => {});
    return next;
  }

  /**
   * Run `fn` in this session's turn: after the cells queued before it and their dispatched work. Tool calls about the
   * session's pages take turns with code instead of failing while it runs (clients call tools in parallel).
   * A turn waits at most `waitMs`: clients give each call a fixed time (the MCP SDK default is 60 s, some clients 5 s), so a call stuck behind a
   * long cell would fail at the client. Then a read-only call (`readOnly`) runs anyway, told how long code has been
   * running; any other fails with `js_busy`.
   */
  async turn<T>(fn: (running?: { seconds: number }) => Promise<T>, opts: { waitMs: number; readOnly?: boolean }): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ready = this.tail.then(() => this.settled(DRAIN_WAIT_MS));
    const late = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), opts.waitMs); });
    let ran = false;
    const next = Promise.race([ready, late]).then(r => {
      clearTimeout(timer);
      if (r === 'late' && opts.readOnly) return fn({ seconds: this.runningSeconds() });
      if (r === 'late') throw new ActionError('js_busy', `JavaScript from an earlier browser_run_code call is still running (${this.runningSeconds()} s).`,
        'Call again after that call returns, or stop it with browser_run_code {reset:true} (this clears its variables).');
      ran = true;
      return fn();
    });
    // What follows waits for this call when it ran in turn (reads too: a later call must not change the page under them),
    // else for the code it did not wait out.
    const done = next.then(() => {}, () => {});
    this.tail = Promise.race([ready, late]).then((): Promise<unknown> => ran ? done : ready).catch(() => {});
    return next;
  }

  private runningSeconds(): number { return this.active ? Math.round((Date.now() - this.active.startedAt) / 1000) : 0; }

  /** Resolves true once no dispatched call or cleanup is outstanding, false after `ms`. */
  private async settled(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (this.pendingCalls || this.cleanup) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wake = new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(left, 250)); if (this.pendingCalls) this.drainWaiters.add(resolve); });
      await Promise.race([wake, this.cleanup?.catch(() => {})].filter(Boolean));
      clearTimeout(timer);
    }
    return true;
  }

  private async withPrelude(): Promise<unknown> {
    try { return await this.prelude?.(); } catch { return undefined; }
  }

  private failure(code: string, message: string, hint?: string): JsRunResult {
    return { value: undefined, writes: [], images: [], error: { name: 'Error', code, message, hint } };
  }

  private stop(code: string, message: string): void {
    const worker = this.worker;
    this.worker = undefined;
    this.generation++;
    if (worker) void worker.terminate().catch(() => {});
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
    const globals = ['object', Object.entries(this.globals).map(([name, value]) => [name, this.encode(value)])];
    const worker = this.guest({ globals });
    this.worker = worker;
    worker.onOutput?.(text => { if (worker === this.worker && this.active) this.appendWrite(this.active.output, text); });
    worker.onMessage((message) => {
      if (worker !== this.worker) return;
      if (message.kind === 'fatal') { this.stop('js_worker_failed', message.error.message); return; }
      if (message.kind === 'call') { void this.call(worker, message); return; }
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

  private async call(worker: JsGuest, message: any): Promise<void> {
    if (this.active?.id !== message.run) {
      worker.post({ kind: 'reply', id: message.id, error: { code: 'js_inactive', message: 'This js call has finished. Await all API operations before returning.' } });
      return;
    }
    this.pendingCalls++;
    try {
      let target = this.references.get(message.target);
      let receiver: any;
      for (const key of message.path) { receiver = target; target = target?.[key]; }
      if (typeof target !== 'function') {
        const path = message.path as string[];
        throw Object.assign(new Error(`${path.join('.') || 'value'} is not a function`), { code: 'unknown_method', hint: 'Read browser_docs for the available objects and methods.', data: { dispatched: false } });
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

  private execute(code: string, timeoutMs: number, signal?: AbortSignal, prelude?: unknown): Promise<JsRunResult> {
    return new Promise(resolve => {
      const worker = this.startWorker();
      worker.ref?.();
      const id = ++this.runs;
      const timer = setTimeout(() => this.stop(this.pendingCalls ? 'command_outcome_unknown' : 'js_timeout', `JavaScript exceeded ${timeoutMs} ms and was stopped.`), timeoutMs);
      const cancel = () => this.stop(this.pendingCalls ? 'command_outcome_unknown' : 'js_cancelled', 'JavaScript execution was cancelled.');
      this.active = { id, phase: 'running', startedAt: Date.now(), output: { value: undefined, writes: [], images: [] }, finish: result => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.active = undefined;
        worker.unref?.();
        resolve(result);
      } };
      signal?.addEventListener('abort', cancel, { once: true });
      worker.post({ kind: 'run', run: id, code, prelude });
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
