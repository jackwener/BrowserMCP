import { getPackageVersion } from '../version.js';
/**
 * MCP server per session: four tools and the `browser` skill (MCP Skills extension) — all backed by the same
 * object model.
 */
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { lenient } from './args.js';
import type { Runtime, ChangeSummary } from '../runtime/runtime.js';
import { createAgentApi, type AgentApi } from '../api/agent.js';
import { ActionError, errorEnvelope } from '../api/errors.js';
import { JsSession, safeStringify, type JsGuestFactory } from './js-session.js';
import { createPwHost } from '../api/pw-host.js';
import { buildInstructions, guide, listDocs, readDocForContext, topics, type DocContext } from '../docs/manifest.js';
import { browserSkills } from '../docs/skill.js';
import { redactContent, redactValue } from '../shared/redact.js';

type Content = Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
type ToolResult = { content: Content; structuredContent?: Record<string, unknown>; isError?: boolean; _meta?: Record<string, unknown> };

function text(s: string): Content[number] { return { type: 'text', text: s }; }
// One result envelope everywhere: success is `{ ok:true, …data }`, failure is `{ ok:false, error:{…} }` — compact JSON,
// in-band `ok` (the agent reads content text), no duplicate structuredContent. Raw strings (docs/markdown) pass through.
function ok(data: unknown, images: Array<{ mimeType: string; base64: string }> = []): ToolResult {
  const content: Content = [];
  if (typeof data === 'string') content.push(text(data));
  else if (Array.isArray(data)) content.push(text(safeStringify({ ok: true, value: data }, 120_000)));
  else if (data && typeof data === 'object') content.push(text(safeStringify({ ok: true, ...(data as Record<string, unknown>) }, 120_000)));
  else content.push(text(safeStringify({ ok: true }, 120_000)));
  for (const img of images) content.push({ type: 'image', data: img.base64, mimeType: img.mimeType });
  return { content };
}
function fail(err: unknown): ToolResult {
  return { content: [text(safeStringify(errorEnvelope(err)))], isError: true };
}
export interface SessionServer { server: McpServer; api: AgentApi; close(): Promise<void> }

export interface McpServerOptions {
  version?: string;
  /**
   * `remote`: the client is an agent on another computer. Its js cells execute in `guest`
   * (a sandbox with no Node and no network of its own), and the backend lets it work only in web pages.
   */
  caller?: 'local' | 'remote';
  /** Where js cells run. Required for remote callers; local sessions default to a Node worker. */
  guest?: JsGuestFactory;
  /** How long a tool call waits for running code (ms): read-only calls, then others. Defaults below 60 s. */
  turnWaitMs?: { read: number; write: number };
}

/**
 * Tools that only read BrowserMCP's own docs and state and never touch the browser. A call to one is not work on the
 * browser: it does not make its session busy in status, and a host showing that an agent controls the browser
 * (Kaze's dock) should not count it either.
 */
export const DOCS_ONLY_TOOLS: ReadonlySet<string> = new Set(['browser_docs']);
/** Whether a call to this MCP tool uses the browser (every tool but the docs-only ones). */
export function usesBrowser(tool: string): boolean { return !DOCS_ONLY_TOOLS.has(tool); }

const READ_WAIT_MS = 10_000;
const WRITE_WAIT_MS = 30_000;

export function createMcpServer(rt: Runtime, sessionId: string, opts: McpServerOptions = {}): SessionServer {
  const remote = opts.caller === 'remote';
  if (remote && !opts.guest) throw new Error('A remote session needs a sandboxed guest');
  const api = createAgentApi(rt, sessionId);
  const state = rt.session(sessionId);
  state.caller = remote ? 'remote' : 'local';
  const docCtx = (): DocContext => ({ backend: rt.backend(), capabilities: rt.features(), ...(remote && { caller: 'remote' as const }) });
  const server = new McpServer({ name: 'browsermcp', version: opts.version ?? getPackageVersion() }, {
    capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, logging: {} },
    instructions: buildInstructions(docCtx()),
    // The docs again as the `browser` skill, for clients with the MCP Skills extension.
    extensions: [browserSkills(docCtx)],
  });

  // Every tool result leaves through here, so secret field values are removed here once, whatever code read them.
  // Log notifications (below) pass the same filter.
  // `tool`: calls of tools that use the browser count as work while they run (busySessions in status); see usesBrowser.
  const run = async (fn: () => Promise<ToolResult>, tool?: string): Promise<ToolResult> => {
    let result: ToolResult;
    const work = !tool || usesBrowser(tool);
    if (work) state.calls++;
    try { result = await fn(); } catch (err) { result = fail(err); } finally { if (work) state.calls--; }
    const secrets = await rt.sessionSecrets(sessionId).catch(() => new Set<string>());
    return secrets.size ? { ...result, content: redactContent(result.content, secrets) } : result;
  };
  // v2 ServerContext carries request state under `mcpReq`; the cancellation signal is the piece we use.
  const requestSignal = (ctx: unknown): AbortSignal | undefined => (ctx as { mcpReq?: { signal?: AbortSignal } }).mcpReq?.signal;
  // ── the browser ──
  // Four tools (browser_run_code, browser_snapshot, browser_tabs, browser_docs), Playwright's vocabulary.
  const browser = api.browser;
  const host = createPwHost(browser, { rt, sessionId, state });
  const pages = async () => (await browser.tabs.list().catch(() => [])).filter(t => t.id && t.state === 'active');
  const prelude = async () => {
    const open = await pages();
    if (state.current && !open.some(t => t.id === state.current)) state.current = undefined;
    const current = open.find(t => t.id === state.current);
    const frames = current ? await host('frames', { page: current.id }).then(r => (r as { value: unknown }).value).catch(() => []) : [];
    return { current: current ? { id: current.id, url: current.url ?? 'about:blank', frames } : null, pages: open.map(t => ({ id: t.id!, url: t.url ?? 'about:blank' })) };
  };
  const pageSection = async (): Promise<string> => {
    const open = await pages();
    const current = open.find(t => t.id === state.current);
    if (!current) return open.length ? `### Page\n- No current page (${open.length} open; browser_tabs select one)` : '';
    return `### Page\n- URL: ${current.url ?? 'about:blank'}\n- Title: ${current.title ?? ''}${open.length > 1 ? `\n- ${open.length} pages open in this session (browser_tabs list)` : ''}`;
  };
  /** What the agent should notice after a call. Page handles are internal: pages are named by URL. */
  const changesSection = (changes: ChangeSummary | undefined, pending: unknown): string => {
    const parts: string[] = [];
    if (changes) {
      const { opened, navigated, closed, ...rest } = changes;
      const shown = {
        ...(opened && { opened: opened.map(o => o.url ?? 'about:blank') }),
        ...(navigated && { navigated: navigated.map(o => o.url ?? '') }),
        ...(closed && { closed: closed.length }),
        ...rest,
        ...(rest.issues && { issues: rest.issues.map(({ tab: _tab, ...issue }) => issue) }),
        ...(rest.dialogs && { dialogs: rest.dialogs.map(({ tab: _tab, ...dialog }) => dialog) }),
      };
      if (Object.keys(shown).length) parts.push(`### Changes\n${yamlish(shown)}`);
    }
    if (pending) parts.push(`### Waiting for a decision\n${yamlish(pending)}\nAnswer with await pending.resolve(id, { choice, ...fields }).`);
    return parts.join('\n\n');
  };
  // Clients call tools in parallel (a snapshot or a tab list next to code). Calls about the session's pages take
  // turns with its code and with each other, in the order they came, instead of failing while code runs.
  // A read-only call waits for running code at most READ_WAIT_MS, then answers anyway with a note; a call that changes
  // pages waits at most WRITE_WAIT_MS (both below the 60 s MCP clients give a call by default).
  const inTurn = <T>(fn: (running?: { seconds: number }) => Promise<T>, readOnly: boolean): Promise<T> =>
    jsSession().turn(fn, { waitMs: readOnly ? opts.turnWaitMs?.read ?? READ_WAIT_MS : opts.turnWaitMs?.write ?? WRITE_WAIT_MS, readOnly });
  const stillRunning = (running?: { seconds: number }) => running ? `\n\n(Code from an earlier browser_run_code call is still running, ${running.seconds} s so far: the page may still change.)` : '';

  // ── code mode ──
  let lastFailure: string | undefined;
  let repeats = 0;
  const jsGlobals: Record<string, unknown> = { __host: host, chrome: browser.chrome };
  const pendingApi = (browser as unknown as { pending?: unknown }).pending;
  if (pendingApi) jsGlobals.pending = pendingApi;
  const resetStreams = async (): Promise<void> => { if (rt.hasFeature('streams')) await rt.browserCommand('streams-reset', { session: `mcp:${sessionId}` }); };
  const jsSession = (): JsSession => state.js ??= new JsSession(jsGlobals, resetStreams, opts.guest, prelude);
  const sandbox = remote
    ? ' This session runs in a browser sandbox on behalf of an agent on another computer: no Node (require, process, Buffer, files) and no network of its own; use page.evaluate for page code and page.request for site requests.'
    : '';
  server.registerTool('browser_run_code', {
    title: 'Run browser code',
    description: `Run JavaScript against the user's real, logged-in browser. \`page\` is a Playwright Page (this session's current tab; \`await page.goto(url)\` opens one when there is none) — use Playwright's API as you know it: page.getByRole(...).click(), locator.fill(), page.evaluate(fn, arg), page.ariaSnapshot(), page.waitForURL(...). Also bound: \`context\` (BrowserContext), \`expect\` (@playwright/test assertions), \`user\` (the user's own open tabs: user.tabs(), user.claim({active:true}) borrows one as \`page\`), \`session\` (session.finish(), session.keep(page))${pendingApi ? ', `pending` (dialogs, file choosers and prompts the browser waits on)' : ''}, \`chrome\` (chrome.* extension APIs). A persistent REPL: top-level await, variables persist across calls, the result is the last expression or what a top-level \`return\` returns (a cell with \`return\` runs as a function, so its variables stay local), console.log prints. Also accepts \`async (page) => { … }\`. Unsupported Playwright members fail with not_supported. Refs from a snapshot ([ref=e12]) work as page.getByRef('e12') or page.locator('aria-ref=e12').${sandbox}`,
    inputSchema: lenient({
      code: z.string().describe('JavaScript to run, e.g. `await page.getByRole("button", { name: "Save" }).click()`'),
      timeout_ms: z.number().int().min(1).max(1_800_000).default(300_000),
      max_chars: z.number().int().min(1000).max(200_000).default(30_000).describe('result text budget; keep large data in a variable and return a slice'),
      reset: z.boolean().default(false).describe('clear all variables (and stop running code) before this call; tabs stay open'),
    }),
    annotations: { openWorldHint: true, destructiveHint: true },
  }, async ({ code, timeout_ms, max_chars, reset }, extra) => run(async () => {
    if (reset) state.js?.reset();
    if (!code.trim()) return { content: [text(reset ? 'JavaScript session reset.' : 'No code.')] };
    const js = jsSession();
    let changesFrom = state.changes.seq;
    let page = '';
    const body = /^\s*async\s*(\(\s*page\s*\)|page)\s*=>/.test(code) || /^\s*async\s+function\s*\w*\s*\(\s*page\s*\)/.test(code) ? `await (${code.trim().replace(/;\s*$/, '')})(page)` : code;
    const r = await js.run(body, { timeoutMs: timeout_ms, signal: requestSignal(extra), onStart: () => { changesFrom = state.changes.seq; }, onEnd: async () => { page = await pageSection(); } });
    const changes = rt.changesSince(sessionId, changesFrom);
    const friction = rt.frictionSince(sessionId, changesFrom);
    const pendingNow = (rt as unknown as { pendingFor?: (id: string) => unknown }).pendingFor?.(sessionId);
    const sections: string[] = [];
    if (r.error) {
      const e = r.error;
      // The same failure again: say so, since models tend to resend a failing call unchanged.
      const key = `${e.code ?? 'js_error'}\n${e.message}`;
      repeats = key === lastFailure ? repeats + 1 : 1;
      lastFailure = key;
      const again = repeats > 1 ? `\n\nThis is the same error as the last ${repeats - 1 === 1 ? 'call' : `${repeats - 1} calls`}: running it again will fail the same way. Look at the page first (browser_snapshot), then change the approach: another locator (getByRole/getByText/a snapshot ref), a wait for the state you need, or page.evaluate.` : '';
      sections.push(`### Error\n${e.message}${e.hint ? `\n\nHint: ${e.hint}` : ''}\n(code: ${e.code ?? 'js_error'})${!e.code && e.stack && e.name !== 'SyntaxError' ? `\n${e.stack.split('\n').slice(1, 4).join('\n')}` : ''}${again}`);
    } else { lastFailure = undefined; repeats = 0; sections.push(`### Result\n${formatValue(r.value)}`); }
    if (r.writes.length) sections.push(`### Console\n${r.writes.join('\n')}`);
    if (page) sections.push(page);
    const tail = changesSection(changes, pendingNow);
    if (tail) sections.push(tail);
    const content: Content = [text(clip(sections.join('\n\n'), max_chars))];
    for (const img of r.images) content.push({ type: 'image', data: img.base64, mimeType: img.mimeType });
    // For the embedding app (not the model), in _meta: coded errors and fallbacks of this call, the changes and what waits.
    const structured = { ...(r.error && { error: { code: r.error.code ?? 'js_error', message: r.error.message } }), ...(changes && { changes }), ...(pendingNow ? { pending: pendingNow } : {}), ...friction };
    // Not structuredContent: clients such as Claude Code show it to the model instead of the text content.
    return { content, isError: Boolean(r.error), ...(Object.keys(structured).length && { _meta: { 'browsermcp/result': structured } }) };
  }));

  server.registerTool('browser_snapshot', {
    title: 'Snapshot the page',
    description: 'Accessibility snapshot of the current page (Playwright AI format, child frames inline). Each element you can act on carries a ref: [ref=e12]. Use it in browser_run_code as page.getByRef("e12") (or page.locator("aria-ref=e12")). Refs stay valid while the element exists; after the page changes, take a new snapshot. Same as `await page.ariaSnapshot()`.',
    inputSchema: lenient({
      target: z.string().optional().describe('scope to one element: a ref (e12), a CSS selector or a Playwright locator string such as getByRole(\'main\')'),
      depth: z.number().int().min(1).optional().describe('limit the tree depth'),
      max_chars: z.number().int().min(1000).max(200_000).default(40_000),
    }),
    annotations: { readOnlyHint: true },
  }, async ({ target, depth, max_chars }) => run(() => inTurn(async running => {
    if (!state.current) throw new ActionError('no_page', 'There is no current page in this session.', 'Open one with browser_run_code `await page.goto(url)`, or browser_tabs {action:"select"} a tab (the user\'s own tabs are listed by browser_tabs {action:"list"}).');
    const snapshot = target
      ? await host('query', { page: state.current, target: { selector: locatorString(target) }, op: 'ariaSnapshot', depth, timeout: 5000 }) as { value: string }
      : await host('snapshot', { page: state.current, depth }) as { value: string };
    return { content: [text(clip(`${await pageSection()}${stillRunning(running)}\n\n### Snapshot\n\`\`\`yaml\n${snapshot.value}\n\`\`\``, max_chars))] };
  }, true)));

  server.registerTool('browser_tabs', {
    title: 'Pages and tabs',
    description: 'This session\'s pages and the user\'s own open tabs. list: both. new: open a page (url optional); it becomes current. select: make page `index` current, or borrow the user\'s tab `tabId` (it then belongs to this session until released). close: close page `index` (default: current). release: give page `index` back to the user, left open. finish: end the task — pages you opened close and borrowed tabs return to the user, except those in keep ([{index, as:"deliverable"|"handoff"}]).',
    inputSchema: lenient({
      action: z.enum(['list', 'new', 'select', 'close', 'release', 'finish']),
      index: z.number().int().min(0).optional().describe('a page index from list'),
      tabId: z.number().int().positive().optional().describe('a user tab id from list (select borrows it)'),
      url: z.string().optional().describe('new: the URL to open'),
      query: z.string().optional().describe('list: only tabs whose URL or title contains this'),
      keep: z.array(z.object({ index: z.number().int().min(0), as: z.enum(['deliverable', 'handoff']).default('deliverable') })).optional().describe('finish: pages to leave open (deliverable: for the user; handoff: for your next turn)'),
    }),
    annotations: { openWorldHint: true },
  }, async ({ action, index, tabId, url, query, keep }) => run(() => inTurn(async running => {
    const open = await pages();
    const byIndex = (i: number | undefined) => {
      const id = i === undefined ? state.current : open[i]?.id;
      if (!id) throw new ActionError('invalid_args', i === undefined ? 'There is no current page.' : `No page at index ${i}.`, 'Call browser_tabs {action:"list"}.');
      return id;
    };
    if (action === 'new') { await host('newPage', { url }); return { content: [text(await pageSection())] }; }
    if (action === 'select') {
      if (tabId !== undefined) await host('claim', { tabId });
      else state.current = byIndex(index);
      return { content: [text(await pageSection())] };
    }
    if (action === 'close') { await host('close', { page: byIndex(index) }); return { content: [text(`Closed.\n\n${await pageSection()}`)] }; }
    if (action === 'release') { await host('release', { page: byIndex(index) }); return { content: [text(`Released to the user (left open).\n\n${await pageSection()}`)] }; }
    if (action === 'finish') {
      const result = await host('finish', { keep: (keep ?? []).map(k => ({ page: byIndex(k.index), as: k.as })) });
      return { content: [text(`### Finished\n${yamlish(result)}`)] };
    }
    const mine = open.map((t, i) => `- ${i}:${t.id === state.current ? ' [current]' : ''} ${t.title ?? ''} — ${t.url ?? ''}`);
    let theirs: string[] = [];
    try {
      const tabs = await host('userTabs', { query, limit: 50 }) as Array<{ tabId: number; title?: string; url?: string; active?: boolean; visible?: boolean; pinned?: boolean; origin?: string; kind?: string; space?: string }>;
      theirs = tabs.map(t => `- tabId ${t.tabId}:${t.active ? ' [active]' : t.visible ? ' [visible]' : ''}${t.pinned ? ' [pinned]' : ''}${t.origin === 'agent' ? ' [left by an agent]' : ''} ${t.title ?? ''} — ${t.url ?? ''}${t.kind && t.kind !== 'tab' ? ` (${t.kind})` : ''}${t.space ? ` [${t.space}]` : ''}`);
    } catch (error) { theirs = [`- (unavailable: ${(error as Error).message})`]; }
    return { content: [text(`### This session's pages\n${mine.join('\n') || '- (none)'}${stillRunning(running)}\n\n### The user's open tabs (browser_tabs {action:"select", tabId} borrows one)\n${theirs.join('\n') || '- (none)'}`)] };
  }, action === 'list')));

  server.registerTool('browser_docs', {
    title: 'Read the docs',
    description: 'No topic: the guide (what differs from Playwright) and the topic list. topic "api": every supported Playwright member and the BrowserMCP objects. topic "status": browser connection, sessions (connected, busy, tabs held: counts over every client) and the JavaScript state of this session.',
    inputSchema: lenient({ topic: z.string().optional(), member: z.string().optional().describe('with topic "api": one class or member, e.g. Locator or Page.goto') }),
    annotations: { readOnlyHint: true },
  }, async ({ topic, member }) => run(async () => {
    if (topic === 'status') return ok({ ...rt.doctor(), javascript: state.js?.status() ?? { state: 'idle', generation: 0, pendingCalls: 0 } });
    // The guide answers to the skill's name too: models that saw the skill ask for it by name.
    const name = topic === 'api' ? 'api-reference' : topic && ['browser', 'guide', 'skill', 'SKILL.md'].includes(topic) ? undefined : topic;
    if (!name) return ok(`${guide(docCtx())}\n\n## Topics (browser_docs {topic})\n${topics(docCtx()).map(d => `- ${d.name === 'api-reference' ? 'api' : d.name}${d.description ? ': ' + d.description : ''}`).join('\n')}\n- status: browser connection, sessions (connected, busy, tabs held) and JavaScript session state`);
    if (member && name !== 'api-reference') throw new ActionError('invalid_args', 'member is supported only with topic "api".');
    const d = readDocForContext(name, docCtx(), member);
    if (!d) throw new ActionError('unknown_doc', `no topic "${topic}"`, 'Call browser_docs without a topic to see the topics.');
    return ok(d);
  }, 'browser_docs'));

  // The skill's files follow the browser's features; tell clients the resources changed so they fetch it again.
  const onFeaturesChanged = (): void => { if (server.isConnected()) server.sendResourceListChanged(); };
  rt.on('features-changed', onFeaturesChanged);
  const onLog = (msg: string): void => { if (server.isConnected()) void server.sendLoggingMessage({ level: 'info', logger: 'browsermcp', data: redactValue(msg, rt.allSecrets()) }).catch(() => {}); };
  rt.on('log', onLog);
  const onBrowserEvent = (e: { kind: string; session?: string }): void => {
    if (!server.isConnected()) return;
    if (e.session && e.session !== `mcp:${sessionId}`) return;
    // tabs are not exposed as a resource, so tab events don't change any resource list — just relay them on the browser log channel.
    void server.sendLoggingMessage({ level: 'info', logger: 'browser', data: redactValue(e, rt.allSecrets()) }).catch(() => {});
  };
  rt.on('browser-event', onBrowserEvent);

  return {
    server, api,
    close: async () => { rt.off('features-changed', onFeaturesChanged); rt.off('log', onLog); rt.off('browser-event', onBrowserEvent); await rt.closeSession(sessionId); },
  };
}

/** A result value as text: strings as they are (a snapshot keeps its lines), everything else as compact JSON. */
function formatValue(value: unknown): string {
  if (value === undefined || value === null) return String(value ?? 'undefined');
  if (typeof value === 'string') return value;
  return safeStringify(value, 1_000_000);
}
/** Plain structures as short YAML-like lines (the sections the agent reads after each call). */
function yamlish(value: unknown, indent = ''): string {
  if (value === null || value === undefined) return `${indent}null`;
  if (typeof value !== 'object') return `${indent}${String(value)}`;
  if (Array.isArray(value)) return value.map(v => v && typeof v === 'object' ? `${indent}- ${yamlish(v, indent + '  ').trimStart()}` : `${indent}- ${String(v)}`).join('\n');
  return Object.entries(value as Record<string, unknown>).map(([k, v]) => v && typeof v === 'object' ? `${indent}${k}:\n${yamlish(v, indent + '  ')}` : `${indent}${k}: ${String(v)}`).join('\n');
}
function clip(textValue: string, max: number): string {
  return textValue.length <= max ? textValue : `${textValue.slice(0, max)}\n…(truncated ${textValue.length - max} chars: return a smaller slice, or snapshot a narrower locator)`;
}
/** A snapshot target given as text: a ref, a Playwright locator string or a selector. */
function locatorString(target: string): string {
  const t = target.trim();
  const ref = /^\[?(?:aria-)?ref=((?:f\d+)?e\d+)\]?$/.exec(t)?.[1] ?? (/^(?:f\d+)?e\d+$/.test(t) ? t : undefined);
  if (ref) return `aria-ref=${ref}`;
  const role = /^getByRole\(\s*['"]([\w-]+)['"]\s*(?:,\s*\{\s*name:\s*['"](.*)['"]\s*\}\s*)?\)$/.exec(t);
  if (role) return `internal:role=${role[1]}${role[2] !== undefined ? `[name=${JSON.stringify(role[2])}i]` : ''}`;
  return t;
}
