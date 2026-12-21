// browser_docs {topic:"status"}: every client's sessions as counts — connected, at work, tabs held — so a caller can
// tell idle clients (connected, nothing running, no tab) from one at work.
import { afterEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServer, usesBrowser } from '../src/mcp/server.js';
import { fakeBrowser } from './helpers/fake-browser.js';
import { textOf } from './helpers/results.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of open.splice(0)) await close(); });

/** Another client's session on the same runtime. */
async function another(rt: Awaited<ReturnType<typeof fakeBrowser>>['rt'], id: string) {
  const session = createMcpServer(rt, id);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: id, version: '1' }, { capabilities: {} });
  await session.server.connect(serverTransport);
  await client.connect(clientTransport);
  open.push(async () => { await client.close(); await session.close(); });
  return client;
}
const status = async (client: Client) => JSON.parse(textOf(await client.callTool({ name: 'browser_docs', arguments: { topic: 'status' } })));

describe('status counts every session', () => {
  it('connected idle sessions are sessions, not busy ones; a running call is busy until it ends; the caller never counts itself', async () => {
    const b = await fakeBrowser();
    open.push(b.close);
    const idle = await another(b.rt, 'idle-session');
    const watcher = await another(b.rt, 'watcher-session');
    expect(await status(watcher)).toMatchObject({ ok: true, sessions: 3, busySessions: 0, claimedTabs: 0, javascript: { state: 'idle' } });
    // One session's code runs a while; the others see it at work.
    const running = b.client.callTool({ name: 'browser_run_code', arguments: { code: 'await new Promise(r => setTimeout(r, 400)); 1' } });
    await new Promise(r => setTimeout(r, 150));
    expect(await status(watcher)).toMatchObject({ sessions: 3, busySessions: 1 });
    expect(await status(idle)).toMatchObject({ busySessions: 1 });
    await running;
    expect(await status(watcher)).toMatchObject({ sessions: 3, busySessions: 0 });
  });

  it('only calls that use the browser are work: browser_docs is not', () => {
    expect(usesBrowser('browser_docs')).toBe(false);
    for (const tool of ['browser_run_code', 'browser_snapshot', 'browser_tabs']) expect(usesBrowser(tool)).toBe(true);
  });
});
