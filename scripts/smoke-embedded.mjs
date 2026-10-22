import { app, BrowserWindow, session as electronSession } from 'electron';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
const { createEmbeddedBrowser, isIsolate } = await import(process.env.BROWSERMCP_SMOKE_SDK ?? '../dist/src/embedded/index.js');

const root = process.env.BROWSERMCP_SMOKE_ROOT;
app.on('window-all-closed', () => {});
const isolates = [];
app.on('web-contents-created', (_event, contents) => { if (isIsolate(contents)) isolates.push(contents); });
const windows = new Set();
const clients = [];
let service, server, leafServer;
const deadline = setTimeout(() => { console.error('Embedded smoke timed out'); app.exit(1); }, 60000);
try {
  await app.whenReady();
  server = http.createServer((req, res) => { if (req.url === '/api') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({verified:true})); return; } if (req.url === '/upload') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Upload</title><input type="file" id="f" style="display:none"><button onclick="document.getElementById(\'f\').click()">Upload</button><p id="picked">none</p><script>f.onchange=()=>{picked.textContent=f.files[0].name}</script>'); return; } if (req.url.startsWith('/getform')) { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Sign in</title><form method="get" action="/getform"><input name="user" value="kaze"><input type="password" name="pw" id="pw"><button>Sign in</button></form>'); return; } if (req.url === '/xlogin') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Cross login</title><iframe src="http://localhost:' + server.address().port + '/xframe"></iframe>'); return; } if (req.url === '/xframe') { res.setHeader('Content-Type', 'text/html'); res.end('<input type="password" id="pw"><script>pw.value="x-origin-s3cret"</script><iframe src="http://[::1]:' + leafServer.address().port + '/leaf"></iframe>'); return; } if (req.url === '/login') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Login</title><form><label for="user">Username</label><input id="user"><label for="user">Password</label><input type="password" id="pw"></form><script>pw.value="s3cret-electron"</script>'); return; } if (req.url === '/frame') { res.setHeader('Content-Type', 'text/html'); res.end('<label>Child<input aria-label="Child"></label>'); return; } res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Embedded fixture</title><label>Name<input aria-label="Name"></label><button onclick="document.querySelector(\'#result\').textContent=document.querySelector(\'input\').value">Save</button><p id="result">Empty</p><iframe src="/frame"></iframe>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // A third site for a frame inside a cross-origin frame (two levels of out-of-process frames).
  leafServer = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<input type="password" id="pw"><script>pw.value="nested-s3cret"</script>'); });
  await new Promise(resolve => leafServer.listen(0, '::1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profile = scope => electronSession.fromPartition(`persist:${scope.profileId}`);
  const createPage = async scope => {
    const window = new BrowserWindow({ show: false, webPreferences: { session: profile(scope), contextIsolation: true, sandbox: true, nodeIntegration: false } });
    windows.add(window); window.once('closed', () => windows.delete(window));
    return window.webContents;
  };
  service = await createEmbeddedBrowser({ dataDir: path.join(root, 'data'), execution: 'trusted-node', browser: { createPage: async scope => { const contents = await createPage(scope); const window = BrowserWindow.fromWebContents(contents); return { contents, close: async () => { if (!window.isDestroyed()) window.destroy(); } }; }, profile } });
  const connect = async (profileId, caller) => {
    const handle = service.createSession({ workspaceId: 'workspace', profileId }, { caller });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: profileId, version: '1' });
    await handle.server.connect(serverTransport); await client.connect(clientTransport); clients.push(client);
    const js = async code => {
      if (process.env.BROWSERMCP_SMOKE_TRACE) console.log(profileId, code.slice(0, 120));
      const result = await client.callTool({ name: 'js', arguments: { code } });
      if (process.env.BROWSERMCP_SMOKE_TRACE) console.log(profileId, 'completed');
      const body = JSON.parse(result.content[0].text);
      assert.equal(result.isError ?? false, false, JSON.stringify(body));
      return body.value;
    };
    return { handle, client, js };
  };
  const hostEvents = [];
  const unsubscribe = service.subscribe(event => hostEvents.push(event));
  const a = await connect('alpha'), b = await connect('beta');
  assert.equal(a.client.getServerVersion().version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  console.log('smoke: connected');
  await a.js('let events = await browser.chrome.watch("tabs.onCreated")');
  await a.js(`let tab = await browser.tabs.new(${JSON.stringify(url)}); tab.id`);
  const observation = await a.js('await tab.observe()');
  assert.match(observation.state, /Name/);
  await a.js('await tab.act({action:"fill",target:{label:"Name"},value:"Electron works"})');
  await a.js('await tab.act({action:"click",target:{role:"button",name:"Save"}})');
  await a.js('await tab.expect({text:"Electron works"})');
  await a.js('await tab.act({action:"fill",target:{label:"Child",frame:0},value:"inside frame"})');
  assert.equal(await a.js(`await tab.evaluate(${JSON.stringify("document.querySelector('input').value")}, {frame:0})`), 'inside frame');
  assert.equal((await a.js('await events.read()')).entries.length, 1);
  assert.equal((await b.js('await browser.chrome.call("tabs.query", [{}])')).length, 0);
  await a.js(`await tab.evaluate("fetch('/api').then(r=>r.json())")`);
  const network = await a.js('await tab.network.read({limit:100})');
  // Browser decisions: a file chooser opened by a custom button becomes a pending item answered from js; the OS dialog never opens.
  const raw = async code => JSON.parse((await a.client.callTool({ name: 'js', arguments: { code } })).content[0].text);
  await a.js(`let up = await browser.tabs.new(${JSON.stringify(url + 'upload')}); up.id`);
  const clicked = await raw('await up.act({action:"click",target:{role:"button",name:"Upload"}})');
  const chooser = clicked.pending?.find(item => item.kind === 'file_chooser');
  assert.ok(chooser, `file chooser should be pending: ${JSON.stringify(clicked)}`);
  const file = new URL('../package.json', import.meta.url).pathname;
  await a.js(`await browser.pending.resolve(${JSON.stringify(chooser.id)}, {choice:'select', files:[${JSON.stringify(file)}]})`);
  await a.js('await up.expect({text:"package.json"})');
  assert.equal((await raw('null')).pending, undefined);
  await a.js('await up.close()');
  console.log('smoke: pending file chooser');
  // A secret field's value never leaves a tool result, however the agent's code read it.
  await a.js(`let login = await browser.tabs.new(${JSON.stringify(url + 'login')}); login.id`);
  const secretRead = await raw(`await login.evaluate("document.querySelector('#pw').value")`);
  assert.equal(secretRead.value, '[redacted secret]', JSON.stringify(secretRead));
  const mislabeled = await raw(`await login.act({action:'fill', target:{label:'Password'}, value:'x'})`);
  assert.equal(mislabeled.error?.code, 'selector_ambiguous', JSON.stringify(mislabeled));
  const gone = await raw(`let pv = await login.evaluate("document.querySelector('#pw').value"); await login.evaluate("document.body.innerHTML = '<p>sent</p>'"); pv`);
  assert.equal(gone.value, '[redacted secret]', JSON.stringify(gone));
  await a.js('await login.close()');
  // A password typed into a cross-origin iframe: the page module cannot reach it, the backend scans every frame.
  await a.js(`let xl = await browser.tabs.new(${JSON.stringify(url + 'xlogin')}); xl.id`);
  const xRead = await raw(`let xv = ''; for (let i = 0; i < 50 && !xv; i++) { xv = await xl.evaluate("document.querySelector('#pw')?.value ?? ''", {frame:0}).catch(() => ''); if (!xv) await new Promise(r => setTimeout(r, 100)); } xv`);
  assert.equal(xRead.value, '[redacted secret]', JSON.stringify(xRead));
  const nestedRead = await raw(`let nv = ''; for (let i = 0; i < 50 && !nv; i++) { nv = await xl.evaluate("document.querySelector('#pw')?.value ?? ''", {frame:[0, 0]}).catch(() => ''); if (!nv) await new Promise(r => setTimeout(r, 100)); } nv`);
  assert.equal(nestedRead.value, '[redacted secret]', JSON.stringify(nestedRead));
  assert.equal((await raw('"echo nested-s3cret"')).value, 'echo [redacted secret]');
  await a.js('await xl.close()');
  // The user signs in in their own window (no agent operation): the capture preload reports the submitted password.
  const stopCapture = await service.captureSecrets(profile({ profileId: 'alpha' }));
  const userWindow = new BrowserWindow({ show: false, webPreferences: { session: profile({ profileId: 'alpha' }), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  windows.add(userWindow);
  await userWindow.webContents.loadURL(url + 'getform');
  await userWindow.webContents.executeJavaScript(`document.querySelector('#pw').value = 'Usr 4471&pw'; document.querySelector('form').requestSubmit(); true`);
  let echoed;
  for (let i = 0; i < 30; i++) { echoed = await raw('"seen: Usr 4471&pw / Usr+4471%26pw"'); if (echoed.value !== 'seen: Usr 4471&pw / Usr+4471%26pw') break; await new Promise(r => setTimeout(r, 100)); }
  assert.equal(echoed.value, 'seen: [redacted secret] / [redacted secret]', JSON.stringify(echoed));
  stopCapture();
  windows.delete(userWindow); userWindow.destroy();
  console.log('smoke: secret redaction');
  assert.ok(network.entries.some(entry => entry.url.endsWith('/api') && entry.responsePreview?.includes('verified')));
  const image = await a.js('let shot = await tab.screenshot(); ({mimeType:shot.mimeType,length:shot.base64.length})');
  assert.ok(image.length > 100);
  const cookieArgs = JSON.stringify({ url, name: 'account', value: 'alpha' });
  await a.js(`await browser.chrome.call('cookies.set', [${cookieArgs}])`);
  assert.equal((await b.js(`await browser.chrome.call('cookies.getAll', [{url:${JSON.stringify(url)}}])`)).length, 0);
  await b.js(`let tab = await browser.tabs.new(${JSON.stringify(url)}); await browser.chrome.call('cookies.set',[{url:${JSON.stringify(url)},name:'account',value:'beta'}])`);
  const definition = { site: 'fixture', name: 'account', description: 'Read current profile account', access: 'read', func: 'async ({tab}) => ({account: await tab.evaluate("document.cookie")})' };
  const draft = await a.js(`await tools.define({...${JSON.stringify(definition)}, func: async ({tab}) => ({account: await tab.evaluate("document.cookie")})})`);
  await a.js(`await tools.try(${JSON.stringify(draft.draftId)}, {}, {path:'value.account',equals:'account=alpha'})`);
  await a.js(`await tools.activate(${JSON.stringify(draft.draftId)})`);
  assert.equal((await a.js('await sites.run("fixture","account",{})')).account, 'account=alpha');
  assert.equal((await b.js('await sites.run("fixture","account",{})')).account, 'account=beta');
  const changed = await a.js(`await tools.define(${JSON.stringify({ ...definition, func: 'async ({tab}) => ({account: await tab.evaluate("document.cookie"), revision: 2})' })})`);
  await a.js(`await tools.try(${JSON.stringify(changed.draftId)}, {}, {path:'value.revision',equals:2}); await tools.activate(${JSON.stringify(changed.draftId)})`);
  assert.equal((await b.js('await sites.run("fixture","account",{})')).revision, 2);
  // Real Chromium: malformed invocations must have no side effects and the same session recovers.
  await a.js('await tab.evaluate(() => {globalThis.contractEffects = 0})');
  for (const options of ['5', '{args:5}', '{arg:NaN}', '{arg:new Date()}', '{arg:()=>1}']) {
    await assert.rejects(a.js(`await tab.evaluate(n => {globalThis.contractEffects++; return n}, ${options})`));
  }
  assert.equal(await a.js('await tab.evaluate(() => globalThis.contractEffects)'), 0);
  assert.equal(await a.js('await tab.evaluate(n => {globalThis.contractEffects++; return n}, {arg:5})'), 5);
  assert.equal(await a.js('await tab.evaluate(() => globalThis.contractEffects)'), 1);
  assert.deepEqual(await a.js('await tab.evaluate(x=>x,{arg:{$remote:1,$function:"data"}})'), {$remote:1,$function:'data'});
  // Built-in adapters: search reads the packaged manifest; a run imports the command module (here inside app.asar when packaged).
  assert.deepEqual((await a.js('(await sites.search("bilibili hot", 1)).map(r => `${r.site}/${r.name}`)')), ['bilibili/hot']);
  assert.equal(await a.js('try { await sites.run("bilibili", "hot", {limit: "many"}) } catch (e) { e.code }'), 'invalid_args');
  console.log('smoke: adapters and profiles verified');
  // A remote session: every tool, its code in the sandbox renderer, the browser for web pages only.
  const r = await connect('alpha', 'remote');
  const remoteRaw = async code => JSON.parse((await r.client.callTool({ name: 'js', arguments: { code } })).content[0].text);
  assert.equal(await r.js('typeof process + typeof require'), 'undefinedundefined');
  assert.equal(await r.js('let n = 1; n'), 1);
  assert.equal(await r.js('let n = 2; n'), 2);
  assert.equal(isolates.length, 1);
  assert.equal(await r.js(`await fetch(${JSON.stringify(url + 'api')}).then(() => 'reached', () => 'blocked')`), 'blocked');
  await r.js(`let rt = await browser.tabs.new(${JSON.stringify(url)}); rt.id`);
  assert.deepEqual(await r.js(`await rt.evaluate("fetch('/api').then(r => r.json())")`), { verified: true });
  assert.ok([...windows].some(w => !w.webContents.isDestroyed() && service.isRemoteHeld(w.webContents)));
  for (const code of [`await browser.chrome.call('cookies.getAll', [{}])`, 'await rt.cookies()', `await rt.act({action:'upload', target:{selector:'input'}, files:['/etc/hosts']})`, `await tools.define(${JSON.stringify(definition)})`]) {
    const refused = await remoteRaw(code);
    assert.equal(refused.error?.code, 'not_available_remotely', `${code}: ${JSON.stringify(refused)}`);
  }
  assert.equal((await remoteRaw(`await rt.goto('file:///etc/hosts')`)).ok, false);
  // The adapter a local session saved runs in the sandbox, with the remote session's profile.
  assert.equal((await r.js('await sites.run("fixture","account",{})')).account, 'account=alpha');
  const loop = await r.client.callTool({ name: 'js', arguments: { code: 'while (true) {}', timeoutMs: 1000 } });
  assert.equal(loop.isError, true);
  assert.equal(await r.js('1 + 1'), 2);
  await r.handle.close();
  console.log('smoke: remote session sandbox and policy');
  const userContents = await createPage({ workspaceId: 'workspace', profileId: 'alpha' });
  await userContents.loadURL(url);
  const scope = { workspaceId: 'workspace', profileId: 'alpha' };
  const userHandle = service.registerPage({ contents: userContents, scope, url, close: async () => BrowserWindow.fromWebContents(userContents).destroy() });
  service.setActivePage(scope, userHandle);
  assert.equal((await a.js('await browser.user.openTabs()')).items.find(tab => tab.active).url, url);
  await a.js('let borrowed = await browser.user.claimTab({active:true})');
  assert.equal(hostEvents.find(event => event.kind === 'tab_acquired' && event.page.handle === userHandle).sessionId, a.handle.id);
  assert.equal((await a.js('await browser.chrome.call("tabs.query", [{active:true}])')).length, 1);
  let lazyContents, loadCount = 0;
  const lazyHandle = service.registerPage({ scope, url: url + '?restored', title: 'Restored tab', load: async signal => {
    signal.throwIfAborted(); loadCount++;
    lazyContents = await createPage(scope); await lazyContents.loadURL(url + '?restored');
    return lazyContents;
  }, close: async () => { if (lazyContents) BrowserWindow.fromWebContents(lazyContents).destroy(); } });
  const logicalTabId = service.getPages(scope).find(page => page.handle === lazyHandle).tabId;
  assert.equal((await a.js('await browser.user.openTabs({query:"Restored"})')).matched, 1);
  const missing = await a.js('await browser.user.openTabs({query:"does-not-match"})');
  assert.equal(missing.matched, 0); assert.ok(missing.totalInScope > 0); assert.ok(missing.excluded.owned > 0);
  const urlSearch = await a.js(`await browser.user.openTabs({query:${JSON.stringify(url + '?restored')}})`);
  assert.equal(urlSearch.matched, 1);
  assert.equal(loadCount, 0);
  service.setActivePage(scope, lazyHandle);
  await a.js('let restored = await browser.user.claimTab({active:true}); await restored.observe()');
  assert.equal(loadCount, 1);
  assert.equal(service.getPages(scope).find(page => page.handle === lazyHandle).tabId, logicalTabId);
  await a.js('await restored.release()');
  assert.equal(hostEvents.find(event => event.kind === 'tab_released' && event.page.handle === lazyHandle).sessionId, a.handle.id);
  await a.js(`await browser.chrome.call('tabs.remove', [${logicalTabId}])`);
  assert.equal(service.getPages(scope).some(page => page.handle === lazyHandle), false);
  unsubscribe();
  await a.client.callTool({ name: 'session_finish', arguments: {} });
  assert.equal(userContents.isDestroyed(), false);
  const doomed = await a.js(`let doomed = await browser.tabs.new(${JSON.stringify(url)}); (await browser.tabs.list()).find(item => item.id === doomed.id).tabId`);
  const target = [...windows].find(window => window.webContents !== userContents && !window.webContents.isDestroyed() && window.webContents.session === profile({ profileId: 'alpha' }));
  // Destroy the remaining agent-created page from the host, then verify stale handles fail.
  const doomedId = await a.js('doomed.id');
  service.unregisterPage(doomedId);
  const stale = await a.client.callTool({ name:'js', arguments:{ code:'await doomed.observe()' } });
  assert.equal(stale.isError, true);
  target?.destroy();
  const timeout = await a.client.callTool({ name:'js', arguments:{ code:'await new Promise(() => {})', timeoutMs: 30 } });
  assert.equal(timeout.isError, true);
  assert.equal((await b.js('await sites.run("fixture","account",{})')).account, 'account=beta');
  const c = await connect('regression');
  const regressionScope = { workspaceId: 'workspace', profileId: 'regression' };
  const brokenId = service.registerPage({ scope: regressionScope, url, title: 'Broken restore', close: async () => {}, load: async () => { throw new TypeError('Host restore failed'); } });
  const brokenTabId = service.getPages(regressionScope).find(page => page.handle === brokenId).tabId;
  const failedClaim = await c.client.callTool({ name: 'js', arguments: { code: `await browser.user.claimTab({tabId:${brokenTabId}})` } });
  assert.equal(failedClaim.isError, true);
  assert.match(failedClaim.content[0].text, /host_callback_failed/);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === brokenId).sessionId, undefined);
  service.unregisterPage(brokenId);
  const resultId = await c.js(`let result = await browser.tabs.new(${JSON.stringify(url)}); result.id`);
  assert.ok((await c.js('await browser.tabs.list()')).some(tab => tab.id === resultId));
  assert.match(await c.js('String(result.url)'), /RemoteMethod/);
  assert.equal(await c.js('await result.url()'), url);
  const invalidKeep = await c.client.callTool({ name: 'session_finish', arguments: { keep: [{ tab: 'result', status: 'deliverable' }] } });
  assert.equal(JSON.parse(invalidKeep.content[0].text).error.code, 'invalid_tab_id');
  assert.ok((await c.js('await browser.tabs.list()')).some(tab => tab.id === resultId));
  const oldExecution = service.getPages(regressionScope).find(page => page.handle === resultId).webContentsId;
  BrowserWindow.getAllWindows().find(window => window.webContents.id === oldExecution).destroy();
  assert.ok((await c.js('await browser.tabs.list()')).some(tab => tab.id === resultId && tab.lifecycle === 'dormant'));
  await c.js('await result.markDeliverable()');
  const replacement = await createPage(regressionScope); await replacement.loadURL(url);
  service.attachPage(resultId, replacement);
  assert.match((await c.js('await result.observe()')).state, /Name/);
  const keptResult = await c.client.callTool({ name: 'session_finish', arguments: {} });
  assert.equal(keptResult.isError ?? false, false);
  assert.equal(replacement.isDestroyed(), false);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === resultId).sessionId, undefined);
  let backgroundContents;
  const backgroundId = service.registerPage({ scope: regressionScope, url, title: 'Background duplicate',
    load: async () => { backgroundContents = await createPage(regressionScope); await backgroundContents.loadURL(url); return backgroundContents; },
    close: async () => { if (backgroundContents && !backgroundContents.isDestroyed()) BrowserWindow.fromWebContents(backgroundContents).destroy(); },
  });
  service.setActivePage(regressionScope, resultId);
  const backgroundTabId = service.getPages(regressionScope).find(page => page.handle === backgroundId).tabId;
  assert.equal((await c.js('await browser.user.openTabs()')).items.length, 2);
  await c.js(`let background = await browser.user.claimTab({tabId:${backgroundTabId}}); await background.observe()`);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === resultId).active, true);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === backgroundId).active, false);
  await c.js('await background.markHandoff()');
  const handoff = await c.client.callTool({ name: 'session_finish', arguments: {} });
  assert.equal(handoff.isError ?? false, false);
  await c.handle.close();
  assert.ok(service.getPages(regressionScope).every(page => page.sessionId === undefined));
  for (const page of service.getPages(regressionScope)) service.unregisterPage(page.handle);
  for (const window of [...windows]) if (window.webContents.session === profile(regressionScope)) window.destroy();
  console.log('PASS #16: background duplicate claim, resource replacement, stable ownership, local proxy inspection, invalid keep without cleanup, deliverable and handoff');
  console.log('smoke: finalizing sessions');
  await a.handle.close(); await b.handle.close();
  console.log('smoke: sessions closed');
  assert.equal(windows.size, 1);
  console.log('PASS embedded MCP: observe/act/verify, frames, network bodies, screenshots, Chrome calls/events, profiles, adapter creation/update, revocation, timeout, user-tab preservation and cleanup');
} catch (error) {
  console.error(error.stack ?? error); process.exitCode = 1;
} finally {
  console.log('smoke: disposing service');
  for (const client of clients) await client.close().catch(() => {});
  await service?.dispose().catch(error => { console.error(error); process.exitCode = 1; });
  for (const window of windows) window.destroy();
  server?.closeAllConnections();
  await new Promise(resolve => server ? server.close(resolve) : resolve());
  leafServer?.closeAllConnections();
  await new Promise(resolve => leafServer ? leafServer.close(resolve) : resolve());
  // Chromium can still have profile writes in flight until app.exit. The parent runner removes root.
  clearTimeout(deadline);
  app.exit(process.exitCode ?? 0);
}
