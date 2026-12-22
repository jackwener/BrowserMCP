/** An MCP session over a scripted RuntimePage: enough of a browser to drive browser_run_code end to end in-process. */
import vm from 'node:vm';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServer } from '../../src/mcp/server.js';
import { Runtime } from '../../src/runtime/runtime.js';
import type { RuntimePage } from '../../src/backends/page-types.js';
import { runCode, valueOf } from './results.js';

export interface FakeBrowserOptions {
  /** createMcpServer options. */
  server?: import('../../src/mcp/server.js').McpServerOptions;
  /** observeFrame result for the main frame. */
  snapshot?: () => string;
  /** page.act: return an ActResult or throw. */
  act?: (spec: Record<string, any>) => unknown;
  /** pageCall other than observeFrame. */
  pageCall?: (fn: string, args: any) => unknown;
  finalize?: () => unknown;
}

export async function fakeBrowser(opts: FakeBrowserOptions = {}) {
  const rt = new Runtime();
  /** Page code runs in this context, so effects of evaluate are observable. */
  const world = vm.createContext({ effects: 0, document: { title: 'Example' }, location: { href: 'https://example.com/' }, performance: { getEntriesByType: () => [] } });
  const calls = { evaluate: 0, act: [] as Array<Record<string, any>>, pageCall: [] as Array<{ fn: string; args: any }>, finalize: 0 };
  let url = 'https://example.com/';
  const page = {
    session: 'fake',
    getActivePage: () => 'page-one',
    newTab: async (u?: string) => { if (u) url = u; return 'page-one'; },
    goto: async (u: string) => { url = u; },
    getCurrentUrl: async () => url,
    evaluate: async (code: string) => { calls.evaluate++; return vm.runInContext(code, world); },
    evaluateInFrame: async (code: string) => { calls.evaluate++; return vm.runInContext(code, world); },
    screenshot: async () => 'aW1hZ2U=',
    readNetworkCapture: async () => [],
    tabs: async () => [{ page: 'page-one', tabId: 1, state: 'active', url }],
    pageCall: async (fn: string, args: any) => {
      calls.pageCall.push({ fn, args });
      if (fn === 'observeFrame') return { state: opts.snapshot?.() ?? '- button "Continue" [ref=e0123456789abcdef_1]', children: [] };
      if (fn === 'contentProbe') return { text: 100 };
      return opts.pageCall?.(fn, args) ?? null;
    },
    act: async (spec: Record<string, any>) => { calls.act.push(spec); return opts.act ? opts.act(spec) : { ok: true, kind: spec.kind, matches_n: 1, effect: 'changed' }; },
    finalize: async () => { calls.finalize++; return opts.finalize?.() ?? { closed: ['page-one'], released: [], retained: [], failed: [] }; },
  } as unknown as RuntimePage;
  rt.backend = () => 'extension';
  rt.getBrowserPage = async () => page;
  rt.pageFor = async () => page;
  rt.isManagedPage = (() => true) as unknown as typeof rt.isManagedPage;
  const session = createMcpServer(rt, 'fake-session', opts.server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'fake', version: '1' }, { capabilities: {} });
  await session.server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    rt, client, page, world, calls,
    run: runCode(client), value: valueOf(client),
    close: async () => { await client.close(); await session.close(); await rt.shutdown(); },
  };
}
