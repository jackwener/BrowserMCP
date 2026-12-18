import { afterEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from './helpers/fake-browser.js';
import { textOf } from './helpers/results.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); });
async function browser(opts: Parameters<typeof fakeBrowser>[0] = {}) { const b = await fakeBrowser(opts); open.push(b.close); return b; }

describe('MCP tools', () => {
  it('lists exactly the four browser tools', async () => {
    const b = await browser();
    expect((await b.client.listTools()).tools.map(t => t.name).sort()).toEqual(['browser_docs', 'browser_run_code', 'browser_snapshot', 'browser_tabs']);
  });

  it('runs goto → snapshot → act → finish through MCP and the REPL worker', async () => {
    let clicked = false;
    const b = await browser({
      snapshot: () => clicked ? '- heading "Done" [level=1]' : '- button "Continue" [ref=e0123456789abcdef_1]',
      act: spec => { clicked = true; return { ok: true, kind: spec.kind, matches_n: 1, effect: 'changed' }; },
    });
    const none = await b.client.callTool({ name: 'browser_snapshot', arguments: {} });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toContain('no_page');
    const opened = await b.run('await page.goto("https://example.com/"); page.url()');
    expect(opened.value, opened.text).toBe('https://example.com/');
    expect(opened.sections.Page).toContain('- URL: https://example.com/');
    expect((await b.run('typeof page.getByRole')).value).toBe('function');
    // the REPL keeps bindings across calls
    await b.value('let saved = 41');
    expect(await b.value('saved + 1')).toBe(42);
    const snapshot = await b.value('await page.ariaSnapshot()');
    expect(snapshot).toBe('- button "Continue" [ref=e1]');
    const tool = textOf(await b.client.callTool({ name: 'browser_snapshot', arguments: {} }));
    expect(tool).toContain('[ref=e1]');
    expect(tool).not.toContain('e0123456789abcdef');
    expect(clicked).toBe(false);
    await b.value('await page.getByRef("e1").click()');
    expect(clicked).toBe(true);
    expect(JSON.stringify(b.calls.act[0].target)).toContain('e0123456789abcdef_1');
    // async (page) => { … } form
    expect(await b.value('async (page) => { return page.url(); }')).toBe('https://example.com/');
    const finished = textOf(await b.client.callTool({ name: 'browser_tabs', arguments: { action: 'finish' } }));
    expect(finished).toContain('### Finished');
    expect(b.calls.finalize).toBe(1);
  });

  it('attaches screenshots as images and returns bytes to code', async () => {
    const b = await browser();
    await b.value('await page.goto("https://example.com/")');
    const shot = await b.run('const bytes = await page.screenshot(); bytes.length');
    expect(shot.value).toBe(5);
    expect(shot.images).toEqual([{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }].map(({ data, mimeType }) => ({ data, mimeType })));
  });

  it('formats errors with a hint and a code, and puts the code in _meta for the host', async () => {
    const b = await browser();
    const noPage = await b.run('await page.getByRole("button").click()');
    expect(noPage.isError).toBe(true);
    expect(noPage.error?.code).toBe('no_page');
    expect(noPage.text).toContain('Hint: ');
    expect(noPage.meta?.error?.code).toBe('no_page');
    const thrown = await b.run('throw new Error("stop")');
    expect(thrown.error).toEqual({ code: 'js_error', message: 'stop' });
    expect((await b.run('1 + 1')).value).toBe(2);
  });

  it('documents the API through browser_docs', async () => {
    const b = await browser();
    const start = textOf(await b.client.callTool({ name: 'browser_docs', arguments: {} }));
    // without a topic: the guide (SKILL.md's body, for clients without the Skills extension) and the topics
    expect(start).toContain('## The session');
    expect(textOf(await b.client.callTool({ name: 'browser_docs', arguments: { topic: 'browser' } }))).toBe(start);
    expect(start).toContain('## Topics');
    expect(start).toMatch(/- api: /);
    expect(textOf(await b.client.callTool({ name: 'browser_docs', arguments: { topic: 'api', member: 'Page.goto' } }))).toContain('goto');
    expect(textOf(await b.client.callTool({ name: 'browser_docs', arguments: { topic: 'status' } }))).toContain('"javascript"');
    const unknown = await b.client.callTool({ name: 'browser_docs', arguments: { topic: 'nope' } });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain('unknown_doc');
  });
});

describe('the guard on Playwright objects', () => {
  it('fails a real Playwright member this runtime lacks with not_supported, and a typo with unknown_method and a suggestion', async () => {
    const b = await browser();
    await b.value('await page.goto("https://example.com/")');
    const route = await b.run('await page.route("**/*", r => r.abort())');
    expect(route.error?.code).toBe('not_supported');
    expect(route.text).toContain('page.route() is not supported');
    expect(route.text).toContain('page.requests()');
    const typo = await b.run('await page.clik("button")');
    expect(typo.error?.code).toBe('unknown_method');
    expect(typo.text).toContain('Did you mean page.click()?');
    const locatorTypo = await b.run('await page.getByRole("button").fil("x")');
    expect(locatorTypo.error?.code).toBe('unknown_method');
    expect(locatorTypo.text).toContain('locator.fill()');
    const contextClose = await b.run('await context.close()');
    expect(contextClose.error?.code).toBe('not_supported');
    expect(b.calls.act).toHaveLength(0);
  });
});

describe('refs', () => {
  it('aliases internal element ids to short refs per page and rejects refs no snapshot showed as stale', async () => {
    const b = await browser({ snapshot: () => '- button "A" [ref=e0123456789abcdef_1]\n- button "B" [ref=e0123456789abcdef_2]' });
    await b.value('await page.goto("https://example.com/")');
    expect(await b.value('await page.ariaSnapshot()')).toBe('- button "A" [ref=e1]\n- button "B" [ref=e2]');
    // a second snapshot keeps the same short names
    expect(await b.value('await page.ariaSnapshot()')).toContain('"B" [ref=e2]');
    for (const code of ['await page.getByRef("e2").click()', 'await page.locator("aria-ref=e2").click()', 'await page.locator("[ref=e2]").click()', 'await page.locator("e2").click()']) {
      await b.value(code);
      expect(JSON.stringify(b.calls.act.at(-1)!.target), code).toContain('e0123456789abcdef_2');
    }
    const stale = await b.run('await page.getByRef("e99").click()');
    expect(stale.error?.code).toBe('stale_ref');
    expect(stale.text).toContain('e99');
    const notRef = await b.run('page.getByRef("button")');
    expect(notRef.error?.code).toBe('invalid_args');
    expect(b.calls.act).toHaveLength(4);
  });
});

describe('page.evaluate argument contract', () => {
  it('rejects values JSON cannot carry before dispatch, with no page effects, and recovers in the same session', async () => {
    const b = await browser();
    await b.value('await page.goto("https://example.com/")');
    const before = b.calls.evaluate;
    const fn = 'n => { globalThis.effects++; return n; }';
    for (const arg of ['NaN', 'Infinity', '-0', '1n', 'new Date()', 'new Map()', 'new Set()', '/x/', 'new Uint8Array([1])', '{x:undefined}', '[,1]', '()=>1', '{ get x() { throw new Error("must not read accessor") } }']) {
      const result = await b.run(`await page.evaluate(${fn}, ${arg})`);
      expect(result.error?.code, `${arg}: ${result.text}`).toBe('invalid_args');
    }
    const cyclic = await b.run(`let cycle = {}; cycle.self = cycle; await page.evaluate(x => x, cycle)`);
    expect(cyclic.error?.code).toBe('invalid_args');
    expect((await b.run('await page.evaluate(5)')).error?.code).toBe('invalid_args');
    expect(b.calls.evaluate).toBe(before);
    expect(b.world.effects).toBe(0);
    expect(await b.value(`await page.evaluate(n => { globalThis.effects++; return Array.from({length: n}, (_, i) => i); }, 5)`)).toEqual([0, 1, 2, 3, 4]);
    expect(b.world.effects).toBe(1);
    // data that looks like bridge markers is data; prototype keys stay own keys
    expect(await b.value('let shared = {x:1}; await page.evaluate(x => x, {$remote:1, $function:"data", a:shared, b:shared})')).toEqual({ $remote: 1, $function: 'data', a: { x: 1 }, b: { x: 1 } });
    expect(await b.value(`await page.evaluate(x => ({own: Object.hasOwn(x, "__proto__"), value: x.__proto__}), JSON.parse('{"__proto__":{"x":1}}'))`)).toEqual({ own: true, value: { x: 1 } });
    // an expression string
    expect(await b.value('await page.evaluate("1 + 2")')).toBe(3);
  });
});
