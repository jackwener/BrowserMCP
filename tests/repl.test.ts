import { afterEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { JsSession } from '../src/mcp/js-session.js';
import { createMcpServer } from '../src/mcp/server.js';
import { Runtime } from '../src/runtime/runtime.js';
import type { RuntimePage } from '../src/backends/page-types.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
    const s = repl({ browser: { slow: async () => { started(); await pending; effects++; }, later: async () => { effects++; } } });
    const active = s.run('await browser.slow(); await browser.later()');
    await entered;
    const queued = s.run('await browser.later()');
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

it('runs discovery → observe → act → verify → cleanup through MCP and the REPL worker', async () => {
  const rt = new Runtime();
  let clicked = false;
  let finalized = false;
  const page = {
    getActivePage: () => 'page-one',
    newTab: async () => 'page-one', getCurrentUrl: async () => 'https://example.com/', evaluate: async () => 'Example',
    screenshot: async () => 'aW1hZ2U=',
    tabs: async () => [{ page: 'page-one', tabId: 1, state: 'active' }],
    pageCall: async (method: string) => method === 'observeFrame' ? { state: clicked ? '- heading "Done"' : '- button "Continue" [ref=e1]', children: [] } : null,
    act: async () => { clicked = true; return { ok: true, kind: 'click', matches_n: 1, method: 'cdp', ref: 'e1' }; },
    expect: async () => ({ ok: clicked, failed: clicked ? [] : ['not clicked'] }),
    finalize: async () => { finalized = true; return { closed: ['page-one'], released: [], retained: [], failed: [] }; },
  } as unknown as RuntimePage;
  rt.backend = () => 'extension';
  rt.getBrowserPage = async () => page;
  rt.pageFor = async () => page;
  rt.isManagedPage = (() => true) as unknown as typeof rt.isManagedPage;
  const session = createMcpServer(rt, 'repl-e2e');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'repl-e2e', version: '1' }, { capabilities: {} });
  await session.server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as Array<{ type: string; text?: string }>).find(c => c.type === 'text')!.text!;
    return { result: r, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  try {
    expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(['claim_tab', 'close_tab', 'docs_get', 'doctor', 'js', 'js_reset', 'navigate_tab', 'open_tab', 'release_tab', 'session_finish', 'site_run', 'sites_search', 'tab_act', 'tab_observe', 'tabs_close', 'tabs_list']);
    expect((await call('docs_get', { name: 'api-reference', member: 'Tab.act' })).text).toContain('ActionOutcome');
    const opened = await call('js', { code: 'let tab = await browser.tabs.new("https://example.com/"); tab' });
    expect(opened.body, opened.text).toEqual({ ok: true, value: { type: 'Tab', id: 'page-one' } });
    expect((await call('js', { code: 'typeof tab' })).body.value).toBe('object');
    expect((await call('js', { code: 'await tab.observe()' })).body.value.state).toContain('[ref=e1]');
    const pwClick = await call('js', { code: 'await tab.click("text=Continue")' });
    expect(pwClick.body.error).toMatchObject({ code: 'unknown_method', hint: expect.stringContaining("action:'click'") });
    expect(pwClick.body.error.methods[0]).toMatch(/^act\(/);
    expect((await call('js', { code: 'await tab.getByRole("button").click()' })).body.error.hint).toContain('not Playwright locators');
    expect((await call('js', { code: 'await tab.waitForSelector("h1")' })).body.error.hint).toContain('tab.expect(');
    expect((await call('js', { code: 'await page.goto("https://example.com/")' })).body.error.hint).toContain('browser.tabs.new(url)');
    expect(clicked).toBe(false);
    const invalid = await call('js', { code: 'await tab.act({action:"press", target:{ref:"e1"}})' });
    expect(invalid.body.error.code).toBe('invalid_args');
    expect(clicked).toBe(false);
    const acted = await call('js', { code: 'tab.act({action:"click", target:{ref:"e1"}}); "dispatched"' });
    expect(acted.body.value).toBe('dispatched');
    expect(clicked).toBe(true);
    expect((await call('js', { code: 'await tab.expect({text:"Done"})' })).body.value.ok).toBe(true);
    const observed = await call('js', { code: 'await tab.observe({mode:"both"})' });
    expect(observed.result.content).toContainEqual({ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' });
    expect(observed.body.value.image).toEqual({ image: 'image/png' });
    await call('session_finish');
    expect(finalized).toBe(true);
  } finally { await client.close(); await session.close(); await rt.shutdown(); }
});

describe('guest bridge', () => {
  it('runs an adapter module with its own bound context, alongside a waiting cell', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'browsermcp-invoke-'));
    const file = path.join(dir, 'title.js');
    writeFileSync(file, 'export default { run: async ({ tab, args }) => ({ title: await tab.title(), n: args.n, later: await tab.child().then(c => c.name()) }) };');
    const s = repl({});
    const child = { name: async () => 'child' };
    const cell = s.run('await new Promise(r => setTimeout(r, 100)); "cell"');
    const invoked = await s.invoke(pathToFileURL(file).href, { tab: { title: async () => 'Title', child: async () => child }, args: { n: 2 } });
    expect(invoked).toEqual({ ok: true, value: { title: 'Title', n: 2, later: 'child' } });
    expect((await cell).value).toBe('cell');
    const broken = path.join(dir, 'broken.js');
    writeFileSync(broken, 'export default { run: async () => { throw Object.assign(new Error("nope"), { code: "auth_required" }); } };');
    expect(await s.invoke(pathToFileURL(broken).href, {})).toMatchObject({ ok: false, error: { code: 'auth_required', message: 'nope' } });
  });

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
