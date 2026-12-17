// Real Chromium + chrome.debugger + production frame/page/action code, in a throwaway extension/profile.
// Only the native transport is replaced with a worker call; no installed browser or native host is touched.
// Run after npm run build. Set BROWSERMCP_TEST_CHROMIUM if the Playwright browser is installed elsewhere,
// BROWSERMCP_TEST_HEADLESS=1 on a machine without a display.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServer } from '../dist/src/mcp/server.js';
import { chromium } from 'playwright-core';
import { Tab } from '../dist/src/api/tab.js';
import { Runtime } from '../dist/src/runtime/runtime.js';
import { createExtensionPage } from '../dist/src/backends/extension-page.js';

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

const directory = await mkdtemp(join(tmpdir(), 'browsermcp-observation-'));
const longText = 'Business detail '.repeat(40) + 'END-OF-DETAIL';
const longUrl = 'https://example.test/details?q=' + 'x'.repeat(300) + '&end=complete';
let port;
const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  if (req.url === '/child') return res.end(`<button onclick="this.textContent='Frame done'">Frame action</button><input id="field" placeholder="Cost center" value="initial"><iframe id="nested" src="http://127.0.0.1:${port}/nested"></iframe><script>document.querySelector('input').value='live-value'</script>`);
  if (req.url === '/nested') return res.end('<button onclick="this.textContent=\'Nested done\'">Nested action</button>');
  res.end(`<!doctype html><title>Observation fixture</title>
    <button title="${longText}">Main action</button><a href="${longUrl}">${longText}</a>
    <div id="custom" tabindex="0" title="Internal workflow" onclick="this.textContent='Custom done'">Custom control</div>
    <input type="checkbox" id="flag"><div id="shadow"></div>
    <iframe id="outer" name="billing" src="http://localhost:${port}/child"></iframe>
    <div style="height:1200px"></div><iframe id="offscreen" src="/nested"></iframe>
    <script>
      document.querySelector('#flag').checked=true;
      document.querySelector('#shadow').attachShadow({mode:'open'}).innerHTML=\`<p>Shadow article content</p><input placeholder="Shadow field" value="shadow-live"><button onclick="this.textContent=\'Shadow done\'">Shadow action</button><iframe id="shadow-frame" src="/nested"></iframe>\`;
    </script>`);
});
let context;
let mcp;
let client;
try {
  await new Promise(resolve => fixture.listen(0, resolve));
  port = fixture.address().port;
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Observation smoke', version: '1.0', permissions: ['debugger', 'tabs', 'webNavigation', 'downloads'], host_permissions: ['<all_urls>'], background: { service_worker: 'worker.js', type: 'module' } }));
  await copyFile('extension/dist/page.js', join(directory, 'page.js'));
  await build({ stdin: { resolveDir: resolve('.'), contents: `
    import * as cdp from './extension/src/cdp.ts';
    import { registerFrameTracking, evaluateInWorld, evaluateMain } from './extension/src/world.ts';
    import { routeFrames } from './extension/src/frames.ts';
    import { frameSteps } from './src/shared/engine.ts';
    import { performAct } from './extension/src/act.ts';
    cdp.registerListeners(); registerFrameTracking();
    globalThis.testFrames = cdp.listFrames;
    globalThis.runCommand = async ({action, params, tabId}) => {
      if (action === 'act') return {data: await performAct(tabId, params.act, {aggressive:false})};
      // The session's tab list (browser_run_code's \`page\` and context.pages() come from it): just the fixture tab.
      if (action === 'tabs') { const t = await chrome.tabs.get(tabId); return {data:[{tabId, page:String(tabId), url:t.url, title:t.title, active:true, selected:true, origin:'user', state:'active'}]}; }
      if (action !== 'exec') throw new Error('Unexpected command: ' + action);
      const route = await routeFrames(tabId, frameSteps(params.frame), false);
      const data = params.world === 'engine'
        ? await evaluateInWorld(tabId, route?.frameId ?? null, params.code, false, params.timeoutMs)
        : await evaluateMain(tabId, route?.frameId ?? null, params.code, false, params.timeoutMs);
      return {data};
    };
  ` }, bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', outfile: join(directory, 'worker.js') });
  context = await chromium.launchPersistentContext(join(directory, 'profile'), {
    ...(process.env.BROWSERMCP_TEST_CHROMIUM && { executablePath: process.env.BROWSERMCP_TEST_CHROMIUM }),
    // BROWSERMCP_TEST_HEADLESS=1 runs without a display (--headless=new keeps extensions).
    headless: false, args: [...(process.env.BROWSERMCP_TEST_HEADLESS === '1' ? ['--headless=new'] : []), `--disable-extensions-except=${directory}`, `--load-extension=${directory}`, '--site-per-process'], viewport: { width: 1200, height: 900 },
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const page = await context.newPage();
  await page.bringToFront();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => document.querySelector('#shadow')?.shadowRoot?.querySelector('button'));
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url).id, page.url());
  const bridge = { extensionFeatures: ['frame-evaluate'], send: async (action, params) => {
    // Like the native bridge, preserve structured errors across the worker transport.
    const result = await worker.evaluate(async command => {
      try { return await globalThis.runCommand(command); }
      catch (e) { return {error:{message:e.message, code:e.code, hint:e.hint}}; }
    }, {action, params, tabId});
    if (result.error) throw Object.assign(new Error(result.error.message), result.error);
    return result;
  } };
  const transport = await createExtensionPage(bridge, { session: 'observation-smoke', page: String(tabId) });
  const rt = new Runtime();
  const tab = new Tab(String(tabId), { rt, sessionId: 'observation-smoke', state: rt.session('observation-smoke') }, transport);

  rt.pageFor = async () => transport;
  rt.getBrowserPage = async () => transport;
  // The fixture tab is this MCP session's current page.
  rt.session('observation-smoke').current = String(tabId);
  mcp = createMcpServer(rt, 'observation-smoke');
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({name:'observation-smoke', version:'1'}, {capabilities:{}});
  await mcp.server.connect(serverTransport);
  await client.connect(clientTransport);
  const js = async (code, args = {}) => runResult(await client.callTool({name:'browser_run_code', arguments:{code, ...args}}));
  const snapshotTool = async (args = {}) => {
    const response = await client.callTool({name:'browser_snapshot', arguments:args});
    assert(!response.isError, JSON.stringify(response));
    return response.content.map(item => item.text ?? '').join('\n');
  };
  const opening = await js('await page.ariaSnapshot()');
  assert(!opening.isError && opening.value.includes('Main action'), opening.text);

  // Page-owned MutationObservers must not see automation marker writes, even transient ones.
  const uploadFile = join(directory, 'upload.txt');
  await writeFile(uploadFile, 'marker-free upload');
  for (const frame of page.frames()) {
    await frame.evaluate(() => {
      const input = document.createElement('input'); input.type = 'file'; input.id = 'upload'; input.hidden = true;
      document.body.append(input);
      const shadow = document.querySelector('#shadow')?.shadowRoot;
      if (shadow) { const clone = input.cloneNode(); clone.id = 'shadow-upload'; shadow.append(clone); }
      window.markerMutations = [];
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type === 'attributes') window.markerMutations.push(record.attributeName);
          if (record.type === 'childList') for (const node of record.addedNodes) {
            if (node.nodeType === 1) window.markerMutations.push('added:' + node.nodeName);
          }
        }
      });
      observer.observe(document.documentElement, {subtree:true, attributes:true, childList:true});
      if (shadow) observer.observe(shadow, {subtree:true, attributes:true, childList:true});
    });
  }
  assert.equal(rt.cursorEnabled, false);

  const observed = await tab.observe();
  assert(observed.state.includes('END-OF-DETAIL'), 'ARIA must not irreversibly clip long names');
  assert(observed.state.includes('&end=complete'), 'ARIA must retain full URLs');
  assert(observed.framesComplete, JSON.stringify(observed.frames));
  const child = observed.frames.find(frame => frame.owner.id === 'outer');
  const nested = observed.frames.find(frame => frame.frame.length === 2 && frame.state?.includes('Nested action'));
  assert(child?.state.includes('Frame action') && nested, 'Cross-origin and nested frames must be observed');
  assert(observed.frames.some(frame => frame.owner.id === 'shadow-frame'), 'Frame owners in shadow roots must route');
  assert.equal(await page.evaluate(() => scrollY), 0, 'Observation must not scroll to offscreen frames');
  assert((await worker.evaluate(tabId => globalThis.testFrames(tabId), tabId)).some(f => f.oopif), 'Fixture must exercise a real OOPIF');
  for (const target of [
    {selector:'#upload'}, {selector:'#shadow-upload'},
    {selector:'#upload', frame:child.frame}, {selector:'#upload', frame:nested.frame},
  ]) {
    const result = await tab.act({action:'upload', target, files:[uploadFile], settleMs:0});
    assert.equal(result.controlState, 'verified', JSON.stringify(result));
    assert.equal(result.files, 1);
  }
  await tab.act({action:'fill', target:{selector:'input[placeholder="Shadow field"]'}, value:'edited shadow value', settleMs:0});
  assert.equal(await page.evaluate(() => document.querySelector('#shadow').shadowRoot.querySelector('input').value), 'edited shadow value');
  await tab.act({action:'fill', target:{selector:'input[placeholder="Shadow field"]'}, value:'shadow-live', settleMs:0});
  await tab.act({action:'click', target:{selector:'button[title]'}, settleMs:0});
  for (const frame of page.frames()) {
    assert.deepEqual(await frame.evaluate(() => window.markerMutations), [], 'Actions/observe must not add DOM nodes or attributes');
  }
  console.log('Passed: marker-free observation, click, shadow fill, uploads in main/shadow/OOPIF/nested frames.');
  console.log('Passed: full ARIA, same-origin/cross-origin/nested/shadow iframe observations, no observation scroll.');

  const dom = await tab.observe({ format: 'dom', includeFrames: false });
  const custom = dom.dom.entries.find(entry => entry.attrs.title === 'Internal workflow');
  const shadow = dom.dom.entries.find(entry => entry.attrs.placeholder === 'Shadow field');
  assert(custom && shadow, 'Independent DOM mode must discover custom and shadow controls');
  assert.equal(dom.dom.entries.find(entry => entry.attrs.id === 'flag').attrs.checked, 'true');
  const clipped = dom.dom.entries.find(entry => entry.tag === 'a');
  assert(clipped.truncated);
  const linkRef = observed.state.match(/link "[^\n]+" \[ref=([^\]]+)\]/)?.[1];
  assert.equal(linkRef, clipped.ref, 'Cursor markers must not bypass stable ARIA ref mapping');
  const exact = await tab.read({ target: { ref: clipped.ref } });
  assert.equal(exact.text, longText);
  assert.equal(exact.attrs.href, longUrl);
  const branch = await tab.observe({ref:clipped.ref, includeFrames:false});
  assert(branch.state.includes('END-OF-DETAIL'), JSON.stringify({clipped, branch, state:observed.state}));
  await assert.rejects(tab.read({target:{selector:'button'}}), error => error.code === 'selector_ambiguous');
  const shadowContainer = (await tab.find({selector:'#shadow'})).entries[0];
  assert.equal((await tab.read({target:{within:shadowContainer.ref, ref:shadow.ref}})).attrs.value, 'shadow-live');
  const paged = await tab.observe({ format: 'dom', limit: 1, includeFrames: false });
  assert.equal(paged.dom.nextStart, 1);
  assert.equal((await tab.observe(paged.dom.next)).dom.start, 1);
  assert((await tab.find({ query: 'Internal workflow' })).entries.some(entry => entry.ref === custom.ref));
  assert((await tab.find({ query: 'shadow-live' })).entries.length);
  assert((await tab.read({ maxChars: 20000 })).text.includes('Shadow article content'));
  console.log('Passed: independent DOM evidence, live state, shadow content, pagination, full exact read and DOM query.');
  const scoped = await tab.observe({target:{selector:'#shadow'}});
  assert(scoped.state.includes('Shadow action') && !scoped.state.includes('Main action'));
  assert(scoped.frames.every(frame => frame.owner.id === 'shadow-frame'));
  assert((await tab.observe({target:{frame:child.frame, role:'button', name:'Frame action'}})).state.includes('Frame action'));
  await assert.rejects(tab.observe({target:{selector:'button'}}), error => error.code === 'selector_ambiguous');


  const field = await tab.find({ frame: child.frame, label: 'Cost center' });
  assert.equal((await tab.read({ target: { ref: field.entries[0].ref } })).attrs.value, 'live-value');
  const buttonRef = child.state.match(/button "Frame action"[^\n]*\[ref=([^\]]+)\]/)[1];
  await tab.act({ action: 'click', target: { ref: buttonRef }, settleMs: 0 });
  assert((await tab.observe({ frame: child.frame })).state.includes('Frame done'));
  await tab.act({ action: 'fill', target: { ref: field.entries[0].ref }, value: 'edited', settleMs: 0 });
  assert.equal((await tab.read({ target: { ref: field.entries[0].ref } })).attrs.value, 'edited');
  const amount = { ref: field.entries[0].ref };
  await tab.expect({target:amount, value:'edited', enabled:true});
  await tab.expect({target:{frame:child.frame, label:'Cost center'}, value:'edited'});
  await tab.expect({target:{selector:'#flag'}, checked:true});
  await assert.rejects(tab.expect({target:amount, value:'wrong'}, {timeoutMs:0}), error => error.code === 'expectation_failed' && error.data?.actual?.value === 'edited');
  await assert.rejects(tab.expect({target:{selector:'button'}}), error => error.code === 'selector_ambiguous');
  console.log('Passed: observed iframe refs reused directly across read/act/expect; strict scoped verification and actual state.');

  await tab.act({ action: 'click', target: { frame: nested.frame, role: 'button', name: 'Nested action' }, settleMs: 0 });
  assert((await tab.observe({ frame: nested.frame })).state.includes('Nested done'));
  const shadowButton = dom.dom.entries.find(entry => entry.text === 'Shadow action');
  await tab.act({ action: 'click', target: { ref: shadowButton.ref }, settleMs: 0 });
  assert.equal((await tab.read({ target: { ref: shadowButton.ref } })).text, 'Shadow done');
  const baseline = await tab.observe();
  const diff = await tab.observe({ since: baseline.snapshotId });
  assert(diff.diff && diff.frames.every(frame => frame.diff), 'Diff each frame in its own ref space');
  await page.evaluate(() => {
    const port = document.createElement('div');
    port.id = 'shadow-scroll';
    port.style.cssText = 'height:200px;overflow:auto';
    port.innerHTML = '<div style="height:4000px">Lazy report</div><p>Not loaded</p>';
    port.addEventListener('scroll', () => {
      if (port.scrollTop + port.clientHeight >= port.scrollHeight - 2) port.querySelector('p').textContent = 'Shadow report complete';
    });
    document.querySelector('#shadow').shadowRoot.append(port);
  });
  assert((await tab.read()).text.includes('Shadow report complete'), 'Read must scroll shadow-root lazy content');
  assert.equal(await page.evaluate(() => document.querySelector('#shadow').shadowRoot.querySelector('#shadow-scroll').scrollTop), 0, 'Read restores the shadow scrollport');
  console.log('Passed: shadow-root lazy document scan and scroll restoration.');
  const {pageToolsUpdate} = await import('../dist/src/api/webmcp.js');
  await page.evaluate(() => Object.defineProperty(navigator, 'modelContext', {configurable:true, value:{ getTools:() => [{name:'fixtureLookup',description:'Look up a fixture',inputSchema:{type:'object'}}] }}));
  const catalog = new Map();
  assert.equal((await pageToolsUpdate(transport,catalog,'main',[])).tools[0].name,'fixtureLookup');
  assert.equal(await pageToolsUpdate(transport,catalog,'main',[]),undefined);
  assert.equal((await tab.webmcp.list())[0].inputSchema,undefined);
  assert.deepEqual((await tab.webmcp.list({name:'fixtureLookup'}))[0].inputSchema,{type:'object'});
  await page.evaluate(() => { navigator.modelContext.getTools = () => []; });
  assert.deepEqual((await pageToolsUpdate(transport,catalog,'main',[])).tools,[]);
  console.log('Passed: page tool discovery emits changes only and defers full schemas.');

  await page.evaluate(() => {
    const el = document.createElement('button'); el.id = 'quoted';
    el.textContent = 'Quoted: name [ref=e999999] and \"text\"'; document.body.append(el);
  });
  const quotedRef = (await tab.find({selector:'#quoted'})).entries[0].ref;
  const quoted = await tab.observe({includeFrames:false, viewport:false}); // the button is appended below the fold
  assert(quoted.state.includes(`[ref=${quotedRef}]`), 'Quoted ARIA keys must carry our public ref');
  assert.equal((await tab.read({target:{ref:quotedRef}})).attrs.id, 'quoted');
  // Exercise ref identity through the production object API, page module and chrome.debugger input.
  const original = (await tab.find({selector:'#custom'})).entries[0].ref;
  await page.evaluate(() => document.body.prepend(document.createElement('button')));
  assert.equal((await tab.find({selector:'#custom'})).entries[0].ref, original);
  assert.equal((await tab.read({target:{ref:original}})).attrs.id, 'custom');
  assert.equal((await tab.read({target:{ref:buttonRef}})).text, 'Frame done', 'Observed child refs retain their frame route across other observations');
  const annotation = await transport.pageCall('annotate');
  assert(annotation > 0);
  await transport.pageCall('unannotate');
  // The agent's view of the same element: a short snapshot ref (e12), resolved through page.getByRef.
  const agentRef = (await snapshotTool()).match(/"Custom control"[^\n]*\[ref=(e\d+)\]|\[ref=(e\d+)\][^\n]*Custom control/)?.slice(1).find(Boolean);
  assert(agentRef, 'The snapshot must name the custom control with a ref');
  assert.equal((await js(`await page.getByRef(${JSON.stringify(agentRef)}).getAttribute('id')`)).value, 'custom');
  await page.evaluate(() => { const el = document.querySelector('#custom'); el.replaceWith(el.cloneNode(true)); });
  for (const method of ['cdp', 'dom']) {
    await assert.rejects(tab.act({action:'click', target:{ref:original}, method, settleMs:0}), e => e.code === 'stale_ref' && /new snapshot/.test(e.hint));
  }
  await assert.rejects(tab.read({target:{ref:original}}), e => e.code === 'stale_ref');
  const stale = await js(`await page.getByRef(${JSON.stringify(agentRef)}).click()`);
  assert.equal(stale.error?.code, 'stale_ref', stale.text);
  assert.match(stale.text, /\n\nHint: \S/, 'A stale ref says how to recover');
  // A capture larger than the old registry cap must keep its earliest refs addressable.
  await page.evaluate(() => {
    const root = document.createElement('div'); root.id = 'many';
    root.innerHTML = Array.from({length:6100}, (_, i) => `<button>Bulk ${i}</button>`).join('');
    document.body.append(root);
  });
  const big = await transport.pageCall('aria', {viewport:false});
  const first = big.match(/button "Bulk 0"[^\n]*\[ref=([^\]]+)\]/)[1];
  assert.equal((await tab.read({target:{ref:first}})).text, 'Bulk 0');
  await page.evaluate(() => document.querySelector('#many').remove());
  // Inject a capture/resolver contract failure. No native ref may escape as a successful observation.
  await bridge.send('exec', {world:'engine', code:`(() => {
    const engine = globalThis.__browsermcpInjected;
    globalThis.savedAriaSnapshot = engine.ariaSnapshot;
    engine.ariaSnapshot = function(...args) { const raw = globalThis.savedAriaSnapshot.apply(this,args); this._lastAriaSnapshotForQuery = undefined; return raw; };
  })()`});
  try {
    await assert.rejects(tab.observe({includeFrames:false}), e => e.code === 'snapshot_ref_unavailable' && /locator/.test(e.hint));
    assert((await tab.observe({format:'dom', includeFrames:false})).dom.entries.length);
  } finally {
    await bridge.send('exec', {world:'engine', code:'(() => { globalThis.__browsermcpInjected.ariaSnapshot = globalThis.savedAriaSnapshot; delete globalThis.savedAriaSnapshot; })()'});
  }
  const beforeReset = (await tab.find({selector:'#custom'})).entries[0].ref;
  await bridge.send('exec', {world:'engine', code:'globalThis.__browsermcpInjected = new Proxy(globalThis.__browsermcpInjected, {})'});
  await assert.rejects(tab.read({target:{ref:beforeReset}}), e => e.code === 'stale_ref');
  const beforeNavigation = (await tab.find({selector:'#custom'})).entries[0].ref;
  await page.reload();
  const afterNavigation = (await tab.find({selector:'#custom'})).entries[0].ref;
  assert.equal(beforeNavigation.split('_')[1], afterNavigation.split('_')[1]);
  assert.notEqual(beforeNavigation, afterNavigation, 'Navigation must not reuse a ref even when local counters match');
  await tab.observe({includeFrames:false});
  await assert.rejects(tab.act({action:'click', target:{ref:beforeNavigation}, settleMs:0}), e => e.code === 'stale_ref');
  console.log('Passed: scoped refs, replacement/navigation/engine reset, annotation, large captures, and explicit mapping-failure recovery.');

  const send = bridge.send;
  let removed = false;
  bridge.send = async (action, params) => {
    const result = await send(action, params);
    if (!removed && action === 'exec' && params.code.includes('.observeFrame(') && !params.frame?.length) {
      removed = true;
      await page.evaluate(() => document.querySelector('#outer').remove());
    }
    return result;
  };
  const partial = await tab.observe();
  assert.equal(partial.framesComplete, false);
  assert(partial.frames.find(frame => frame.owner.id === 'outer').unavailable);
  bridge.send = send;
  console.log('Passed: detached child reports unavailable without losing other observations.');
  await send('exec', {world:'engine', code:'(() => { globalThis.savedObserveFrame = globalThis.__browsermcpPage.observeFrame; delete globalThis.__browsermcpPage.observeFrame; })()'});
  // Simulate the old edge, which accepted exec but ignored the newly added frame field.
  bridge.send = (action, params) => send(action, {...params, frame:undefined});
  try {
    const legacy = await tab.observe();
    assert(legacy.state.includes('Main action') && legacy.warnings.length);
    assert.equal(legacy.framesComplete, false);
    await assert.rejects(tab.observe({format:'dom'}), /updated extension/);
    await assert.rejects(tab.find({frame:['#outer'], selector:'button'}), /updated extension/);
  } finally {
    bridge.send = send;
    await send('exec', {world:'engine', code:'(() => { globalThis.__browsermcpPage.observeFrame = globalThis.savedObserveFrame; delete globalThis.savedObserveFrame; })()'});
  }
  console.log('Passed: old-extension capability simulation keeps core ARIA usable and rejects wrong-frame reads.');
  // Exercise input behavior through the public API and real debugger events, not mocked setters.
  await page.evaluate(() => {
    document.body.innerHTML = `<input id="plain"><input id="masked"><input id="blocked" value="original">
      <input id="reset"><input id="blurred"><input id="limited" maxlength="3">
      <input id="date" type="date"><input id="color" type="color"><select id="choice"><option>A</option><option>B</option></select>
      <div id="editor" contenteditable="true"><b>Rich</b></div><div id="inputs-shadow"></div>`;
    window.inputEvents = [];
    for (const type of ['beforeinput', 'input', 'change', 'keydown']) document.addEventListener(type, event => {
      window.inputEvents.push({id:event.target.id, type, trusted:event.isTrusted});
    });
    document.querySelector('#masked').addEventListener('input', event => { event.target.value = Number(event.target.value.replaceAll(',', '')).toLocaleString('en-US'); });
    document.querySelector('#blocked').addEventListener('beforeinput', event => event.preventDefault());
    document.querySelector('#reset').addEventListener('input', event => requestAnimationFrame(() => { event.target.value = ''; }));
    document.querySelector('#blurred').addEventListener('focus', event => event.target.blur());
    document.querySelector('#inputs-shadow').attachShadow({mode:'open'}).innerHTML = '<input id="shadow-text" value="A"><div id="shadow-editor" contenteditable="true"><b>A</b></div>';
  });
  const input = (action, selector, value) => tab.act({action, target:{selector}, value});
  assert.equal((await input('fill', '#plain', 'Hello 世界')).controlState, 'verified');
  assert.equal((await input('type', '#plain', '!')).actual, 'Hello 世界!');
  assert.equal((await input('fill', '#plain', '')).filled, true);
  for (const [selector, value, actual] of [['#masked', '1234', '1,234'], ['#limited', '1234', '123'], ['#blocked', 'new', 'original'], ['#reset', 'temporary', '']]) {
    const result = await input('fill', selector, value);
    assert.equal(result.delivery, 'dispatched', JSON.stringify(result));
    assert.equal(result.controlState, 'unverified');
    assert.equal(result.filled, false);
    assert.equal(result.actual, actual);
  }
  // An unchanged value ending in the requested text must not count as successful appending.
  assert.equal((await input('type', '#blocked', 'original')).filled, false);
  for (const [selector, value] of [['#date', '2026-10-09'], ['#color', '#123456']]) {
    const result = await input('fill', selector, value);
    assert.equal(result.controlState, 'verified');
    assert.equal(result.method, 'dom');
  }
  assert.equal((await input('select', '#choice', 'B')).controlState, 'verified');
  assert.equal((await input('type', '#editor', ' text')).actual, 'Rich text');
  assert.equal(await page.locator('#editor b').count(), 1, 'Appending preserves rich-text structure');
  assert.equal((await input('type', '#editor b', ' more')).actual, 'Rich text more');
  assert.equal((await input('fill', '#editor', 'Replace 富文本')).filled, true);
  assert.equal((await input('type', '#shadow-text', 'B')).actual, 'AB');
  assert.equal((await input('type', '#shadow-editor', 'B')).actual, 'AB');
  await assert.rejects(input('press', '#blurred', 'Enter'), /focus/);
  await assert.rejects(input('fill', '#blurred', 'wrong target'), /focus/);
  assert.equal((await input('press', 'body', 'Escape')).delivery, 'dispatched');
  const events = await page.evaluate(() => window.inputEvents);
  assert(!events.some(e => ['masked', 'blocked', 'limited', 'reset'].includes(e.id) && !e.trusted), 'No setter or synthetic event fallback after text input');
  assert(!events.some(e => e.id === 'blurred' && e.type === 'keydown'), 'No key after focus loss');
  console.log('Passed: browser text insertion, clear/append, formatting/rejection/reset, native controls, rich text, shadow inputs, and focus failure.');
  console.log('Passed: observe → find → exact read → real click/fill → observe, including OOPIF/nested/shadow controls and scoped diffs.');
  await page.evaluate(() => {
    document.body.innerHTML = '<section id="large" aria-label="Results">' + Array.from({length:600}, (_, i) => `<button>Result ${i}</button>`).join('') + '<iframe id="paged-frame" src="/nested"></iframe></section>';
  });
  await page.frameLocator('#paged-frame').getByRole('button').waitFor();
  // A scoped snapshot carries the whole branch; MCP output stays within max_chars.
  const scopedSnapshot = await snapshotTool({target:'#large', max_chars:200000});
  assert.equal((scopedSnapshot.match(/- button "Result \d+"/g) ?? []).length, 600, scopedSnapshot.slice(0, 300));
  assert(scopedSnapshot.includes('Result 599'));
  const bounded = await snapshotTool({target:'#large', max_chars:2000});
  assert(bounded.length < 2400 && /…\(truncated \d+ chars/.test(bounded), bounded.slice(-300));
  const boundedRun = await js('await page.locator("#large").ariaSnapshot()', {max_chars:1500});
  assert(boundedRun.text.length < 1900 && /…\(truncated \d+ chars/.test(boundedRun.text), boundedRun.text.slice(-300));
  await page.evaluate(() => document.querySelector('#large button').textContent = 'Changed after capture');
  const rootRef = (await tab.find({selector:'#large'})).entries[0].ref;
  const expanded = await tab.observe({ref:rootRef});
  assert(expanded.state.includes('Changed after capture'), 'Ref expansion must expose children of a large branch');
  assert(expanded.nextCursor, 'A large branch remains readable through continuation');
  console.log('Passed: scoped snapshots, large-branch expansion and bounded MCP output.');

  // A page that links its "Password" label to the username field (quotes.toscrape.com does): a label locator must not
  // fill a secret into it. Every act reports the field it typed into, and no tool result carries a secret field's value.
  await page.evaluate(() => {
    document.body.innerHTML = `<form id="login"><label for="username">Username</label><input type="text" id="username" name="username">
      <label for="username">Password</label><input type="password" id="password" name="password"></form>
      <form id="signup"><label for="nick">Nickname</label><input id="nick"><label for="pin">Passphrase</label><input id="pin" type="text"><input type="password" id="pw2"></form>`;
  });
  rt.session('observation-smoke').pages.set(String(tabId), transport);
  // The label checks are asserted at the end, so a failure there does not hide the redaction checks below.
  const mislabeled = await js(`await page.getByLabel('Password').fill('oops')`);
  const usernameAfterLabelFill = await page.evaluate(() => document.querySelector('#username').value);
  const typed = await tab.act({action:'fill', target:{selector:'#username'}, value:'kaze'});
  assert.deepEqual(typed.field, {type:'text', name:'Username Password'});
  const wrongType = await js(`await page.getByLabel('Passphrase').fill('oops')`);
  await tab.act({action:'fill', target:{selector:'#password'}, value:'hunter2-"secret"'});
  const leakedText = (await js(`console.log(await page.evaluate("document.querySelector('#password').value")); ({ direct: await page.evaluate("document.querySelector('#password').value"), user: await page.evaluate("document.querySelector('#username').value") })`)).text;
  assert(!leakedText.includes('hunter2'), leakedText);
  assert.equal((leakedText.match(/\[redacted secret\]/g) ?? []).length, 2, leakedText);
  assert(leakedText.includes('"user":"kaze"'), 'Non-secret fields stay readable');
  await page.evaluate(() => { document.body.innerHTML = '<p>moved on</p>'; });
  const remembered = await js(`"was hunter2-\\"secret\\""`);
  assert.equal(remembered.value, 'was [redacted secret]', 'A secret seen once stays redacted after the page moved on');
  // Read, then submit/navigate in the same js call: the field is gone when the result leaves, the value must not be.
  await page.evaluate(() => { document.body.innerHTML = '<form><input type="password" id="pw2"></form>'; document.querySelector('#pw2').value = 'Sub-8831-pw'; });
  const goneText = (await js(`let v = await page.evaluate("document.querySelector('#pw2').value"); await page.evaluate("document.body.innerHTML = '<p>submitted</p>'"); v`)).text;
  assert(!goneText.includes('Sub-8831'), goneText);
  console.log('Passed: acts report their field, and secret values never leave a tool result.');
  assert.equal(mislabeled.error?.code, 'selector_ambiguous', `getByLabel('Password') on a mislabeled form: ${mislabeled.text}`);
  assert.match(mislabeled.error.message, /2 labels \("Username", "Password"\)/);
  assert.match(mislabeled.error.message, /password field #password name=password \(no label\)/);
  assert.equal(usernameAfterLabelFill, '', 'An ambiguous label must not be filled');
  assert.match(wrongType.error?.message ?? '', /names a text field, but this form has a password field/, `getByLabel('Passphrase'): ${wrongType.text}`);
  console.log('Passed: mislabeled credential fields are ambiguous to a label locator.');

} finally {
  await client?.close();
  await mcp?.close();
  await context?.close();
  await new Promise(resolve => fixture.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
