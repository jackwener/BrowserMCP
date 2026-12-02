/**
 * The guest half of the js bridge: the evaluator's side of every API call, write, image and run result.
 * It runs where agent code runs — a worker thread for local sessions (js-worker.mjs), or a sandboxed renderer for
 * remote ones (electron/isolate.ts) — and talks to the host only through `post` and `receive`. No platform imports.
 *
 * Two kinds of run share one guest:
 * - a REPL cell: calls are attributed to the cell that is active when they are made;
 * - an adapter invocation (`invoke`): its context objects are bound to the invocation, and so is everything they
 *   return, so invocations can overlap each other and a cell.
 */

/** Plain-JS type checks; the worker passes node:util types, which also recognise objects from another realm. */
export const realmTypes = {
  isDate: v => v instanceof Date,
  isMap: v => v instanceof Map,
  isSet: v => v instanceof Set,
  isNativeError: v => v instanceof Error,
  isAnyArrayBuffer: v => v instanceof ArrayBuffer || (typeof SharedArrayBuffer === 'function' && v instanceof SharedArrayBuffer),
};

const NODE_GLOBAL = /^(require|process|Buffer|__dirname|__filename|module|exports) is not defined/;
export const errorData = (e, opts = {}) => ({ name: e?.name ?? 'Error', message: e?.message ?? String(e), stack: e?.stack, code: e?.code, hint: e?.hint ?? (e?.name === 'SyntaxError' && /Illegal return statement/.test(e.message)
  ? 'This cell runs at REPL top level. Replace `return value;` with `value;` or use `nodeRepl.write(value)`. `return` is valid inside functions.'
  : e?.name === 'ReferenceError' && /^(page|context|locator) is not defined/.test(e.message)
    ? 'There is no Playwright page/context here. Open or get a Tab: let tab = await browser.tabs.new(url) (or browser.tabs.selected(), browser.user.claimTab({active:true})), then tab.observe() / tab.act({target, action}) / tab.expect({...}) / tab.read().'
  : e?.name === 'TypeError' && /\b(locator|getBy\w+|\$\$?|frameLocator|first|last|nth)\(\.\.\.\)\.\w+ is not a function/.test(e.message)
    ? 'Tab methods return promises, not Playwright locators. Act in one call: await tab.act({target:{role:"button", name:"Save"}, action:"click"}) (target can also be {ref} from tab.observe(), {selector} or {text}).'
  : e?.name === 'ReferenceError' && opts.web && NODE_GLOBAL.test(e.message)
    ? 'A remote session runs JavaScript in a browser sandbox, without Node (require, process, Buffer, files). Use web APIs (TextEncoder, atob/btoa, crypto, URL) and the browser, tab and sites objects; run page code with tab.evaluate.'
  : undefined), data: e?.data });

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
export function createGuest({ post, types = realmTypes, scope, web = false }) {
  const describe = error => errorData(error, { web });
  const pending = new Map();
  const handles = new WeakMap();
  const invocations = new Map();
  let sequence = 0;
  let active;
  const cellScope = scope ?? { get: () => active, run: (_run, fn) => fn() };

  function currentRun(bound) {
    if (bound !== undefined) {
      const run = invocations.get(bound);
      if (!run) throw new Error('This adapter call has finished. Await API operations before it returns.');
      return run;
    }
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

  function encode(value, seen = new WeakSet()) {
    if (value && handles.has(value)) return ['remote', handles.get(value)];
    if (typeof value === 'function') return ['function', value.toString()];
    if (!value || typeof value !== 'object') return ['value', value];
    if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return ['value', value];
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

  function decode(node, bound) {
    const [kind, value] = node;
    if (kind === 'value') return value;
    if (kind === 'remote') return remote(value, [], bound);
    if (kind === 'array') return value.map(v => decode(v, bound));
    if (kind === 'object') return Object.fromEntries(value.map(([k, v]) => [k, decode(v, bound)]));
    throw new Error('Invalid RPC result envelope');
  }
  function remote(descriptor, path, bound) {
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
        return remote(descriptor, [...path, key], bound);
      },
      apply(_target, _this, args) {
        const run = currentRun(bound);
        const id = ++sequence;
        return track(run, new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject, bound });
          try { post({ kind: 'call', run: run.id, id, target: descriptor.$remote, path, args: encodeCall(args) }); }
          catch (error) { pending.delete(id); reject(error); }
        }));
      },
    });
    handles.set(proxy, { $remote: descriptor.$remote, path });
    return proxy;
  }

  // Output belongs to the running cell; output outside any cell (an adapter's console.log) is dropped.
  const emit = (kind, value) => {
    const run = cellScope.get();
    if (!run || run !== active) return;
    post({ kind, run: run.id, value: encode(value) });
  };
  const consoleObject = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(level => [level, (...values) => emit('log', { level, values })]));
  const nodeRepl = { write: value => emit('write', value), emitImage: async value => emit('image', value) };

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

  return {
    /** Bindings every cell sees: console, nodeRepl and the host's globals (browser, sites, …). */
    globals(encoded) { return { console: consoleObject, nodeRepl, ...decode(encoded) }; },
    /** Start a cell that is evaluated elsewhere (the renderer's evaluator is the host's CDP session). */
    begin(id) { begin(id); },
    /** End a cell started with begin: settle its value, drain its calls, then report. */
    async end(id, evaluated) {
      const run = active?.id === id ? active : undefined;
      if (!run) return;
      try { await finish(run, await settle(evaluated)); }
      finally { if (active === run) active = undefined; }
    },
    /** Evaluate a cell here (the worker's in-process evaluator). */
    runCell(id, evaluate) {
      const run = begin(id);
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
        else request.resolve(decode(message.value, request.bound));
        return;
      }
      if (message.kind === 'invoke') {
        // An adapter call: import its module and run it with a context bound to this invocation.
        const run = { id: message.run, tasks: new Set() };
        invocations.set(run.id, run);
        void (async () => {
          let outcome;
          try {
            const module = await import(message.module);
            const descriptor = module.default;
            if (!descriptor || typeof descriptor.run !== 'function') throw Object.assign(new Error(`${message.module} must \`export default defineAdapter({...})\``), { code: 'adapter_load' });
            outcome = { ok: true, value: await descriptor.run(decode(message.context, run.id)) };
          } catch (error) { outcome = { ok: false, error }; }
          await finish(run, outcome);
        })().finally(() => invocations.delete(run.id));
      }
    },
  };
}
