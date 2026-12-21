import { describe, expect, it } from 'vitest';
// @ts-expect-error -- plain ESM guest module without a declaration file; the test drives it untyped.
import { createPlaywright } from '../src/mcp/js-playwright.mjs';

function setup() {
  const calls: Array<{ op: string; payload: any }> = [];
  const pw = createPlaywright({ host: async (op: string, payload: any) => { calls.push({ op, payload }); return null; }, emitImage: () => {}, toBytes: (b: string) => b });
  const page = pw.enter({ current: { id: 'p1', url: 'https://example.com/' }, pages: [{ id: 'p1', url: 'https://example.com/' }] });
  return { pw, page, calls };
}
const sel = (l: any) => l._selector as string;

describe('locator selectors built in the guest', () => {
  it('builds Playwright selector strings for getBy*, filter, nth and chaining', () => {
    const { page } = setup();
    expect(sel(page.getByRole('button', { name: 'Save' }))).toBe('internal:role=button[name="Save"i]');
    expect(sel(page.getByRole('button', { name: 'Save', exact: true }))).toBe('internal:role=button[name="Save"s]');
    expect(sel(page.getByRole('checkbox', { checked: true }))).toBe('internal:role=checkbox[checked=true]');
    expect(sel(page.getByText('Hello'))).toBe('internal:text="Hello"i');
    expect(sel(page.getByText('Hello', { exact: true }))).toBe('internal:text="Hello"s');
    expect(sel(page.getByText(/sign\s+in/i))).toBe('internal:text=/sign\\s+in/i');
    expect(sel(page.getByLabel('Email'))).toBe('internal:label="Email"i');
    expect(sel(page.getByPlaceholder('Search'))).toBe('internal:attr=[placeholder="Search"i]');
    expect(sel(page.getByTestId('submit'))).toBe('internal:testid=[data-testid="submit"s]');
    expect(sel(page.locator('li').filter({ hasText: 'Apple' }))).toBe('li >> internal:has-text="Apple"i');
    expect(sel(page.locator('li').filter({ has: page.getByRole('button') }))).toBe('li >> internal:has="internal:role=button"');
    expect(sel(page.locator('li').filter({ hasNotText: 'x', visible: true }))).toBe('li >> internal:has-not-text="x"i >> visible=true');
    expect(sel(page.locator('li').nth(2))).toBe('li >> nth=2');
    expect(sel(page.locator('li').first())).toBe('li >> nth=0');
    expect(sel(page.locator('li').last())).toBe('li >> nth=-1');
    expect(sel(page.locator('form').getByRole('textbox'))).toBe('form >> internal:role=textbox');
    expect(sel(page.locator('form').locator(page.getByText('x')))).toBe('form >> internal:chain="internal:text=\\"x\\"i"');
    expect(sel(page.getByRole('link').or(page.getByRole('button')))).toBe('internal:role=link >> internal:or="internal:role=button"');
    expect(sel(page.locator('[ref=e12]'))).toBe('aria-ref=e12');
    expect(sel(page.getByRef('f2e5'))).toBe('aria-ref=f2e5');
  });

  it('enters frames with frameLocator and contentFrame', () => {
    const { page } = setup();
    expect(sel(page.frameLocator('iframe#pay').getByLabel('Card'))).toBe('iframe#pay >> internal:control=enter-frame >> internal:label="Card"i');
    expect(sel(page.frameLocator('#outer').frameLocator('#inner').locator('input'))).toBe('#outer >> internal:control=enter-frame >> #inner >> internal:control=enter-frame >> input');
    expect(sel(page.locator('iframe').contentFrame().getByRole('button'))).toBe('iframe >> internal:control=enter-frame >> internal:role=button');
    expect(sel(page.frameLocator('iframe').first().locator('a'))).toBe('iframe >> nth=0 >> internal:control=enter-frame >> a');
  });

  it('prints locators as the code that builds them', () => {
    const { page } = setup();
    expect(String(page.getByRole('button', { name: 'Save' }))).toBe("getByRole('button', { name: 'Save' })");
    expect(String(page.getByText('Hello', { exact: true }))).toBe("getByText('Hello', { exact: true })");
    expect(String(page.locator('li').filter({ hasText: 'Apple' }).nth(1))).toBe("locator('li').filter({ hasText: 'Apple' }).nth(1)");
    expect(String(page.frameLocator('iframe').getByLabel('Card'))).toBe("locator('iframe').contentFrame().getByLabel('Card')");
    expect(JSON.stringify(page.getByTestId('go'))).toBe(JSON.stringify({ type: 'Locator', locator: "getByTestId('go')" }));
  });

  it('sends actions as one host op with the selector, frame route and locator name', async () => {
    const { page, calls } = setup();
    await page.getByLabel('Name').fill('Ada');
    expect(calls).toEqual([{ op: 'act', payload: expect.objectContaining({ page: 'p1', action: 'fill', value: 'Ada', target: { selector: 'internal:label="Name"i', frame: [] }, locator: "getByLabel('Name')" }) }]);
    await expect(page.getByLabel('Name').fill(5)).rejects.toMatchObject({ code: 'invalid_args' });
    expect(calls).toHaveLength(1);
  });
  it('runs $eval and $$eval as their locator forms', async () => {
    const { page, calls } = setup();
    await page.$$eval('li', (els: Element[]) => els.length);
    await page.$eval('h1', (el: Element) => el.textContent);
    expect(calls.map(c => [c.op, c.payload.kind ?? c.payload.action, c.payload.target?.selector ?? c.payload.selector])).toEqual([['query', undefined, 'li'], ['query', undefined, 'h1 >> nth=0']]);
  });
});

describe('the guard', () => {
  it('names a real Playwright member this runtime lacks not_supported, with the alternative', () => {
    const { page } = setup();
    expect(() => page.route('**/*', () => {})).toThrow(expect.objectContaining({ code: 'not_supported', message: 'page.route() is not supported in BrowserMCP.', hint: expect.stringContaining('page.requests()') }));
    expect(() => page.getByRole('button').elementHandle()).toThrow(expect.objectContaining({ code: 'not_supported' }));
  });
  it('names an unknown member unknown_method and suggests the closest one', () => {
    const { page, pw } = setup();
    expect(() => page.clik()).toThrow(expect.objectContaining({ code: 'unknown_method', hint: 'Did you mean page.click()?' }));
    expect(() => page.getByRole('button').innerTxt()).toThrow(expect.objectContaining({ code: 'unknown_method', hint: 'Did you mean locator.innerText()?' }));
    expect(() => pw.context.newPag()).toThrow(expect.objectContaining({ code: 'unknown_method', hint: 'Did you mean context.newPage()?' }));
    // awaiting a page or locator is not mistaken for a method
    expect(page.then).toBeUndefined();
  });
  it('fails expect matchers this runtime lacks with not_supported', () => {
    const { page, pw } = setup();
    expect(() => pw.expect(page.getByText('x')).toHaveScreenshot()).toThrow(expect.objectContaining({ code: 'not_supported' }));
    expect(() => pw.expect(page.getByText('x')).toBeVisibel()).toThrow(expect.objectContaining({ hint: expect.stringContaining('Did you mean toBeVisible()?') }));
  });
});

describe('missing await', () => {
  it('names the missing await when a returned promise is used as its value', async () => {
    const calls: any[] = [];
    const pw = createPlaywright({ host: async (op: string) => { calls.push(op); return op === 'requests' ? [{ url: 'https://example.com/api', method: 'GET', resourceType: 'Fetch' }] : []; }, emitImage: () => {}, toBytes: (b: string) => b });
    const page = pw.enter({ current: { id: 'p1', url: 'https://example.com/' }, pages: [{ id: 'p1', url: 'https://example.com/' }] });
    expect(() => page.requests().map((r: any) => r.url())).toThrow(expect.objectContaining({ code: 'missing_await', hint: 'Await it first: (await page.requests(...)).map' }));
    expect(() => page.locator('li').allInnerTexts().length).toThrow(expect.objectContaining({ code: 'missing_await' }));
    expect(() => pw.user.tabs().find(() => true)).toThrow(expect.objectContaining({ code: 'missing_await', message: expect.stringContaining('user.tabs()') }));
    // awaiting, then/catch/finally and Promise.all keep working
    expect((await page.requests()).map((r: any) => r.url())).toEqual(['https://example.com/api']);
    const [list] = await Promise.all([page.requests()]);
    expect(list).toHaveLength(1);
    await page.requests().then((l: any[]) => expect(l).toHaveLength(1)).finally(() => {});
  });
});
