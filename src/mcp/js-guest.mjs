/**
 * The guest half of the js bridge: the evaluator's side of every API call, write, image and run result.
 * It runs where agent code runs — a worker thread for local sessions (js-worker.mjs), or a sandboxed renderer for
 * remote ones (electron/isolate.ts) — and talks to the host only through `post` and `receive`. No platform imports.
 * Calls are attributed to the REPL cell that is active when they are made.
 */

/** Plain-JS type checks; the worker passes node:util types, which also recognise objects from another realm. */
export const realmTypes = {
  isDate: v => v instanceof Date,
  isMap: v => v instanceof Map,
  isSet: v => v instanceof Set,
  isNativeError: v => v instanceof Error,
  isAnyArrayBuffer: v => v instanceof ArrayBuffer || (typeof SharedArrayBuffer === 'function' && v instanceof SharedArrayBuffer),
};

import { createPlaywright } from './js-playwright.mjs';

const NODE_GLOBAL = /^(require|process|Buffer|__dirname|__filename|module|exports) is not defined/;
export const errorData = (e, opts = {}) => ({ name: e?.name ?? 'Error', message: e?.message ?? String(e), stack: e?.stack, code: e?.code, hint: e?.hint ?? (e?.name === 'ReferenceError' && /^(browser|tab|helper|agent) is not defined/.test(e.message)
    ? '`page` is the current tab, a Playwright Page; `context` is its BrowserContext. Borrow a tab the user has open with await user.claim({active:true}); list them with await user.tabs().'
  : e?.name === 'TypeError' && /\.then is not a function|is not iterable/.test(e.message) && /locator|getBy/.test(e.stack ?? '')
    ? 'Locators are built synchronously (page.getByRole(...)), and their actions and reads return promises: await locator.click(), await locator.innerText().'
  : e?.name === 'ReferenceError' && opts.web && NODE_GLOBAL.test(e.message)
    ? 'A remote session runs JavaScript in a browser sandbox, without Node (require, process, Buffer, files). Use web APIs (TextEncoder, atob/btoa, crypto, URL) and page, context; run page code with page.evaluate.'
  : undefined), data: e?.data });

/**
 * Models often write a cell as a function body, ending in `return value;`. V8 rejects a top-level return while parsing,
 * before anything runs, so the cell can safely run again as the body of an async function: its result is what it
 * returns, and its declarations stay local to that run.
 */
export const isTopLevelReturn = (className, description) => className === 'SyntaxError' && /Illegal return statement/.test(description ?? '');
// Awaited at REPL top level, so a rejection is the cell's error like any other, not an unhandled rejection that ends the worker.
export const asFunctionBody = (code) => `await (async () => {\n${code}\n})()`;
/** Lines the function-body wrapper adds before the cell's first line. */
export const FUNCTION_BODY_OFFSET = 1;

/** Point a syntax error at the cell's own line, with two lines of context on each side. */
export function locateSyntaxError(error, code, line, column) {
  const lines = code.split(/\r?\n/);
  if (line < 0 || line >= lines.length) return;
  const first = Math.max(0, line - 2), last = Math.min(lines.length - 1, line + 2);
  const width = String(last + 1).length;
  const excerpt = [];
  for (let i = first; i <= last; i++) {
    excerpt.push(`${String(i + 1).padStart(width)} | ${lines[i]}`);
    if (i === line) excerpt.push(`${' '.repeat(width)} | ${' '.repeat(Math.max(0, column))}^`);
  }
  try { error.message = `${error.message} (line ${line + 1}, column ${column + 1})\n${excerpt.join('\n')}`; } catch { /* frozen error */ }
}

/**
 * JSON text for a bridge without structured clone (the renderer's CDP binding). Keeps what structured clone keeps
 * for the values the encoders pass through: undefined, bigint, non-finite numbers and binary data.
 */
const TAG = '\u0000bm';
export function pack(message) {
  return JSON.stringify(message, function (key, value) {
    const raw = this[key];
    if (raw === undefined) return { [TAG]: 'u' };
    if (typeof raw === 'bigint') return { [TAG]: 'n', v: raw.toString() };
    if (typeof raw === 'number' && (!Number.isFinite(raw) || Object.is(raw, -0))) return { [TAG]: 'f', v: Object.is(raw, -0) ? '-0' : String(raw) };
    if (ArrayBuffer.isView(raw) || raw instanceof ArrayBuffer) {
      const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return { [TAG]: 'b', t: raw instanceof ArrayBuffer ? 'ArrayBuffer' : raw.constructor?.name ?? 'Uint8Array', v: btoa(binary) };
    }
    return value;
  });
}
const VIEWS = { Uint8Array, Int8Array, Uint8ClampedArray, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array };
export function unpack(text) {
  return JSON.parse(text, (_key, value) => {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, TAG)) return value;
    const kind = value[TAG];
    if (kind === 'u') return undefined;
    if (kind === 'n') return BigInt(value.v);
    if (kind === 'f') return value.v === '-0' ? -0 : Number(value.v);
    if (kind === 'b') {
      const binary = atob(value.v);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      if (value.t === 'ArrayBuffer') return bytes.buffer;
      if (value.t === 'DataView') return new DataView(bytes.buffer);
      const View = VIEWS[value.t] ?? Uint8Array;
      return new View(bytes.buffer, 0, bytes.byteLength / View.BYTES_PER_ELEMENT);
    }
    return value;
  });
}

/**
 * @param {{ post(message: object): void, types?: typeof realmTypes, scope?: { get(): object | undefined, run(run: object, fn: () => Promise<void>): Promise<void> }, web?: boolean }} platform
 *   `scope` tracks which cell an async continuation belongs to (AsyncLocalStorage in the worker); without it the active
 *   cell is the scope. `web`: the evaluator has no Node, which error hints mention.
 */
export function createGuest({ post, types = realmTypes, scope, web = false, setGlobal }) {
  const describe = error => errorData(error, { web });
  const pending = new Map();
  const handles = new WeakMap();
  let sequence = 0;
  let active;
  const cellScope = scope ?? { get: () => active, run: (_run, fn) => fn() };

  function currentRun() {
    const run = cellScope.get();
    if (!run || run !== active) throw new Error('This js call has finished. Run and await API operations inside an active js call.');
    return run;
  }

  // Track dispatched RPCs without turning a handled rejection into a cell failure.
  function track(run, operation) {
    const observation = { observed: false };
    run.tasks.add(operation.then(
      () => ({ ok: true, observation }),
      error => ({ ok: false, error, observation }),
    ));
    return {
      then(resolve, reject) { observation.observed = true; return operation.then(resolve, reject); },
      catch(reject) { observation.observed = true; return operation.catch(reject); },
      finally(callback) { observation.observed = true; return operation.finally(callback); },
    };
  }

  async function drain(run, outcome) {
    while (run.tasks.size) {
      const tasks = [...run.tasks];
      run.tasks.clear();
      const results = await Promise.all(tasks);
      const failed = results.find(result => !result.ok && !result.observation.observed);
      if (outcome.ok && failed) outcome = { ok: false, error: failed.error };
    }
    return outcome;
  }

  const playwrightObject = value => {
    const proto = Object.getPrototypeOf(value);
    return Boolean(pw && proto && proto !== Object.prototype && proto !== Array.prototype && typeof proto.constructor === 'function' && pw.isApiObject(value));
  };
  function encode(value, seen = new WeakSet()) {
    if (value && handles.has(value)) return ['remote', handles.get(value)];
    if (typeof value === 'function') return ['function', value.toString()];
    if (!value || typeof value !== 'object') return ['value', value];
    if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return ['value', value];
    // API objects (Page, Locator, Response …) print as Playwright does (`getByRole('button')`), not their internals.
    if (playwrightObject(value)) return typeof value.toJSON === 'function' ? encode(value.toJSON(), seen) : ['value', String(value)];
    if (seen.has(value)) return ['value', '[circular]'];
    seen.add(value);
    let result;
    if (types.isDate(value)) result = ['value', value.toISOString()];
    else if (types.isMap(value)) result = encode([...value], seen);
    else if (types.isSet(value)) result = encode([...value], seen);
    else if (types.isNativeError(value)) result = encode(describe(value), seen);
    else result = Array.isArray(value) ? ['array', value.map(v => encode(v, seen))] : ['object', Object.entries(value).map(([k, v]) => [k, encode(v, seen)])];
    seen.delete(value);
    return result;
  }
  // Calls are not presentation: preserve supported values exactly and reject lossy conversions.
  function encodeCall(value, path = 'arguments', seen = new WeakSet()) {
    const fail = reason => { throw Object.assign(new TypeError(`${path}: ${reason}`), { code: 'invalid_args', data: { path, dispatched: false } }); };
    if (value && handles.has(value)) return ['remote', handles.get(value)];
    if (typeof value === 'function') return ['function', value.toString()];
    if (value === undefined || value === null || ['string', 'boolean'].includes(typeof value)) return ['value', value];
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Object.is(value, -0)) fail('use finite JSON numbers; special numbers must be converted explicitly');
      return ['value', value];
    }
    if (typeof value !== 'object') fail('unsupported argument type');
    if (seen.has(value)) fail('cyclic arguments are not supported');
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== null && (Object.getPrototypeOf(proto) !== null || proto.constructor?.name !== 'Object')) fail('use plain objects or arrays; convert special objects explicitly');
    seen.add(value);
    const entries = [];
    const keys = Reflect.ownKeys(value);
    for (const key of keys) {
      if (Array.isArray(value) && key === 'length') continue;
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== 'string' || !d.enumerable || !('value' in d)) fail('symbol keys, accessors and hidden properties are not supported');
      if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) fail('array properties are not supported');
      entries.push([key, encodeCall(d.value, `${path}.${key}`, seen)]);
    }
    if (Array.isArray(value) && keys.length !== value.length + 1) fail('sparse arrays are not supported');
    seen.delete(value);
    return Array.isArray(value) ? ['array', entries.map(([, v]) => v)] : ['object', entries];
  }

  function decode(node) {
    const [kind, value] = node;
    if (kind === 'value') return value;
    if (kind === 'remote') return remote(value, []);
    if (kind === 'array') return value.map(v => decode(v));
    if (kind === 'object') return Object.fromEntries(value.map(([k, v]) => [k, decode(v)]));
    throw new Error('Invalid RPC result envelope');
  }
  function remote(descriptor, path) {
    const proxy = new Proxy(path.length || descriptor.callable ? function () {} : {}, {
      get(_target, key) {
        if (key === 'then') return undefined;
        const label = path.length || descriptor.callable
          ? `[RemoteMethod ${descriptor.summary?.type ?? 'API'}${path.length ? '.' + path.join('.') : ''}; call with await]`
          : `[${descriptor.summary?.type ?? 'API'}${descriptor.props?.id ? ' ' + descriptor.props.id : ''}]`;
        if (key === Symbol.toPrimitive || key === 'toString' || key === 'valueOf' || key === Symbol.for('nodejs.util.inspect.custom')) return () => label;
        if (key === Symbol.toStringTag) return 'RemoteAPI';
        if (key === 'toJSON') return () => descriptor.summary ?? { type: 'API' };
        if (typeof key !== 'string') return undefined;
        if (!path.length && Object.hasOwn(descriptor.props ?? {}, key)) return descriptor.props[key];
        return remote(descriptor, [...path, key]);
      },
      apply(_target, _this, args) {
        const run = currentRun();
        const id = ++sequence;
        return track(run, new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          try { post({ kind: 'call', run: run.id, id, target: descriptor.$remote, path, args: encodeCall(args) }); }
          catch (error) { pending.delete(id); reject(error); }
        }));
      },
    });
    handles.set(proxy, { $remote: descriptor.$remote, path });
    return proxy;
  }

  // Output belongs to the running cell; output outside any cell is dropped.
  const emit = (kind, value) => {
    const run = cellScope.get();
    if (!run || run !== active) return;
    post({ kind, run: run.id, value: encode(value) });
  };
  const consoleObject = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(level => [level, (...values) => emit('log', { level, values })]));

  async function finish(run, outcome) {
    post({ kind: 'draining', run: run.id });
    const final = await drain(run, outcome);
    try {
      post({ kind: 'done', run: run.id, ...(final.ok ? { ok: true, value: encode(final.value) } : { ok: false, error: describe(final.error) }) });
    } catch (error) {
      post({ kind: 'done', run: run.id, ok: false, error: describe(error) });
    }
  }
  const begin = id => { active = { id, tasks: new Set() }; return active; };
  const settle = async evaluated => {
    if (!evaluated.ok) return evaluated;
    try { return { ok: true, value: await evaluated.value }; }
    catch (error) { return { ok: false, error }; }
  };

  const toBytes = base64 => {
    if (typeof Buffer === 'function') return Buffer.from(base64, 'base64');
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  };
  /** The Playwright-shaped API over one host function (`op`, payload) → result. */
  const playwright = (host) => createPlaywright({ host, emitImage: image => emit('image', image), toBytes });
  let pw;
  /** Per cell: `page` is the session's current page when the cell starts. */
  const enter = prelude => { if (pw && setGlobal) setGlobal('page', pw.enter(prelude)); };

  /**
   * The cell globals. `__host` is the session's browser host: page, context, expect, user and session are built on
   * it here; chrome and pending are the host's own objects.
   */
  function bindings(decoded) {
    const { __host, webmcp: _webmcp, ...rest } = decoded;
    if (!__host) return { console: consoleObject, ...rest };
    pw = playwright((op, payload) => __host(op, payload));
    const idOf = page => { if (!page || typeof page._id !== 'string') throw Object.assign(new Error('Pass a Page.'), { code: 'invalid_args' }); return page._id; };
    return {
      console: consoleObject, ...rest,
      page: pw.enter(undefined), context: pw.context, expect: pw.expect, user: pw.user, session: pw.session,
      webmcp: { list: (page, options) => __host('webmcpList', { page: idOf(page), options }), call: (page, name, input, options) => __host('webmcpCall', { page: idOf(page), name, input, options }) },
    };
  }
  return {
    /** Bindings every cell sees: console and the host's globals, with the Playwright API built over `__host`. */
    globals(encoded) { return bindings(decode(encoded)); },
    /** Start a cell that is evaluated elsewhere (the renderer's evaluator is the host's CDP session). */
    begin(id, prelude) { begin(id); enter(prelude); },
    /** End a cell started with begin: settle its value, drain its calls, then report. */
    async end(id, evaluated) {
      const run = active?.id === id ? active : undefined;
      if (!run) return;
      try { await finish(run, await settle(evaluated)); }
      finally { if (active === run) active = undefined; }
    },
    /** Evaluate a cell here (the worker's in-process evaluator). */
    runCell(id, evaluate, prelude) {
      const run = begin(id);
      enter(prelude);
      return cellScope.run(run, async () => {
        try { await finish(run, await settle(await evaluate())); }
        finally { if (active === run) active = undefined; }
      });
    },
    receive(message) {
      if (message.kind === 'reply') {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        if (message.error) request.reject(Object.assign(new Error(message.error.message), message.error));
        else request.resolve(decode(message.value));
      }
    },
  };
}
