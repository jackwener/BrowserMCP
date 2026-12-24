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
  server = http.createServer((req, res) => {
    if (req.url === '/api') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({verified:true})); return; }
    if (req.url === '/upload') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Upload</title><input type="file" id="f" style="display:none"><button onclick="document.getElementById(\'f\').click()">Upload</button><p id="picked">none</p><script>f.onchange=()=>{picked.textContent=f.files[0].name}</script>'); return; }
    if (req.url.startsWith('/getform')) { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Sign in</title><form method="get" action="/getform"><input name="user" value="kaze"><input type="password" name="pw" id="pw"><button>Sign in</button></form>'); return; }
    if (req.url === '/xlogin') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Cross login</title><iframe src="http://localhost:' + server.address().port + '/xframe"></iframe>'); return; }
    if (req.url === '/xframe') { res.setHeader('Content-Type', 'text/html'); res.end('<input type="password" id="pw"><script>pw.value="x-origin-s3cret"</script><iframe src="http://[::1]:' + leafServer.address().port + '/leaf"></iframe>'); return; }
    if (req.url === '/passkey-oopif') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><style>body{margin:0}button{width:180px;height:44px}</style><button id="use-passkey" onclick="parent.postMessage({passkey:true,trusted:event.isTrusted},\'*\')">Use passkey</button>'); return; }
    if (req.url === '/passkey') {
      const oopifUrl = 'http://localhost:' + server.address().port + '/passkey-oopif';
      const filler = Array.from({ length: 80 }, (_, i) => `<dummy-item-${i % 4}></dummy-item-${i % 4}><div class="sp"></div>`).join('');
      res.setHeader('Content-Type', 'text/html');
      res.end(`<!doctype html><title>Passkey</title><body><button>Sign in</button>${filler}<p id="pk-status">waiting</p></body><script>
        window.__pkEvents = [];
        window.addEventListener('message', e => {
          if (e.data && e.data.passkey) {
            window.__pkEvents.push(e.data);
            document.getElementById('pk-status').textContent = 'signed-in:' + e.data.trusted;
            document.querySelector('com-1password-uso')?.remove();
            document.getElementById('pk-zero-host')?.remove();
          }
        });
        window.mountPasskey = (where, mode) => {
          document.querySelector('com-1password-uso')?.remove();
          document.getElementById('pk-zero-host')?.remove();
          const parent = where === 'html' ? document.documentElement : document.body;
          if (mode === 'zero-div') {
            const h = document.createElement('div');
            h.id = 'pk-zero-host';
            h.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0';
            const sr = h.attachShadow({ mode: 'closed' });
            sr.innerHTML = '<iframe src="${oopifUrl}" style="position:fixed;left:220px;top:120px;width:220px;height:90px;border:0"></iframe>';
            parent.appendChild(h);
          } else {
            const u = document.createElement('com-1password-uso');
            u.setAttribute('popover', 'manual');
            u.style.cssText = 'position:fixed;left:220px;top:120px;width:220px;height:90px;margin:0;padding:0;border:0;';
            const sr = u.attachShadow({ mode: 'closed' });
            sr.innerHTML = '<iframe src="${oopifUrl}" style="width:220px;height:90px;border:0"></iframe>';
            parent.appendChild(u);
            u.showPopover();
          }
          if (where === 'html' && !document.getElementById('pk-direct-html')) {
            const direct = document.createElement('div');
            direct.id = 'pk-direct-html';
            direct.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0';
            const dsr = direct.attachShadow({ mode: 'closed' });
            dsr.innerHTML = '<button style="position:fixed;left:10px;top:400px;width:120px;height:32px">Overlay action</button>';
            document.documentElement.appendChild(direct);
          }
        };
        window.mountPasskey('html', 'popover');
      </script>`);
      return;
    }
    if (req.url === '/login') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Login</title><form><label for="user">Username</label><input id="user"><label for="user">Password</label><input type="password" id="pw"></form><script>pw.value="s3cret-electron"</script>'); return; }
    if (req.url === '/frame') { res.setHeader('Content-Type', 'text/html'); res.end('<label>Child<input aria-label="Child"></label>'); return; }
    res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Embedded fixture</title><label>Name<input aria-label="Name"></label><button onclick="document.querySelector(\'#result\').textContent=document.querySelector(\'input\').value">Save</button><p id="result">Empty</p><iframe src="/frame"></iframe>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // A third site for a frame inside a cross-origin frame (two levels of out-of-process frames).
  leafServer = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<input type="password" id="pw"><script>pw.value="nested-s3cret"</script>'); });
  await new Promise(resolve => leafServer.listen(0, '::1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const profile = scope => electronSession.fromPartition(`persist:${scope.profileId}`);
  const createPage = async scope => {
    // Shown (invisible under --ozone-platform=headless): a hidden window other than the first never paints there, so
    // Page.captureScreenshot on it times out. Without a display a window also has a 1x1 viewport; give pages a real one.
    const window = new BrowserWindow({ show: true, webPreferences: { session: profile(scope), contextIsolation: true, sandbox: true, nodeIntegration: false } });
    window.setContentSize(1280, 800);
    windows.add(window); window.once('closed', () => windows.delete(window));
    return window.webContents;
  };
  const keepOnCloseByContents = new WeakMap();
  service = await createEmbeddedBrowser({ dataDir: path.join(root, 'data'), execution: 'trusted-node', browser: { createPage: async scope => { const contents = await createPage(scope); const window = BrowserWindow.fromWebContents(contents); return { contents, close: async () => { if (!window.isDestroyed()) window.destroy(); }, keepOnClose: () => keepOnCloseByContents.get(contents)?.() ?? false }; }, profile } });
  /** browser_run_code results: `### Result` (raw string or JSON), `### Error … (code: X)`, and the host summary in _meta. */
  const parse = result => {
    const text = result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
    const sections = Object.fromEntries(text.split(/^### /m).slice(1).map(part => { const nl = part.indexOf('\n'); return nl < 0 ? [part.trim(), ''] : [part.slice(0, nl).trim(), part.slice(nl + 1).replace(/\n+$/, '')]; }));
    let value;
    if ('Result' in sections) { try { value = JSON.parse(sections.Result); } catch { value = sections.Result; } }
    const code = 'Error' in sections ? (/\(code: ([\w-]+)\)/.exec(sections.Error)?.[1] ?? 'js_error') : undefined;
    const meta = result._meta?.['browsermcp/result'] ?? {};
    return { text, isError: Boolean(result.isError), value, error: code && { code, message: sections.Error }, pending: meta.pending, meta, sections, images: result.content.filter(c => c.type === 'image') };
  };
  const connect = async (profileId, caller) => {
    const handle = service.createSession({ workspaceId: 'workspace', profileId }, { caller });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: profileId, version: '1' });
    await handle.server.connect(serverTransport); await client.connect(clientTransport); clients.push(client);
    const raw = async (code, extra = {}) => {
      if (process.env.BROWSERMCP_SMOKE_TRACE) console.log(profileId, code.slice(0, 120));
      const result = parse(await client.callTool({ name: 'browser_run_code', arguments: { code, ...extra } }));
      if (process.env.BROWSERMCP_SMOKE_TRACE) console.log(profileId, 'completed');
      return result;
    };
    const js = async (code, extra) => {
      const result = await raw(code, extra);
      assert.equal(result.isError, false, `${code}\n${result.text}`);
      return result.value;
    };
    const tabs = async args => parse(await client.callTool({ name: 'browser_tabs', arguments: args }));
    return { handle, client, js, raw, tabs };
  };
  const hostEvents = [];
  const unsubscribe = service.subscribe(event => hostEvents.push(event));
  const a = await connect('alpha'), b = await connect('beta');
  assert.equal(a.client.getServerVersion().version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.deepEqual((await a.client.listTools()).tools.map(t => t.name).sort(), ['browser_docs', 'browser_run_code', 'browser_snapshot', 'browser_tabs']);
  console.log('smoke: connected');
  await a.js('const events = await chrome.watch("tabs.onCreated")');
  await a.js(`await page.goto(${JSON.stringify(url)}); const main = page`);
  // A page's first action is a navigation: what it loaded is already in page.requests().
  { const seen = await a.js('(await page.requests()).map(r => r.url())'); assert.ok(seen.includes(url), 'the document request of the first goto is captured: ' + JSON.stringify(seen)); }
  assert.match(await a.js('await page.ariaSnapshot()'), /Name/);
  const snapshotTool = parse(await a.client.callTool({ name: 'browser_snapshot', arguments: {} }));
  assert.match(snapshotTool.text, /textbox "Name" \[ref=e\d+\]/, snapshotTool.text);
  await a.js('await page.getByLabel("Name").fill("Electron works")');
  await a.js('await page.getByRole("button", { name: "Save" }).click()');
  await a.js('await expect(page.locator("#result")).toHaveText("Electron works")');
  await a.js('await expect(page.getByText("Electron works")).toBeVisible()');
  // a ref from the snapshot acts on its element
  const ref = /button "Save" \[ref=(e\d+)\]/.exec(snapshotTool.text)?.[1];
  assert.ok(ref, snapshotTool.text);
  await a.js(`await page.getByRef(${JSON.stringify(ref)}).click()`);
  // A re-render replaces the button with an equal node: its ref finds it again (one match by role and name).
  await a.js(`await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent === 'Save'); const n = b.cloneNode(true); n.onclick = () => { document.body.dataset.rerendered = 'clicked'; }; b.replaceWith(n); })`);
  await a.js(`await page.getByRef(${JSON.stringify(ref)}).click()`);
  assert.equal(await a.js('await page.evaluate(() => document.body.dataset.rerendered)'), 'clicked');
  // Two equal buttons: not re-found, the ref is stale.
  await a.js(`await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent === 'Save'); b.replaceWith(b.cloneNode(true), b.cloneNode(true)); })`);
  const staleRef = await a.raw(`await page.getByRef(${JSON.stringify(ref)}).click({ timeout: 1500 })`);
  assert.equal(staleRef.error?.code, "stale_ref", staleRef.text);
  await a.js(`await page.evaluate(() => { const bs = [...document.querySelectorAll('button')].filter(x => x.textContent === 'Save'); bs[1].remove(); })`);
  // frames: a frameLocator fill, then a Frame's evaluate
  await a.js('await page.frameLocator("iframe").getByLabel("Child").fill("inside frame")');
  assert.equal(await a.js(`const frames = await page.frames(); await frames[1].evaluate(${JSON.stringify("document.querySelector('input').value")})`), 'inside frame');
  assert.equal(await a.js('await page.frameLocator("iframe").getByLabel("Child").inputValue()'), 'inside frame');
  assert.equal((await a.js('await events.read()')).entries.length, 1);
  assert.equal((await b.js('await chrome.call("tabs.query", [{}])')).length, 0);
  // network: what the page requested, and the response body
  assert.deepEqual(await a.js(`await page.evaluate("fetch('/api').then(r => r.json())")`), { verified: true });
  const network = await a.js(`const api = (await page.requests()).find(r => r.url().endsWith('/api')); ({ urls: (await page.requests()).map(r => r.url()), method: api?.method(), status: (await api?.response())?.status(), body: await (await api?.response())?.text() })`);
  assert.ok(network.urls.some(u => u.endsWith('/api')), JSON.stringify(network));
  assert.equal(network.method, 'GET'); assert.equal(network.status, 200);
  assert.match(network.body, /verified/);
  // Browser decisions: a file chooser the agent's click opens on a custom button becomes a pending item answered from code.
  await a.js(`const up = await context.newPage(); await up.goto(${JSON.stringify(url + 'upload')})`);
  const clicked = await a.raw('await up.getByRole("button", { name: "Upload" }).click()');
  const chooser = clicked.pending?.find(item => item.kind === 'file_chooser');
  assert.ok(chooser, `file chooser should be pending: ${clicked.text}`);
  assert.match(clicked.sections['Waiting for a decision'] ?? '', /file_chooser/);
  const file = new URL('../package.json', import.meta.url).pathname;
  await a.js(`await pending.resolve(${JSON.stringify(chooser.id)}, { choice: 'select', files: [${JSON.stringify(file)}] })`);
  await a.js('await expect(up.locator("#picked")).toHaveText("package.json")');
  assert.equal((await a.raw('null')).pending, undefined);
  await a.js('await up.close()');
  console.log('smoke: pending file chooser');
  // A secret field's value never leaves a tool result, however the agent's code read it.
  await a.js(`const login = await context.newPage(); await login.goto(${JSON.stringify(url + 'login')})`);
  const secretRead = await a.raw(`await login.evaluate("document.querySelector('#pw').value")`);
  assert.equal(secretRead.value, '[redacted secret]', secretRead.text);
  // locator reads of a credential field are masked by the page module itself
  const maskedRead = await a.raw(`await login.locator('#pw').inputValue()`);
  assert.ok(['<redacted>', '[redacted secret]'].includes(maskedRead.value), maskedRead.text);
  // the page links its "Password" label to the username field: getByLabel refuses to type there
  const mislabeled = await a.raw(`await login.getByLabel('Password').fill('x')`);
  assert.equal(mislabeled.error?.code, 'selector_ambiguous', mislabeled.text);
  const gone = await a.raw(`const pv = await login.evaluate("document.querySelector('#pw').value"); await login.evaluate("document.body.innerHTML = '<p>sent</p>'"); pv`);
  assert.equal(gone.value, '[redacted secret]', gone.text);
  await a.js('await login.close()');
  // A password typed into a cross-origin iframe: the page module cannot reach it, the backend scans every frame.
  await a.js(`const xl = await context.newPage(); await xl.goto(${JSON.stringify(url + 'xlogin')})`);
  const xRead = await a.raw(`let xv = ''; for (let i = 0; i < 50 && !xv; i++) { xv = await xl.frameLocator('iframe').locator('#pw').evaluate(e => e.value, undefined, { timeout: 500 }).catch(() => ''); if (!xv) await new Promise(r => setTimeout(r, 100)); } xv`);
  assert.equal(xRead.value, '[redacted secret]', xRead.text);
  const nestedRead = await a.raw(`await xl.frameLocator('iframe').frameLocator('iframe').locator('#pw').inputValue({ timeout: 5000 })`);
  assert.ok(['<redacted>', '[redacted secret]'].includes(nestedRead.value), nestedRead.text);
  const nestedEval = await a.raw(`await xl.frameLocator('iframe').frameLocator('iframe').locator('#pw').evaluate(e => e.value)`);
  assert.equal(nestedEval.value, '[redacted secret]', nestedEval.text);
  assert.equal((await a.raw('"echo nested-s3cret"')).value, 'echo [redacted secret]');
  await a.js('await xl.close()');
  // Closed shadow DOM + unregistered custom element + 0x0 host + <html> overlay + self-destroying OOPIF (1Password pattern), fg + hidden bg tab.
  await a.js(`const pk = await context.newPage(); await pk.goto(${JSON.stringify(url + 'passkey')})`);
  // 1. Mounted under <html> with unregistered <com-1password-uso popover="manual"> + closed shadow root + OOPIF + 0x0 direct-html overlay.
  let pkSnap = '';
  for (let i = 0; i < 30; i++) {
    pkSnap = await a.js('await pk.ariaSnapshot()');
    if (pkSnap.includes('Use passkey')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.match(pkSnap, /button "Overlay action" \[ref=e\d+\]/, pkSnap);
  assert.match(pkSnap, /button "Use passkey" \[ref=(e\d+)\]/, pkSnap);
  const pkRef = /button "Use passkey" \[ref=(e\d+)\]/.exec(pkSnap)?.[1];
  assert.ok(pkRef, pkSnap);
  // page.frames() sees the cross-origin OOPIF inside the closed shadow root and can read inside it.
  const pkFrames = await a.js('pk.frames().map(f => f.url())');
  assert.ok(pkFrames.some(u => u.includes('/passkey-oopif')), JSON.stringify(pkFrames));
  assert.equal(await a.js(`await pk.frames().find(f => f.url().includes('/passkey-oopif')).getByRole('button', { name: 'Use passkey' }).innerText()`), 'Use passkey');
  // Click by snapshot ref: destroys OOPIF immediately, no not_delivered, isTrusted === true.
  await a.js(`await pk.getByRef(${JSON.stringify(pkRef)}).click()`);
  await a.js('await expect(pk.locator("#pk-status")).toHaveText("signed-in:true")');
  // 2. Mounted under <body> in a 0x0 <div> closed shadow root host: click via frameLocator.
  await a.js(`await pk.evaluate(() => { document.getElementById('pk-status').textContent = 'waiting'; window.mountPasskey('body', 'zero-div'); })`);
  await a.js(`for (let i = 0; i < 30; i++) { if ((await pk.ariaSnapshot()).includes('Use passkey')) break; await pk.waitForTimeout(100); }`);
  await a.js(`await pk.frameLocator('iframe[src*="passkey-oopif"]').getByRole('button', { name: 'Use passkey' }).click()`);
  await a.js('await expect(pk.locator("#pk-status")).toHaveText("signed-in:true")');
  // 3. Top-level coordinate click landing on the self-destroying OOPIF: no not_delivered, isTrusted === true.
  await a.js(`await pk.evaluate(() => { document.getElementById('pk-status').textContent = 'waiting'; window.mountPasskey('html', 'popover'); })`);
  await a.js(`for (let i = 0; i < 30; i++) { if ((await pk.ariaSnapshot()).includes('Use passkey')) break; await pk.waitForTimeout(100); }`);
  await a.js('await pk.mouse.click(260, 140)');
  await a.js('await expect(pk.locator("#pk-status")).toHaveText("signed-in:true")');
  await a.js('await pk.close()');
  // 4. Hidden background window (show:false): both ref click and top-level coordinate click reach the OOPIF via its own session.
  const bgPkWin = new BrowserWindow({ show: false, webPreferences: { session: profile({ profileId: 'alpha' }), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  bgPkWin.setContentSize(1280, 800);
  windows.add(bgPkWin); bgPkWin.once('closed', () => windows.delete(bgPkWin));
  await bgPkWin.webContents.loadURL(url + 'passkey');
  const bgPkHandle = service.registerPage({ contents: bgPkWin.webContents, scope: { workspaceId: 'workspace', profileId: 'alpha' }, url: url + 'passkey', close: async () => { if (!bgPkWin.isDestroyed()) bgPkWin.destroy(); } });
  const bgPkTabId = service.getPages({ workspaceId: 'workspace', profileId: 'alpha' }).find(p => p.handle === bgPkHandle).tabId;
  await a.js(`const bgPk = await user.claim({ tabId: ${bgPkTabId} }); let s = ''; for (let i = 0; i < 30; i++) { s = await bgPk.ariaSnapshot(); if (s.includes('Use passkey')) break; await bgPk.waitForTimeout(100); } const m = /button "Use passkey" \\[ref=(e\\d+)\\]/.exec(s); if (!m) throw new Error(s); await bgPk.getByRef(m[1]).click(); await expect(bgPk.locator('#pk-status')).toHaveText('signed-in:true');`);
  await a.js(`await bgPk.evaluate(() => { document.getElementById('pk-status').textContent = 'waiting'; window.mountPasskey('html', 'popover'); }); for (let i = 0; i < 30; i++) { if ((await bgPk.ariaSnapshot()).includes('Use passkey')) break; await bgPk.waitForTimeout(100); } await bgPk.mouse.click(260, 140); await expect(bgPk.locator('#pk-status')).toHaveText('signed-in:true'); await bgPk.close();`);
  console.log('smoke: closed shadow DOM + passkey OOPIF (fg + bg)');
  // The user signs in in their own window (no agent operation): the capture preload reports the submitted password.
  const stopCapture = await service.captureSecrets(profile({ profileId: 'alpha' }));
  const userWindow = new BrowserWindow({ show: false, webPreferences: { session: profile({ profileId: 'alpha' }), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  windows.add(userWindow);
  await userWindow.webContents.loadURL(url + 'getform');
  await userWindow.webContents.executeJavaScript(`document.querySelector('#pw').value = 'Usr 4471&pw'; document.querySelector('form').requestSubmit(); true`);
  let echoed;
  for (let i = 0; i < 30; i++) { echoed = await a.raw('"seen: Usr 4471&pw / Usr+4471%26pw"'); if (echoed.value !== 'seen: Usr 4471&pw / Usr+4471%26pw') break; await new Promise(r => setTimeout(r, 100)); }
  assert.equal(echoed.value, 'seen: [redacted secret] / [redacted secret]', echoed.text);
  stopCapture();
  windows.delete(userWindow); userWindow.destroy();
  console.log('smoke: secret redaction');
  const shot = await a.raw('const shot = await main.screenshot(); shot.length');
  assert.ok(shot.value > 100, shot.text);
  assert.equal(shot.images.length, 1); assert.equal(shot.images[0].mimeType, 'image/png');
  // cookies stay in their profile
  const cookieArgs = JSON.stringify({ url, name: 'account', value: 'alpha' });
  await a.js(`await chrome.call('cookies.set', [${cookieArgs}])`);
  assert.equal((await b.js(`await chrome.call('cookies.getAll', [{url:${JSON.stringify(url)}}])`)).length, 0);
  await b.js(`await page.goto(${JSON.stringify(url)}); await chrome.call('cookies.set', [{url:${JSON.stringify(url)},name:'account',value:'beta'}])`);
  assert.deepEqual((await a.js(`await context.cookies(${JSON.stringify(url)})`)).map(c => c.value), ['alpha']);
  assert.deepEqual((await b.js(`await context.cookies(${JSON.stringify(url)})`)).map(c => c.value), ['beta']);
  console.log('smoke: profiles');
  // Real Chromium: malformed evaluate arguments are rejected before dispatch, with no page effects; the session recovers.
  await a.js('await main.evaluate(() => { globalThis.contractEffects = 0 })');
  for (const arg of ['NaN', 'new Date()', '() => 1', 'Infinity', '{ x: undefined }']) {
    const bad = await a.raw(`await main.evaluate(n => { globalThis.contractEffects++; return n }, ${arg})`);
    assert.equal(bad.error?.code, 'invalid_args', `${arg}: ${bad.text}`);
  }
  assert.equal((await a.raw('await main.evaluate(5)')).error?.code, 'invalid_args');
  assert.equal(await a.js('await main.evaluate(() => globalThis.contractEffects)'), 0);
  assert.equal(await a.js('await main.evaluate(n => { globalThis.contractEffects++; return n }, 5)'), 5);
  assert.equal(await a.js('await main.evaluate(() => globalThis.contractEffects)'), 1);
  assert.deepEqual(await a.js('await main.evaluate(x => x, { $remote: 1, $function: "data" })'), { $remote: 1, $function: 'data' });
  console.log('smoke: evaluate argument contract');
  // A remote session: its code in the sandbox renderer, the browser for web pages only.
  const r = await connect('alpha', 'remote');
  assert.equal(await r.js('typeof process + typeof require'), 'undefinedundefined');
  assert.equal(await r.js('let n = 1; n'), 1);
  assert.equal(await r.js('let n = 2; n'), 2);
  // A cell written as a function body runs as one in the sandbox too.
  assert.equal(await r.js('const m = n + 1;\nreturn m;'), 3);
  assert.equal(isolates.length, 1);
  assert.equal(await r.js(`await fetch(${JSON.stringify(url + 'api')}).then(() => 'reached', () => 'blocked')`), 'blocked');
  await r.js(`await page.goto(${JSON.stringify(url)})`);
  assert.deepEqual(await r.js(`await page.evaluate("fetch('/api').then(r => r.json())")`), { verified: true });
  assert.ok([...windows].some(w => !w.webContents.isDestroyed() && service.isRemoteHeld(w.webContents)));
  for (const code of [`await chrome.call('cookies.getAll', [{}])`, 'await context.cookies()', `await page.locator('input').first().setInputFiles('/etc/hosts')`, `await page.screenshot({ path: '/tmp/browsermcp-remote.png' })`]) {
    const refused = await r.raw(code);
    assert.equal(refused.error?.code, 'not_available_remotely', `${code}: ${refused.text}`);
  }
  const remoteShot = await r.raw('(await page.screenshot()).length');
  assert.equal(remoteShot.isError, false, remoteShot.text); assert.equal(remoteShot.images.length, 1);
  assert.equal((await r.raw(`await page.goto('file:///etc/hosts')`)).isError, true);
  const loop = await r.raw('while (true) {}', { timeout_ms: 1000 });
  assert.equal(loop.isError, true);
  assert.equal(loop.error?.code, 'js_timeout', loop.text);
  assert.equal(await r.js('1 + 1'), 2);
  await r.handle.close();
  console.log('smoke: remote session sandbox and policy');
  // The user's own tabs: listed, borrowed, a dormant one loads only when claimed, released back.
  const userContents = await createPage({ workspaceId: 'workspace', profileId: 'alpha' });
  await userContents.loadURL(url);
  const scope = { workspaceId: 'workspace', profileId: 'alpha' };
  const userHandle = service.registerPage({ contents: userContents, scope, url, close: async () => BrowserWindow.fromWebContents(userContents).destroy() });
  service.setActivePage(scope, userHandle);
  assert.equal((await a.js('await user.tabs()')).find(tab => tab.active).url, url);
  const listed = parse(await a.client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } }));
  assert.match(listed.text, /The user's open tabs[\s\S]*\[active\]/, listed.text);
  await a.js('const borrowed = await user.claim({ active: true })');
  assert.equal(hostEvents.find(event => event.kind === 'tab_acquired' && event.page.handle === userHandle).sessionId, a.handle.id);
  assert.equal((await a.js('await chrome.call("tabs.query", [{ active: true }])')).length, 1);
  let lazyContents, loadCount = 0;
  const lazyHandle = service.registerPage({ scope, url: url + '?restored', title: 'Restored tab', load: async signal => {
    signal.throwIfAborted(); loadCount++;
    lazyContents = await createPage(scope); await lazyContents.loadURL(url + '?restored');
    return lazyContents;
  }, close: async () => { if (lazyContents) BrowserWindow.fromWebContents(lazyContents).destroy(); } });
  const logicalTabId = service.getPages(scope).find(page => page.handle === lazyHandle).tabId;
  assert.equal((await a.js('await user.tabs({ query: "Restored" })')).length, 1);
  assert.equal((await a.js('await user.tabs({ query: "does-not-match" })')).length, 0);
  assert.equal((await a.js(`await user.tabs({ query: ${JSON.stringify(url + '?restored')} })`)).length, 1);
  assert.equal(loadCount, 0);
  service.setActivePage(scope, lazyHandle);
  await a.js('const restored = await user.claim({ active: true }); await restored.ariaSnapshot()');
  assert.equal(loadCount, 1);
  assert.equal(service.getPages(scope).find(page => page.handle === lazyHandle).tabId, logicalTabId);
  await a.js('await session.release(restored)');
  assert.equal(hostEvents.find(event => event.kind === 'tab_released' && event.page.handle === lazyHandle).sessionId, a.handle.id);
  await a.js(`await chrome.call('tabs.remove', [${logicalTabId}])`);
  assert.equal(service.getPages(scope).some(page => page.handle === lazyHandle), false);
  unsubscribe();
  console.log('smoke: user tab claim');
  // finish closes this session's pages and returns the borrowed user tab, left open
  const finished = await a.tabs({ action: 'finish' });
  assert.equal(finished.isError, false, finished.text);
  assert.equal(userContents.isDestroyed(), false);
  assert.equal(service.getPages(scope).find(page => page.handle === userHandle).sessionId, undefined);
  // A page the host unregisters: the agent's page object for it fails afterwards.
  await a.js(`const doomed = await context.newPage(); await doomed.goto(${JSON.stringify(url)})`);
  const doomedPage = service.getPages(scope).find(page => page.sessionId === a.handle.id);
  assert.ok(doomedPage, 'the new page belongs to the session');
  service.unregisterPage(doomedPage.handle);
  const stale = await a.raw('await doomed.ariaSnapshot()');
  assert.equal(stale.isError, true, stale.text);
  [...windows].find(window => !window.isDestroyed() && window.webContents.id === doomedPage.webContentsId)?.destroy();
  const timeout = await a.raw('await new Promise(() => {})', { timeout_ms: 30 });
  assert.equal(timeout.isError, true);
  assert.equal(timeout.error?.code, 'js_timeout', timeout.text);
  assert.equal(await a.js('"recovered"'), 'recovered');
  console.log('smoke: stale page and cell timeout');
  const c = await connect('regression');
  const regressionScope = { workspaceId: 'workspace', profileId: 'regression' };
  const brokenId = service.registerPage({ scope: regressionScope, url, title: 'Broken restore', close: async () => {}, load: async () => { throw new TypeError('Host restore failed'); } });
  const brokenTabId = service.getPages(regressionScope).find(page => page.handle === brokenId).tabId;
  const failedClaim = await c.raw(`await user.claim({ tabId: ${brokenTabId} })`);
  assert.equal(failedClaim.isError, true);
  assert.equal(failedClaim.error?.code, 'host_callback_failed', failedClaim.text);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === brokenId).sessionId, undefined);
  service.unregisterPage(brokenId);
  await c.js(`const result = await context.newPage(); await result.goto(${JSON.stringify(url)})`);
  const resultId = service.getPages(regressionScope).find(page => page.sessionId === c.handle.id).handle;
  assert.equal(await c.js('result.url()'), url);
  assert.equal(await c.js('context.pages().length'), 1);
  const invalidKeep = await c.tabs({ action: 'finish', keep: [{ index: 7, as: 'deliverable' }] });
  assert.equal(invalidKeep.isError, true);
  assert.match(invalidKeep.text, /invalid_args/);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === resultId).sessionId, c.handle.id);
  const oldExecution = service.getPages(regressionScope).find(page => page.handle === resultId).webContentsId;
  BrowserWindow.getAllWindows().find(window => window.webContents.id === oldExecution).destroy();
  for (let i = 0; i < 50 && service.getPages(regressionScope).find(page => page.handle === resultId).lifecycle !== 'dormant'; i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(service.getPages(regressionScope).find(page => page.handle === resultId).lifecycle, 'dormant');
  await c.js('await session.keep(result)');
  const replacement = await createPage(regressionScope); await replacement.loadURL(url);
  service.attachPage(resultId, replacement);
  assert.match(await c.js('await result.ariaSnapshot()'), /Name/);
  const keptResult = await c.tabs({ action: 'finish' });
  assert.equal(keptResult.isError, false, keptResult.text);
  assert.equal(replacement.isDestroyed(), false);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === resultId).sessionId, undefined);
  let backgroundContents;
  const backgroundId = service.registerPage({ scope: regressionScope, url, title: 'Background duplicate',
    load: async () => { backgroundContents = await createPage(regressionScope); await backgroundContents.loadURL(url); return backgroundContents; },
    close: async () => { if (backgroundContents && !backgroundContents.isDestroyed()) BrowserWindow.fromWebContents(backgroundContents).destroy(); },
  });
  service.setActivePage(regressionScope, resultId);
  const backgroundTabId = service.getPages(regressionScope).find(page => page.handle === backgroundId).tabId;
  assert.equal((await c.js('await user.tabs()')).length, 2);
  await c.js(`const background = await user.claim({ tabId: ${backgroundTabId} }); await background.ariaSnapshot()`);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === resultId).active, true);
  assert.equal(service.getPages(regressionScope).find(page => page.handle === backgroundId).active, false);
  await c.js('await session.keep(background, "handoff")');
  const handoff = await c.tabs({ action: 'finish' });
  assert.equal(handoff.isError, false, handoff.text);
  await c.handle.close();
  assert.ok(service.getPages(regressionScope).every(page => page.sessionId === undefined));
  for (const page of service.getPages(regressionScope)) service.unregisterPage(page.handle);
  for (const window of [...windows]) if (window.webContents.session === profile(regressionScope)) window.destroy();
  console.log('PASS #16: background duplicate claim, resource replacement, stable ownership, invalid keep without cleanup, deliverable and handoff');
  // Disconnect protection (GitHub #209): active/visible/pinned and keepOnClose tabs survive session close as origin='user'.
  const d = await connect('disconnect');
  const discScope = { workspaceId: 'workspace', profileId: 'disconnect' };
  const discReleased = [];
  const stopDisc = service.subscribe(e => { if (e.kind === 'tab_released' && e.page.scope.profileId === 'disconnect') discReleased.push(e); });
  await d.js(`const p1 = await context.newPage(); await p1.goto(${JSON.stringify(url + '?active')}); const p2 = await context.newPage(); await p2.goto(${JSON.stringify(url + '?form')}); const p3 = await context.newPage(); await p3.goto(${JSON.stringify(url + '?temp')});`);
  const discPages = service.getPages(discScope);
  const discActive = discPages.find(p => p.url.endsWith('?active'));
  const discForm = discPages.find(p => p.url.endsWith('?form'));
  const discTemp = discPages.find(p => p.url.endsWith('?temp'));
  assert.ok(discActive && discForm && discTemp, JSON.stringify(discPages));
  service.setActivePage(discScope, discActive.handle);
  const formWin = [...windows].find(w => !w.isDestroyed() && w.webContents.id === discForm.webContentsId);
  const activeWin = [...windows].find(w => !w.isDestroyed() && w.webContents.id === discActive.webContentsId);
  const tempWin = [...windows].find(w => !w.isDestroyed() && w.webContents.id === discTemp.webContentsId);
  let formProbeCalls = 0;
  keepOnCloseByContents.set(formWin.webContents, async () => { formProbeCalls++; return true; });
  await d.handle.close();
  stopDisc();
  assert.equal(formProbeCalls, 1, 'keepOnClose should be invoked exactly once on disconnect');
  assert.equal(activeWin.isDestroyed(), false, 'active tab should survive disconnect');
  assert.equal(formWin.isDestroyed(), false, 'keepOnClose tab should survive disconnect');
  assert.equal(tempWin.isDestroyed(), true, 'unprotected hidden tab should close on disconnect');
  const afterDisc = service.getPages(discScope);
  assert.deepEqual(afterDisc.map(p => ({ handle: p.handle, origin: p.origin, sessionId: p.sessionId })).sort((x, y) => x.handle.localeCompare(y.handle)),
    [{ handle: discActive.handle, origin: 'user', sessionId: undefined }, { handle: discForm.handle, origin: 'user', sessionId: undefined }].sort((x, y) => x.handle.localeCompare(y.handle)));
  assert.deepEqual(discReleased.map(e => ({ handle: e.page.handle, origin: e.page.origin })).sort((x, y) => x.handle.localeCompare(y.handle)),
    [{ handle: discActive.handle, origin: 'user' }, { handle: discForm.handle, origin: 'user' }].sort((x, y) => x.handle.localeCompare(y.handle)));
  for (const page of afterDisc) service.unregisterPage(page.handle);
  for (const window of [...windows]) if (window.webContents.session === profile(discScope)) window.destroy();
  console.log('smoke: disconnect protection (active + keepOnClose)');
  console.log('smoke: finalizing sessions');
  await a.handle.close(); await b.handle.close();
  console.log('smoke: sessions closed');
  assert.equal(windows.size, 1);
  console.log('PASS embedded MCP: snapshot/act/expect, frames, network bodies, screenshots, Chrome calls/events, profiles, secrets, remote policy, timeout, user-tab preservation and cleanup');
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
