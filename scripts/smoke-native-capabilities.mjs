// MCP over local IPC → REPL worker → real framed bridge → extension dispatcher → isolated Chromium.
// Only the native port bootstrap is replaced; no user profile or host registration is changed.
import assert from 'node:assert/strict';
import { mkdtemp, cp, rm, readdir } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/client';
import { ExtensionBridge } from '../dist/src/host/bridge.js';
import { NativeChannel, FrameDecoder, encodeFrame } from '../dist/src/host/native-messaging.js';
import { Runtime } from '../dist/src/runtime/runtime.js';
import { startIpcServer } from '../dist/src/host/ipc.js';
import { connectSocket, probeSocket, attachSocket } from '../dist/src/host/socket.js';
import { PROTOCOL_REVISION } from '../dist/src/protocol.js';

/** browser_run_code result: markdown text ("### Result\n<value>" or "### Error\n<message>…(code: X)") plus _meta['browsermcp/result']. */
function runResult(r) {
  const text = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  const section = name => new RegExp(`^### ${name}\\n([\\s\\S]*?)(?=\\n\\n### |$(?![\\s\\S]))`, 'm').exec(text)?.[1];
  const raw = section('Result');
  let value = raw;
  if (raw !== undefined) { try { value = JSON.parse(raw); } catch { /* a string result stays raw */ } }
  const errorText = section('Error');
  const meta = r._meta?.['browsermcp/result'];
  const error = errorText === undefined ? meta?.error : { code: /\(code: ([\w-]+)\)/.exec(errorText)?.[1] ?? meta?.error?.code, message: errorText.split(/\n\nHint: |\n\(code: /)[0] };
  return { text, value, error, isError: Boolean(r.isError), meta };
}

const scratch = await mkdtemp(join(tmpdir(), 'browsermcp-native-smoke-'));
const ext = join(scratch, 'extension');
await cp('extension/dist', ext, { recursive: true });
await build({ entryPoints: ['extension/src/background.ts'], bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', outfile: join(ext, 'background.js'),
  plugins: [{ name: 'isolated-native-port', setup(b) {
    b.onLoad({ filter: /extension\/src\/native\.ts$/ }, () => ({ contents: `
      export class NativeHost {
        constructor(handler) { globalThis.__command = handler; globalThis.__events = []; }
        connect() { return true; }
        event(event) { globalThis.__events.push(event); }
      }`, loader: 'js' }));
  } }],
});
const fixture = createServer((req, res) => {
  if (req.url === '/file') { res.setHeader('content-disposition', 'attachment; filename="browsermcp-smoke.txt"'); res.end('download fixture'); return; }
  res.setHeader('content-type', 'text/html');
  if (req.url === '/denied') res.statusCode = 403;
  res.end(`<!doctype html><title>Native smoke</title><h1>Ready</h1><button onclick="document.querySelector('h1').textContent='Done'">Continue</button><script>window.mainWorldMarker=42</script>`);
});
await new Promise(r => fixture.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${fixture.address().port}/`;
let context, client, session, channel;
try {
  let executablePath = process.env.BROWSERMCP_SMOKE_CHROME ?? process.env.BROWSERMCP_TEST_CHROMIUM;
  if (!executablePath && process.platform === 'darwin') {
    const cache = join(homedir(), 'Library/Caches/ms-playwright');
    const revisions = (await readdir(cache)).filter(p => /^chromium-\d+$/.test(p)).sort().reverse();
    executablePath = join(cache, revisions[0], 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
  }
  // BROWSERMCP_TEST_HEADLESS=1: full Chromium in --headless=new (Playwright's headless shell has no extensions on Linux).
  const newHeadless = process.env.BROWSERMCP_TEST_HEADLESS === '1';
  context = await chromium.launchPersistentContext(join(scratch, 'profile'), { executablePath, headless: !newHeadless,
    args: [...(newHeadless ? ['--headless=new'] : []), `--disable-extensions-except=${ext}`, `--load-extension=${ext}`], acceptDownloads: true });
  await context.pages()[0].goto(url);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(() => { if (!globalThis.__command) throw new Error('Extension dispatcher not initialized'); });
  const incoming = new PassThrough(), outgoing = new PassThrough();
  channel = new NativeChannel(incoming, outgoing);
  const decoder = new FrameDecoder();
  const streamIds = [];
  outgoing.on('data', bytes => { for (const message of decoder.push(bytes)) {
    if (message.type !== 'command') continue;
    void worker.evaluate(async command => {
      const result = await globalThis.__command(command);
      return { result, events: globalThis.__events.splice(0) };
    }, message.command).then(({ result, events }) => {
      if (message.command.action === 'stream-watch' && result.ok) streamIds.push(result.data.id);
      for (const event of events) incoming.write(encodeFrame({ type: 'event', event }));
      incoming.write(encodeFrame({ type: 'result', result }));
    }).catch(error => incoming.write(encodeFrame({ type: 'result', result: { id: message.command.id, ok: false, error: String(error) } })));
  } });
  const bridge = new ExtensionBridge(channel);
  incoming.write(encodeFrame({ type: 'hello', browserId: 'native-smoke-browser', extensionVersion: 'smoke', protocolRevision: PROTOCOL_REVISION,
    features: ['chrome-api', 'streams', 'extension-logs', 'page-evaluate', 'cdp', 'console', 'frames', 'network', 'dialogs'] }));
  const runtime = new Runtime({ bridge });
  session = await startIpcServer(runtime, { version: 'native-smoke', probe: async () => ({ browserId: bridge.browserId, extensionResponsive: await bridge.probe() }) });
  const ct = await connectSocket(session.endpoint);
  client = new Client({ name: 'native-smoke', version: '1' }, { capabilities: {} });
  await probeSocket(ct);
  attachSocket(ct);
  await client.connect(ct);
  const tool = async (name, args = {}, failure = false) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content.filter(v => v.type === 'text').map(v => v.text).join('\n');
    assert.equal(Boolean(r.isError), failure, `${name}: ${text}`);
    return text;
  };
  /** browser_run_code: the parsed result (value / error / changes), asserting success or failure. */
  const run = async (code, failure = false, args = {}) => {
    const r = runResult(await client.callTool({ name: 'browser_run_code', arguments: { code, ...args } }));
    assert.equal(r.isError, failure, `browser_run_code: ${code}\n${r.text}`);
    return r;
  };
  const js = async (code, failure = false) => { const r = await run(code, failure); return failure ? r.error : r.value; };
  // Tab ownership (agent vs user) is not part of the agent API; read it from the extension's session tab list.
  const sessionTabs = async () => (await bridge.send('tabs', { op: 'list', session: `mcp:${[...runtime.sessions.keys()][0]}` })).data;
  const before = await worker.evaluate(() => chrome.tabs.query({}));
  const attachedBefore = await worker.evaluate(() => chrome.debugger.getTargets().then(ts => ts.filter(t => t.attached).map(t => t.id).sort()));
  assert.equal((await js('let nativeTabs = await chrome.call("tabs.query", [{}]); nativeTabs.length')), before.length);
  assert.deepEqual(await worker.evaluate(() => chrome.debugger.getTargets().then(ts => ts.filter(t => t.attached).map(t => t.id).sort())), attachedBefore);
  assert.equal((await worker.evaluate(() => chrome.tabs.query({}))).length, before.length);
  assert.equal(await js('context.pages().length'), 0);
  assert((await tool('browser_docs', { topic: 'api', member: 'chrome.watch' })).includes('capacity'));
  assert((await tool('browser_docs', { topic: 'api', member: 'chrome' })).includes('describe'));
  assert.equal((await js('await chrome.describe("tabs.query")')).available, true);
  assert.equal((await js('await chrome.describe("bookmarks.getTree")')).available, false);
  await js(`let tabEvents = await chrome.watch('tabs.onCreated'); let created = await chrome.call('tabs.create', [{url:${JSON.stringify(url)},active:false}]); created.id`);
  assert((await js('await tabEvents.read()')).entries.some(e => e.args[0].id));
  // A tab the agent created through chrome.* joins this session as one of its pages.
  const createdId = await js('created.id');
  assert.equal((await sessionTabs()).find(t => t.tabId === createdId)?.origin, 'agent');
  assert.equal(await js('let tab = context.pages().find(p => p._id === String(created.id)); context.pages().length'), 1);
  await js("await expect(tab.getByText('Ready')).toBeVisible()");
  assert.equal(await js('await tab.evaluate(({add}) => window.mainWorldMarker + add, {add:8})'), 50);
  await js("await tab.evaluate(() => { document.querySelector('h1').textContent = 'Changed'; }); await expect(tab.getByText('Changed')).toBeVisible()");
  assert.equal(await js('await tab.evaluate("window.statementValue = 9; window.statementValue")'), 9);
  assert.equal((await js('await tab.evaluate(() => 1n)', true)).code, 'result_not_serializable');
  await js('let cdp = await context.newCDPSession(tab);');
  const tree = await js('await cdp.send("DOM.getDocument", {})');
  assert(tree.root.nodeId);
  const evaluated = await js('await cdp.send("Runtime.evaluate", {expression:"6*7",returnByValue:true})');
  assert.equal(evaluated.result.value, 42);
  assert.equal((await js('await cdp.send("Runtime.disable", {})', true)).code, 'runtime_state_conflict');
  await js('await tab.evaluate(() => { console.warn("one"); console.warn("two"); console.error("three"); });');
  const logs = await js('(await tab.consoleMessages()).map(m => ({type: m.type(), text: m.text()}))');
  assert(logs.some(m => m.type === 'error' && m.text === 'three'), JSON.stringify(logs));
  assert(logs.some(m => m.type === 'warning' && m.text === 'one'), JSON.stringify(logs));
  // Target parameters named sessionId/targetUrl must not be silently removed from native CDP calls.
  const invalid = await js('await cdp.send("DoesNotExist.test", {sessionId:"native",targetUrl:"keep"})', true);
  assert(invalid.message.includes('DoesNotExist'), JSON.stringify(invalid));
  // A page script which starts then outlives its call's timeout executes once, and is not cancelled. The timeout
  // stops the JavaScript session (its variables are gone), so the page is looked up again afterwards.
  await js('await tab.evaluate(() => { window.executions = 0; })');
  const timedOut = await run('await tab.evaluate(async () => { window.executions++; await new Promise(r=>setTimeout(r,250)); window.completed=true; })', true, { timeout_ms: 30 });
  assert.equal(timedOut.error?.code, 'command_outcome_unknown', timedOut.text);
  for (let i = 0; i < 100; i++) { if (JSON.parse(await tool('browser_docs', { topic: 'status' })).javascript.state === 'idle') break; await new Promise(r => setTimeout(r, 20)); }
  await new Promise(r => setTimeout(r, 350));
  assert.deepEqual(await js(`let tab = context.pages().find(p => p._id === ${JSON.stringify(String(createdId))}); await tab.evaluate(() => ({n:window.executions,done:window.completed}))`), {n:1,done:true});
  // Existing user tabs keep their origin even when moved by a native API call.
  const userId = before[0].id;
  await js(`let borrowed = await user.claim({tabId:${userId}}); await chrome.call('windows.create',[{tabId:${userId},focused:false}]);`);
  assert.equal((await sessionTabs()).find(t => t.tabId === userId).origin, 'user');
  assert.equal(await js(`await borrowed.evaluate(async url => { const opened = window.open(url); await new Promise(r=>setTimeout(r,100)); return Boolean(opened); }, ${JSON.stringify(url)})`), true);
  const popupTab = (await sessionTabs()).find(t => t.tabId !== createdId && t.tabId !== userId);
  assert.equal(popupTab?.origin, 'agent', 'Script popup was not attributed');
  await js(`await chrome.call('tabs.remove',[${popupTab.tabId}]);`);
  assert.equal(await tool('browser_run_code', { code: '', reset: true }), 'JavaScript session reset.');
  for (let i = 0; i < 100; i++) { if (JSON.parse(await tool('browser_docs', { topic: 'status' })).javascript.state === 'idle') break; await new Promise(r => setTimeout(r, 20)); }
  assert.equal(await js('typeof tabEvents'), 'undefined');
  for (const streamId of streamIds) {
    const read = await bridge.send('stream-read', {session:`mcp:${[...runtime.sessions.keys()][0]}`, streamId});
    assert.equal(read.data.closed, true);
    assert.equal(read.data.reset, true);
  }
  assert.equal(await js('context.pages().length'), 2);
  await js(`let win = await chrome.call('windows.create',[{url:[${JSON.stringify(url)},${JSON.stringify(url)}],focused:false}]);
    let duplicate = await chrome.call('tabs.duplicate',[win.tabs[0].id]); duplicate.id`);
  await js(`let closing = context.pages().find(p => p._id === String(duplicate.id));
    await chrome.call('tabs.remove',[[duplicate.id]]);`);
  // The next call's prelude sees the tab gone: the Page reports closed, as in Playwright.
  assert.equal((await js('await closing.evaluate("1")', true)).code, 'page_closed');
  assert.equal(await js('context.pages().length'), 4);
  const kept = await js(`let kept = await chrome.call('tabs.create',[{url:${JSON.stringify(url)},active:false}]);
    await chrome.call('tabs.update',[kept.id,{muted:true}]);
    let group = await chrome.call('tabs.group',[{tabIds:[kept.id]}]);
    ({id:kept.id,group})`);
  const finalized = await js(`await session.finish({keep:[{page:String(kept.id), as:'deliverable'}]})`);
  assert.equal(finalized.failed, undefined, JSON.stringify(finalized));
  assert.equal(finalized.closed, 3, JSON.stringify(finalized));
  const keptNative = await worker.evaluate(id => chrome.tabs.get(id), kept.id);
  assert.equal(keptNative.groupId, kept.group);
  assert.equal(keptNative.mutedInfo.muted, true);
  assert(await worker.evaluate(id => chrome.tabs.get(id), userId));
  // Failed native mutations must not change cleanup; successful organization survives it.
  const groupRef = await js('await chrome.describe("tabGroups.update")');
  assert.equal(groupRef.parameters.groupId, undefined);
  assert.equal(groupRef.resultFields['title?'], 'string');
  // Each call reports (in _meta) the tabs it opened or closed and HTTP failures of their documents.
  const probe = await run(`let probe = await context.newPage(); await probe.goto(${JSON.stringify(url + 'denied')}); probe.url()`);
  const probeTab = probe.meta?.changes?.opened?.[0]?.tab;
  assert.equal(probe.meta?.changes?.opened?.length, 1, probe.text);
  assert.deepEqual(probe.meta?.changes?.issues?.map(i => `${i.tab}:${i.code}:${i.status}`), [`${probeTab}:blocked:403`], JSON.stringify(probe.meta));
  assert.match(probe.text, /### Changes\nopened:\n\s*- http:\/\/127\.0\.0\.1:\d+\/denied/);
  const closing = await run('await probe.close(); 1');
  assert.deepEqual(closing.meta?.changes?.closed, [probeTab], JSON.stringify(closing.meta));
  assert.equal((await run('1')).meta?.changes, undefined, 'a call without side effects reports no changes');
  const tabIdOf = (variable, query) => `let ${variable} = (await chrome.call('tabs.query',[{}])).find(t => t.url === ${JSON.stringify(url + query)}).id;`;
  await js(`let temporary = await context.newPage(); await temporary.goto(${JSON.stringify(url + '?temporary')});
    ${tabIdOf('temporaryId', '?temporary')}
    let temporaryGroup = (await chrome.call('tabs.get',[temporaryId])).groupId;`);
  assert.equal((await js("await chrome.call('tabGroups.update',[temporaryGroup,{color:'invalid'}])", true)).code, 'chrome_api_error');
  assert.equal((await js("await chrome.call('tabs.update',[temporaryId,{muted:'invalid'}])", true)).code, 'chrome_api_error');
  await js("await session.name('Still temporary')");
  assert.equal(await js("(await chrome.call('tabGroups.get',[temporaryGroup])).title"), 'Still temporary');
  const temporaryId = await js('temporaryId');
  await js("await chrome.call('tabs.update',[temporaryId,{pinned:true}]); await session.release(temporary)");
  const released = await worker.evaluate(id => chrome.tabs.get(id), temporaryId);
  assert.equal(released.groupId, -1);
  assert.equal(released.mutedInfo.muted, false);
  assert.equal(released.pinned, true);
  await js(`let arranged = await context.newPage(); await arranged.goto(${JSON.stringify(url + '?arranged')});
    ${tabIdOf('arrangedId', '?arranged')}
    let arrangedGroup = (await chrome.call('tabs.get',[arrangedId])).groupId;
    await chrome.call('tabGroups.update',[arrangedGroup,{title:'User research',color:'blue'}]);
    await session.name('Next task');
    let next = await context.newPage(); await next.goto(${JSON.stringify(url + '?next')});
    ${tabIdOf('nextId', '?next')}`);
  assert.equal(await js("(await chrome.call('tabGroups.get',[arrangedGroup])).title"), 'User research');
  assert.notEqual(await js("(await chrome.call('tabs.get',[nextId])).groupId"), await js('arrangedGroup'));
  const arranged = await js('({id:arrangedId,group:arrangedGroup})');
  await js("await chrome.call('tabs.update',[nextId,{muted:true}])");
  const nextId = await js('nextId');
  await js("await session.finish({keep:[{page:arranged,as:'deliverable'},{page:next,as:'deliverable'}]})");
  const mutedDeliverable = await worker.evaluate(id => chrome.tabs.get(id), nextId);
  assert.equal(mutedDeliverable.mutedInfo.muted, true);
  assert.equal(mutedDeliverable.groupId, -1);
  const arrangedNative = await worker.evaluate(id => chrome.tabs.get(id), arranged.id);
  assert.equal(arrangedNative.groupId, arranged.group);
  assert.equal(arrangedNative.mutedInfo.muted, false);
  console.log('Passed: group descriptions, failed mutation cleanup, explicit group ownership and deliverable layout.');
  console.log('Passed: real Chrome query/create/ownership, MCP docs, REPL page evaluation, CDP, event capture, console messages, timeout without replay, reset and finish.');
} finally {
  await session?.close(); await client?.close(); channel?.close();
  await context?.close(); await new Promise(r => fixture.close(r));
  await rm(scratch, { recursive: true, force: true });
}
