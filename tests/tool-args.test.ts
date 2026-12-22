import { afterEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from './helpers/fake-browser.js';
import { textOf } from './helpers/results.js';
import { normalizeArgs } from '../src/mcp/args.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); });
async function browser() { const b = await fakeBrowser(); open.push(b.close); return b; }

describe('tool arguments as models send them', () => {
  const schema = {
    type: 'object', required: ['action'],
    properties: {
      action: { type: 'string', enum: ['list', 'select'] }, index: { type: 'integer' }, url: { type: 'string' }, reset: { type: 'boolean' },
      keep: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, as: { type: 'string', enum: ['deliverable', 'handoff'] } } } },
    },
  };

  it('drops null optional fields, reads numbers, booleans and JSON text, matches enums in any case', () => {
    expect(normalizeArgs(schema, { action: 'List', index: null, url: null, reset: 'false', keep: null })).toEqual({ action: 'list', reset: false });
    expect(normalizeArgs(schema, { action: ' select ', index: '2' })).toEqual({ action: 'select', index: 2 });
    expect(normalizeArgs(schema, { action: 'list', keep: '[{"index":"0","as":"Handoff"}]' })).toEqual({ action: 'list', keep: [{ index: 0, as: 'handoff' }] });
    expect(normalizeArgs(schema, '{"action":"list","index":""}')).toEqual({ action: 'list' });
    expect(normalizeArgs(schema, null)).toEqual({});
  });

  it('leaves what it cannot read for the validator to report', () => {
    expect(normalizeArgs(schema, { action: 'lst', index: 'first', url: '' })).toEqual({ action: 'lst', index: 'first', url: '' });
    expect(normalizeArgs(schema, { action: null })).toEqual({ action: null });
  });

  it('every tool accepts them over MCP, and lists the same schema', async () => {
    const b = await browser();
    await b.value('await page.goto("https://example.com/")');
    const list = await b.client.callTool({ name: 'browser_tabs', arguments: { action: 'list', index: null, tabId: null, url: null, query: null, keep: null } });
    expect(list.isError).toBeFalsy();
    expect(textOf(list)).toContain('https://example.com/');
    const run = await b.client.callTool({ name: 'browser_run_code', arguments: { code: '1 + 1', timeout_ms: '5000', max_chars: null, reset: 'false' } });
    expect(textOf(run)).toContain('2');
    const snap = await b.client.callTool({ name: 'browser_snapshot', arguments: { target: null, depth: '3', max_chars: null } });
    expect(snap.isError).toBeFalsy();
    const docs = await b.client.callTool({ name: 'browser_docs', arguments: { topic: null, member: null } });
    expect(docs.isError).toBeFalsy();
    const tabs = (await b.client.listTools()).tools.find(t => t.name === 'browser_tabs')!;
    expect((tabs.inputSchema.properties as Record<string, { type?: string }>).index.type).toBe('integer');
    const bad = await b.client.callTool({ name: 'browser_tabs', arguments: { action: 'open' } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/expected one of "list"/);
  });

  it('a tab list or snapshot sent while code runs waits its turn instead of failing', async () => {
    const b = await browser();
    await b.value('await page.goto("https://example.com/")');
    const slow = b.client.callTool({ name: 'browser_run_code', arguments: { code: 'await new Promise(r => setTimeout(r, 300)); await page.goto("https://example.org/"); "done"' } });
    await new Promise(r => setTimeout(r, 50));
    const [ran, list, snap] = await Promise.all([slow,
      b.client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } }),
      b.client.callTool({ name: 'browser_snapshot', arguments: {} })]);
    expect(textOf(ran)).toContain('done');
    expect(list.isError).toBeFalsy();
    expect(textOf(list)).toContain('https://example.org/');
    expect(snap.isError).toBeFalsy();
  });
});
