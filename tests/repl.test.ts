import { afterEach, describe, expect, it } from 'vitest';
import { JsSession } from '../src/mcp/js-session.js';
import { pack, unpack } from '../src/mcp/js-guest.mjs';

const sessions: JsSession[] = [];
const repl = (globals = {}) => { const s = new JsSession(globals); sessions.push(s); return s; };
afterEach(async () => { await Promise.all(sessions.splice(0).map(s => s.dispose())); });

describe('persistent Node REPL', () => {
  it('inspects remote methods locally without issuing calls or losing callable behavior', async () => {
    let calls = 0;
    const s = repl({ api: { url: async () => { calls++; return 'https://example.com/'; } } });
    const result = await s.run('({string: String(api.url), template: `${api.url}`, explicit: api.url.toString(), primitive: api.url.valueOf(), tag: Object.prototype.toString.call(api.url)})');
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ string: expect.stringContaining('RemoteMethod'), template: expect.stringContaining('RemoteMethod'), explicit: expect.stringContaining('RemoteMethod'), primitive: expect.stringContaining('RemoteMethod'), tag: '[object RemoteAPI]' });
    expect(calls).toBe(0);
    expect((await s.run('await api.url()')).value).toBe('https://example.com/');
    expect(calls).toBe(1);
  });

  it('runs a cell with a top-level return as a function body', async () => {
    const s = repl();
    expect((await s.run('const rows = await Promise.resolve([1, 2]);\nif (!rows.length) return "none";\nreturn rows.length;')).value).toBe(2);
    // its declarations stayed local; a REPL cell's still persist
    expect((await s.run('typeof rows')).value).toBe('undefined');
    // a failure inside it is the cell's error; the session and its bindings survive
    await s.run('var kept = 1');
    const failed = await s.run('return await Promise.reject(new Error("no such element"));');
    expect(failed.error).toMatchObject({ message: 'no such element', code: undefined });
    expect((await s.run('kept')).value).toBe(1);
    // a later syntax error still points at the cell's own line
    const bad = await s.run('return 1;\nlet = ;');
    expect(bad.error?.message).toMatch(/line 2,/);
  });

  it('keeps bindings across calls and remains usable after an exception', async () => {
    const s = repl();
    expect((await s.run('let n = await Promise.resolve(3); function add(x) { return n + x }; add(2)')).value).toBe(5);
    expect((await s.run('throw new Error("stop")')).error?.message).toBe('stop');
    expect((await s.run('n += 2; add(1)')).value).toBe(6);
  });

  it('serializes calls and interrupts an infinite loop without blocking the host', async () => {
    const s = repl();
    const first = s.run('let value = await new Promise(r => setTimeout(() => r(1), 30)); value');
    const second = s.run('value += 1; value');
    expect((await first).value).toBe(1);
    expect((await second).value).toBe(2);
    expect((await s.run('while (true) {}', { timeoutMs: 80 })).error).toMatchObject({ code: 'js_timeout', data: { bindingsCleared: true } });
    expect((await s.run('typeof value')).value).toBe('undefined');
    const controller = new AbortController();
    const cancelled = s.run('while (true) {}', { signal: controller.signal });
    setTimeout(() => controller.abort(), 80);
    expect((await cancelled).error?.code).toBe('js_cancelled');
  });

  it('stops later API effects on reset and reports a dispatched operation until it settles', async () => {
    let release!: () => void;
    let started!: () => void;
    let effects = 0;
    const entered = new Promise<void>(r => { started = r; });
    const pending = new Promise<void>(r => { release = r; });
    const s = repl({ api: { slow: async () => { started(); await pending; effects++; }, later: async () => { effects++; } } });
    const active = s.run('await api.slow(); await api.later()');
    await entered;
    const queued = s.run('await api.later()');
    expect(s.reset()).toEqual({ reset: true, pendingCalls: 1 });
    expect((await active).error?.code).toBe('js_reset');
    expect((await queued).error?.code).toBe('js_reset');
    expect((await s.run('1')).error?.code).toBe('js_busy');
    release();
    await new Promise(r => setTimeout(r, 30));
    expect(s.status()).toMatchObject({ state: 'idle', pendingCalls: 0 });
    expect(effects).toBe(1);
    expect((await s.run('1')).value).toBe(1);
  });

});

// The end-to-end MCP flow (goto → snapshot → act → finish) is in run-code.test.ts.

describe('guest bridge', () => {
  it('packs values JSON cannot carry for a bridge without structured clone', () => {
    const value = { u: undefined, list: [1, undefined], big: 10n ** 20n, inf: -Infinity, nan: NaN, zero: -0, bytes: new Uint8Array([0, 255, 7]), buffer: new Uint16Array([1, 2]).buffer };
    const back = unpack(pack(value));
    expect(back.u).toBeUndefined();
    expect(back.list).toEqual([1, undefined]);
    expect(back.big).toBe(10n ** 20n);
    expect(back.inf).toBe(-Infinity);
    expect(Number.isNaN(back.nan)).toBe(true);
    expect(Object.is(back.zero, -0)).toBe(true);
    expect(back.bytes).toEqual(new Uint8Array([0, 255, 7]));
    expect(new Uint16Array(back.buffer)).toEqual(new Uint16Array([1, 2]));
  });
});
