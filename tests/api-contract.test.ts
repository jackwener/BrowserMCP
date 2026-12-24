import { afterEach, describe, expect, it } from 'vitest';
import { Tab } from '../src/api/tab.js';
import { Browser } from '../src/api/browser.js';
import { JsSession } from '../src/mcp/js-session.js';
import { createExtensionPage } from '../src/backends/extension-page.js';
import type { PageTransport } from '../src/backends/page-transport.js';
import type { SessionContext } from '../src/api/context.js';
import { Runtime } from '../src/runtime/runtime.js';
import { createPwHost } from '../src/api/pw-host.js';
import { discoverTabs, discoveryResult, type TabInventoryEntry } from '../src/shared/api-contract.js';

const sessions: JsSession[] = [];
afterEach(async () => { await Promise.all(sessions.splice(0).map(s => s.dispose())); });
const entry = (tabId: number, extra = {}): TabInventoryEntry => ({ tab: { tabId, url: 'https://x.com/home', title: 'Home / X', windowId: 1, active: false, lastAccessed: tabId }, supported: true, owned: false, ...extra });

describe('Tab.evaluate host contract', () => {
  // page.evaluate(fn, arg) through browser_run_code is covered in run-code.test.ts; the host check stands on its own.
  it('rejects arguments that are not plain JSON even when called directly on the host', async () => {
    let dispatches = 0;
    const tab = new Tab('test', {} as SessionContext);
    Object.assign(tab, { use: async (fn: (page: unknown) => unknown) => fn({ evaluate: async () => { dispatches++; return null; } }) });
    for (const arg of [new Date(), NaN, new Map(), { x: undefined }, [, 1]]) await expect(tab.evaluate(x => x, { arg })).rejects.toMatchObject({ code: 'invalid_args', data: { dispatched: false } });
    expect(dispatches).toBe(0);
  });
});

describe('tab discovery contract', () => {
  it('explains scope, substring matches, pagination and zero results from one inventory', () => {
    const inventory = [entry(1), entry(2), entry(3, {owned:true}), entry(4, {supported:false})];
    const first = discoverTabs(inventory, {query:'  X.COM/HOME  ', limit:1});
    expect(first).toMatchObject({ totalVisible:4,totalInScope:2,excluded:{owned:1,unsupported:1},matched:2,hasMore:true,nextOffset:1,items:[{tabId:2}] });
    expect(discoveryResult.safeParse(first).success).toBe(true);
    expect(discoverTabs(inventory, {query:'x.com/home', offset:first.nextOffset,limit:1})).toMatchObject({matched:2,hasMore:false,items:[{tabId:1}]});
    expect(discoverTabs(inventory, {query:'home x'})).toMatchObject({matched:0,totalInScope:2,items:[]});
    expect(discoverTabs([])).toMatchObject({matched:0,totalInScope:0,items:[]});
    expect(discoverTabs(inventory, {query:'Home / X'}).matched).toBe(2);
    expect(() => discoverTabs(inventory, {limit:0})).toThrow();
    expect(() => discoverTabs(inventory, {offset:-1})).toThrow();
  });

  it('validates user.close conditions and never lets an older backend drop them', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const page = await createExtensionPage({send: async (_action: string, params: Record<string, unknown>) => { sent.push(params); return {data: {complete:true, closed:[], failed:[]}}; }} as unknown as PageTransport, {session:'test'});
    const rt = new Runtime();
    rt.getBrowserPage = async () => page;
    rt.isManagedPage = (() => true) as unknown as typeof rt.isManagedPage;
    const ctx: SessionContext = { sessionId: 'test', rt, state: rt.session('test') };
    const session = new JsSession({ __host: createPwHost(new Browser('test', 'extension', ctx), ctx) }); sessions.push(session);
    for (const code of ['await user.close([])', 'await user.close(3)', 'await user.close([0])', 'await user.close([{tabId:3,expect:{activ:false}}])', 'await user.close([{tabId:3,url:"x"}])', 'await user.close([3,{tabId:3,expect:{active:false}}])']) expect((await session.run(code)).error?.code, code).toBe('invalid_args');
    expect(sent).toHaveLength(0);
    expect((await session.run('await user.close([3, 4, 3])')).error).toBeUndefined();
    expect(sent.pop()).toMatchObject({ tabIds: [3, 4] });
    expect((await session.run('await user.close([3, {tabId:4, expect:{active:false}}])')).error).toBeUndefined();
    const conditional = sent.pop()!;
    expect(conditional.closeTabs).toEqual([{ tabId: 3 }, { tabId: 4, expect: { active: false } }]);
    expect(conditional.tabIds).toBeUndefined();
    await rt.shutdown();
  });

  it('validates user.tabs options before backend calls, rejects invalid responses and recovers in the same session', async () => {
    let calls = 0, bad = false;
    const page = await createExtensionPage({send: async () => {calls++; return {data: bad ? [] : discoverTabs([entry(3)])};}} as unknown as PageTransport, {session:'test'});
    const rt = new Runtime();
    rt.getBrowserPage = async () => page;
    rt.isManagedPage = (() => true) as unknown as typeof rt.isManagedPage;
    const ctx: SessionContext = { sessionId: 'test', rt, state: rt.session('test') };
    const session = new JsSession({ __host: createPwHost(new Browser('test', 'extension', ctx), ctx) }); sessions.push(session);
    for (const code of ['await user.tabs(5)', 'await user.tabs({query:5})', 'await user.tabs({queryy:"x"})', 'await user.tabs({limit:0})']) expect((await session.run(code)).error?.code, code).toBe('invalid_args');
    expect(calls).toBe(0);
    bad = true;
    expect((await session.run('await user.tabs()')).error?.code).toBe('invalid_response');
    bad = false;
    expect((await session.run('await user.tabs()')).value).toMatchObject([{tabId:3}]);
    expect((await session.run('(await user.tabs({query:"x.com"})).length')).value).toBe(1);
    await rt.shutdown();
  });
});
