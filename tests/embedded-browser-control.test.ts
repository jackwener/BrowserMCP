import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Session, WebContents } from 'electron';
import { ElectronBackend } from '../src/electron/backend.js';
import type { HostMethod } from '../src/electron/chrome.js';
import type { PageScope } from '../src/electron/registry.js';

const home: PageScope = { workspaceId: 'kaze', profileId: 'home' };
const work: PageScope = { workspaceId: 'kaze', profileId: 'work' };
const sessions = { home: { cookies: {} } as unknown as Session, work: { cookies: {} } as unknown as Session };

function contents(profile: Session, url: string) {
  const debuggerApi = Object.assign(new EventEmitter(), {
    attached: false,
    attach() { this.attached = true; },
    detach() { this.attached = false; },
    isAttached() { return this.attached; },
    sendCommand: vi.fn(async (method: string, _params?: unknown, _session?: string): Promise<unknown> => method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'root' } } } : {}),
  });
  return Object.assign(new EventEmitter(), { id: Math.random(), isDestroyed: () => false, getURL: () => url, getTitle: () => url, loadURL: async () => {}, isLoading: () => false, isLoadingMainFrame: () => false, session: profile, debugger: debuggerApi }) as unknown as WebContents & { debugger: typeof debuggerApi };
}
function fixture(methods?: Record<string, HostMethod>) {
  const backend = new ElectronBackend({
    profile: scope => sessions[scope.profileId as 'home' | 'work'],
    createPage: async () => { throw new Error('not used'); },
    pageModuleSource: '',
    methods,
  });
  const page = (scope: PageScope, url: string, meta: Record<string, unknown> = {}) => {
    const wc = contents(sessions[scope.profileId as 'home' | 'work'], url);
    return { id: backend.register({ scope, url, title: url, contents: wc, close: async () => {}, ...meta }), wc };
  };
  const run = (session: string, action: string, params: Record<string, unknown> = {}) => backend.command(action as never, { session, ...params });
  return { backend, page, run };
}

describe('browser targets beyond tabs', () => {
  it('lists extension surfaces with their extension and opener, and filters by kind', async () => {
    const { backend, page, run } = fixture();
    const site = page(home, 'https://vault.example/');
    page(home, 'chrome-extension://bw/popup.html', { kind: 'extension_popup', extensionId: 'bw', extensionName: 'Bitwarden', opener: site.id });
    backend.bindSession('mcp:s', home);
    const all = (await run('mcp:s', 'user-tabs')).data as { items: Array<Record<string, unknown>> };
    expect(all.items).toHaveLength(2);
    const popups = (await run('mcp:s', 'user-tabs', { kind: 'extension_popup' })).data as { items: Array<Record<string, unknown>> };
    expect(popups.items).toEqual([expect.objectContaining({ kind: 'extension_popup', extensionId: 'bw', extensionName: 'Bitwarden', openerTabId: 1, url: 'chrome-extension://bw/popup.html' })]);
    expect(all.items.find(item => item.url === 'https://vault.example/')).not.toHaveProperty('kind');
    expect(((await run('mcp:s', 'user-tabs', { query: 'bitwarden' })).data as { items: unknown[] }).items).toHaveLength(1);
    expect(backend.registry.list(home).find(p => p.kind === 'extension_popup')).toMatchObject({ extensionName: 'Bitwarden', opener: site.id });
  });

  it('rejects target metadata the host cannot mean', () => {
    const { page } = fixture();
    const other = page(work, 'https://w.example/');
    expect(() => page(home, 'chrome-extension://x/p.html', { kind: 'extension_popup' })).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
    expect(() => page(home, 'https://a/', { kind: 'sidebar' })).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
    expect(() => page(home, 'https://a/', { opener: other.id })).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
  });

  it('claims targets an action opened and reports them in openedTabs', async () => {
    const { backend, page, run } = fixture();
    const site = page(home, 'https://login.example/');
    backend.bindSession('mcp:s', home);
    await backend.registry.acquire('mcp:s', site.id);
    let popup = '';
    (backend as unknown as { drivers: Map<string, unknown> }).drivers.set(site.id, {
      act: async () => {
        popup = page(home, 'chrome-extension://op/inline.html', { kind: 'extension_window', extensionId: 'op', extensionName: '1Password', opener: site.id }).id;
        page(home, 'https://unrelated.example/');
        return { ok: true, kind: 'click' };
      },
      ready: async () => {},
      agentTurn: (run: () => Promise<unknown>) => run(),
      dispose() {},
    });
    const result = (await run('mcp:s', 'act', { page: site.id, act: { kind: 'click', target: { ref: 'e1' } } })).data as { openedTabs: unknown[] };
    expect(result.openedTabs).toEqual([{ page: popup, tabId: 2, url: 'chrome-extension://op/inline.html', title: 'chrome-extension://op/inline.html', kind: 'extension_window', extensionId: 'op', extensionName: '1Password' }]);
    expect(backend.registry.owned('mcp:s').map(p => p.id)).toEqual([site.id, popup]);
  });
});

describe('host browser methods through chrome.call', () => {
  it('passes the session scope, checks arity, and lists host methods with the built-ins', async () => {
    const getAll = vi.fn(async (scope: PageScope) => [{ id: 'bw', name: 'Bitwarden', enabled: true, scope: scope.profileId }]);
    const { backend, run } = fixture({ 'management.getAll': { args: [], description: 'Installed extensions in this profile.', call: getAll } });
    backend.bindSession('mcp:s', work);
    expect((await run('mcp:s', 'chrome-call', { chromeMethod: 'management.getAll', chromeArgs: [] })).data).toEqual([{ id: 'bw', name: 'Bitwarden', enabled: true, scope: 'work' }]);
    expect(getAll).toHaveBeenCalledWith(work, [], expect.objectContaining({ sessionId: 's' }));
    await expect(run('mcp:s', 'chrome-call', { chromeMethod: 'management.getAll', chromeArgs: [1] })).rejects.toMatchObject({ code: 'invalid_args' });
    const all = (await run('mcp:s', 'chrome-describe', { chromeMethod: '*' })).data as { members: Array<{ member: string }> };
    expect(all.members.map(m => m.member)).toEqual(expect.arrayContaining(['management.getAll', 'tabs.query', 'cookies.get']));
    expect((await run('mcp:s', 'chrome-describe', { chromeMethod: 'management.getAll' })).data).toMatchObject({ available: true, args: [] });
    await expect(run('mcp:s', 'chrome-call', { chromeMethod: 'management.uninstall', chromeArgs: ['bw'] })).rejects.toMatchObject({ code: 'capability_unavailable', hint: expect.stringContaining('management.getAll') });
  });

  it('turns { page } into a claimed target the model can use', async () => {
    let opened = '';
    const { backend, page, run } = fixture({
      'action.openPopup': { args: ['extensionId', 'options?'], description: 'Open an extension popup.', call: (scope, [id]) => {
        opened = page(scope, `chrome-extension://${id}/popup.html`, { kind: 'extension_popup', extensionId: id, extensionName: 'Bitwarden' }).id;
        return { page: opened, kind: 'popup' };
      } },
    });
    backend.bindSession('mcp:s', home);
    const result = (await run('mcp:s', 'chrome-call', { chromeMethod: 'action.openPopup', chromeArgs: ['bw'] })).data;
    expect(result).toEqual({ tab: opened, tabId: 1, url: 'chrome-extension://bw/popup.html', title: 'chrome-extension://bw/popup.html', kind: 'extension_popup', extensionId: 'bw', extensionName: 'Bitwarden' });
    expect(backend.registry.owned('mcp:s').map(p => p.id)).toEqual([opened]);
  });

  it('lets a host method move the session to another profile', async () => {
    const { backend, page, run } = fixture({
      'kaze.spaces.switch': { args: ['spaceId'], description: 'Switch space.', call: (_scope, _args, ctx) => ctx.setScope(work) },
    });
    const x = page(home, 'https://x.com/');
    backend.bindSession('mcp:s', home);
    await backend.registry.acquire('mcp:s', x.id);
    expect((await run('mcp:s', 'chrome-call', { chromeMethod: 'kaze.spaces.switch', chromeArgs: ['s2'] })).data).toEqual({ changed: true, released: [x.id] });
    expect(backend.registry.scope('mcp:s')).toEqual(work);
  });

  it('refuses host methods that would shadow built-ins or are malformed', () => {
    expect(() => fixture({ 'tabs.query': { args: [], description: '', call: () => [] } })).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
    expect(() => fixture({ install: { args: [], description: '', call: () => [] } })).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
  });

  it('wraps host failures as chrome_api_error', async () => {
    const { backend, run } = fixture({ 'downloads.search': { args: ['query?'], description: 'Search downloads.', call: () => { throw new Error('boom'); } } });
    backend.bindSession('mcp:s', home);
    await expect(run('mcp:s', 'chrome-call', { chromeMethod: 'downloads.search', chromeArgs: [] })).rejects.toMatchObject({ code: 'chrome_api_error', message: expect.stringContaining('boom') });
  });
});

describe('pending browser decisions', () => {
  it('validates answers, calls the host, and drops the item once applied', async () => {
    const { backend, run } = fixture();
    backend.bindSession('mcp:s', home);
    backend.bindSession('mcp:other', work);
    const resolve = vi.fn(async () => {});
    const id = backend.addPending(home, { kind: 'extension_install', title: 'Install "Bitwarden"', detail: { extensionId: 'bw', permissions: ['storage'] }, choices: ['accept', 'cancel'] }, resolve);
    expect((await run('mcp:s', 'pending-list')).data).toEqual([expect.objectContaining({ id, kind: 'extension_install', choices: ['accept', 'cancel'] })]);
    expect((await run('mcp:other', 'pending-list')).data).toEqual([]);
    await expect(run('mcp:s', 'pending-resolve', { pendingId: id, answer: { choice: 'yes' } })).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(run('mcp:s', 'pending-resolve', { pendingId: id, answer: { choice: 'accept', extra: 1 } })).rejects.toMatchObject({ code: 'invalid_args' });
    expect(resolve).not.toHaveBeenCalled();
    const done = (await run('mcp:s', 'pending-resolve', { pendingId: id, answer: { choice: 'accept' } })).data as { resolved: { id: string }; pending: unknown[] };
    expect(resolve).toHaveBeenCalledWith({ choice: 'accept' });
    expect(done).toMatchObject({ resolved: { id }, pending: [] });
    await expect(run('mcp:s', 'pending-resolve', { pendingId: id, answer: { choice: 'accept' } })).rejects.toMatchObject({ code: 'pending_not_found' });
  });

  it('checks required fields and keeps the item when the host fails', async () => {
    const { backend, run } = fixture();
    backend.bindSession('mcp:s', home);
    let fail = true;
    const id = backend.addPending(home, { kind: 'http_auth', title: 'Sign in to proxy.example', choices: ['submit', 'cancel'], fields: { username: { type: 'string', required: true }, password: { type: 'string', required: true } } }, async () => { if (fail) throw new Error('gone'); });
    await expect(run('mcp:s', 'pending-resolve', { pendingId: id, answer: { choice: 'submit', username: 'a' } })).rejects.toMatchObject({ code: 'invalid_args', message: expect.stringContaining('password') });
    await expect(run('mcp:s', 'pending-resolve', { pendingId: id, answer: { choice: 'submit', username: 'a', password: 'b' } })).rejects.toMatchObject({ code: 'pending_resolve_failed' });
    expect(backend.pendingFor('mcp:s')).toHaveLength(1);
    fail = false;
    await run('mcp:s', 'pending-resolve', { pendingId: id, answer: { choice: 'submit', username: 'a', password: 'b' } });
    expect(backend.pendingFor('mcp:s')).toEqual([]);
  });

  it('hides page items from sessions that cannot use the page and drops them with the page', async () => {
    const { backend, page } = fixture();
    const x = page(home, 'https://x.com/');
    backend.bindSession('mcp:a', home);
    backend.bindSession('mcp:b', home);
    await backend.registry.acquire('mcp:a', x.id);
    const id = backend.addPending(home, { kind: 'permission', title: 'x.com wants notifications', choices: ['allow', 'deny'], page: x.id }, () => {});
    expect(backend.pendingFor('mcp:a')).toEqual([expect.objectContaining({ id, tab: x.id, tabId: 1 })]);
    expect(backend.pendingFor('mcp:b')).toEqual([]);
    expect(backend.removePending('nope')).toBe(false);
    backend.unregister(x.id);
    expect(backend.pendingFor('mcp:a')).toEqual([]);
  });

  it('rejects malformed host items', () => {
    const { backend } = fixture();
    expect(() => backend.addPending(home, { kind: 'popup' as never, title: 't', choices: ['ok'] }, () => {})).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
    expect(() => backend.addPending(home, { kind: 'permission', title: 't' }, () => {})).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
    expect(() => backend.addPending(home, { kind: 'permission', title: 't', choices: ['ok'], page: 'missing' }, () => {})).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
    expect(() => backend.removePending(backend.addPending(home, { kind: 'device_chooser', title: 'x.com wants a serial port', choices: ['dev-1', 'cancel'] }, () => {}))).not.toThrow();
  });

  it('turns page dialogs into pending items answered through the debugger', async () => {
    const { backend, page, run } = fixture();
    const x = page(home, 'https://upload.example/');
    backend.bindSession('mcp:s', home);
    await backend.registry.acquire('mcp:s', x.id);
    await run('mcp:s', 'dialog', { page: x.id, dialogOp: 'get' });
    const native = x.wc.debugger;
    native.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Name?', defaultPrompt: 'me', url: 'https://upload.example/' }, '');
    const [dialog] = backend.pendingFor('mcp:s');
    expect(dialog).toMatchObject({ kind: 'js_dialog', choices: ['accept', 'dismiss'], fields: { text: { type: 'string' } }, detail: { message: 'Name?', defaultPrompt: 'me' } });
    await run('mcp:s', 'pending-resolve', { pendingId: dialog.id, answer: { choice: 'accept', text: 'Ada' } });
    expect(native.sendCommand).toHaveBeenCalledWith('Page.handleJavaScriptDialog', { accept: true, promptText: 'Ada' }, undefined);
    native.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' }, '');
    expect(backend.pendingFor('mcp:s')).toHaveLength(1);
    native.emit('message', {}, 'Page.javascriptDialogClosed', { result: true }, '');
    expect(backend.pendingFor('mcp:s')).toEqual([]);
  });
});

describe('file choosers', () => {
  /** A page whose debugger knows three file inputs: 42 (video/*), 7 (multiple), 9 (webkitdirectory). */
  async function upload(options: { waitMs?: number } = {}) {
    const backend = new ElectronBackend({
      profile: scope => sessions[scope.profileId as 'home' | 'work'],
      createPage: async () => { throw new Error('not used'); },
      pageModuleSource: '',
      fileChooserWaitMs: options.waitMs ?? 60_000,
    });
    const wc = contents(sessions.home, 'https://upload.example/');
    const id = backend.register({ scope: home, url: 'https://upload.example/', title: 'Upload', contents: wc, close: async () => {} });
    backend.bindSession('mcp:s', home);
    await backend.registry.acquire('mcp:s', id);
    const native = wc.debugger;
    const attributes: Record<number, string[]> = { 42: ['type', 'file', 'accept', 'video/*'], 7: ['type', 'file', 'multiple', ''], 9: ['type', 'file', 'webkitdirectory', ''] };
    native.sendCommand.mockImplementation(async (method: string, params?: any) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root' } } };
      if (method === 'DOM.describeNode') { if (!attributes[params.backendNodeId]) throw new Error('No node with given id found'); return { node: { attributes: attributes[params.backendNodeId] } }; }
      if (method === 'DOM.resolveNode') return { object: { objectId: `node-${params.backendNodeId}` } };
      if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
      return {};
    });
    const run = (action: string, params: Record<string, unknown> = {}) => backend.command(action as never, { session: 'mcp:s', page: id, ...params });
    const intercepts = () => native.sendCommand.mock.calls.filter(([method]) => method === 'Page.setInterceptFileChooserDialog').map(([, params, session]) => [(params as { enabled: boolean }).enabled, session]);
    const opened = (backendNodeId: number, mode = 'selectSingle', more: Record<string, unknown> = {}) => native.emit('message', {}, 'Page.fileChooserOpened', { frameId: 'root', mode, backendNodeId, ...more }, '');
    const nativeOpens = () => native.sendCommand.mock.calls.filter(([method]) => method === 'Runtime.callFunctionOn').map(([, params]) => params);
    const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise(resolve => setImmediate(resolve)); };
    return { backend, id, native, run, intercepts, opened, nativeOpens, settle };
  }

  it('intercepts only while the agent acts on the page: your own clicks get the OS file dialog', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { native, run, intercepts } = await upload();
      await run('dialog', { dialogOp: 'get' });
      // Attached (the agent holds the tab), but not acting: nothing intercepted.
      expect(intercepts()).toEqual([]);
      await run('cdp', { cdpMethod: 'Input.dispatchMouseEvent', cdpParams: { type: 'mouseReleased' } });
      expect(intercepts()).toEqual([[true, undefined]]);
      // An out-of-process frame attached during the turn asks its own target.
      native.emit('message', {}, 'Target.attachedToTarget', { targetInfo: { targetId: 'oopif' }, sessionId: 'S1' }, '');
      expect(intercepts()).toEqual([[true, undefined], [true, 'S1']]);
      // Within the grace period a next action keeps it on, without toggling.
      await vi.advanceTimersByTimeAsync(500);
      await run('cdp', { cdpMethod: 'Runtime.evaluate', cdpParams: { expression: '1' } });
      expect(intercepts()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(intercepts()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(intercepts()).toEqual([[true, undefined], [true, 'S1'], [false, undefined], [false, 'S1']]);
      // A frame attached while the agent is idle is left alone.
      native.emit('message', {}, 'Target.attachedToTarget', { targetInfo: { targetId: 'oopif2' }, sessionId: 'S2' }, '');
      expect(intercepts()).toHaveLength(4);
    } finally { vi.useRealTimers(); }
  });

  it('makes a chooser the agent opened one pending item with what the input accepts, answered with files', async () => {
    const { backend, native, run, opened, settle } = await upload();
    await run('act', { act: { kind: 'click' } }).catch(() => {});
    opened(42); await settle();
    const [chooser] = backend.pendingFor('mcp:s');
    expect(chooser).toMatchObject({ kind: 'file_chooser', title: 'The page asks for a file (accepts video/*)', detail: { mode: 'selectSingle', accept: 'video/*' }, choices: ['select', 'cancel', 'user'], fields: { files: { type: 'string[]' } } });
    await expect(run('pending-resolve', { pendingId: chooser.id, answer: { choice: 'select', files: ['relative.mp4'] } })).rejects.toMatchObject({ code: 'invalid_args' });
    await expect(run('pending-resolve', { pendingId: chooser.id, answer: { choice: 'select', files: ['/a.mp4', '/b.mp4'] } })).rejects.toMatchObject({ code: 'invalid_args' });
    await run('pending-resolve', { pendingId: chooser.id, answer: { choice: 'select', files: ['/tmp/clip.mp4'] } });
    expect(native.sendCommand).toHaveBeenCalledWith('DOM.setFileInputFiles', { files: ['/tmp/clip.mp4'], backendNodeId: 42 }, undefined);
    expect(backend.pendingFor('mcp:s')).toEqual([]);

    opened(7, 'selectMultiple'); await settle();
    expect(backend.pendingFor('mcp:s')).toEqual([expect.objectContaining({ title: 'The page asks for files', detail: { mode: 'selectMultiple' } })]);
    opened(9); await settle();
    // One chooser per tab: the newer replaces the older; a directory input says so.
    expect(backend.pendingFor('mcp:s')).toEqual([expect.objectContaining({ title: 'The page asks for a folder', detail: { mode: 'selectFolder' } })]);
    const [folder] = backend.pendingFor('mcp:s');
    await expect(run('pending-resolve', { pendingId: folder.id, answer: { choice: 'select', files: ['/a', '/b'] } })).rejects.toMatchObject({ code: 'invalid_args', message: 'This input takes one folder' });
    await run('pending-resolve', { pendingId: folder.id, answer: { choice: 'cancel' } });
    expect(backend.pendingFor('mcp:s')).toEqual([]);
    // A showOpenFilePicker() chooser has no input to answer: nothing pending. Nor one whose input is already gone.
    native.emit('message', {}, 'Page.fileChooserOpened', { frameId: 'root', mode: 'selectSingle' }, '');
    opened(1234); await settle();
    expect(backend.pendingFor('mcp:s')).toEqual([]);
  });

  it('drops a waiting chooser when its document goes: navigation, its frame detached, its target gone, the tab let go', async () => {
    const { backend, id, native, run, opened, settle } = await upload();
    await run('dialog', { dialogOp: 'get' });
    const waiting = () => backend.pendingFor('mcp:s').length;
    opened(42); await settle(); expect(waiting()).toBe(1);
    native.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'child', parentId: 'root' } }, '');
    expect(waiting()).toBe(1);
    native.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'root' } }, '');
    expect(waiting()).toBe(0);

    native.emit('message', {}, 'Page.fileChooserOpened', { frameId: 'child', mode: 'selectSingle', backendNodeId: 42 }, '');
    await settle(); expect(waiting()).toBe(1);
    native.emit('message', {}, 'Page.frameDetached', { frameId: 'child' }, '');
    expect(waiting()).toBe(0);

    native.emit('message', {}, 'Page.fileChooserOpened', { frameId: 'oopif', mode: 'selectSingle', backendNodeId: 42 }, 'S1');
    await settle(); expect(waiting()).toBe(1);
    native.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'S1' }, '');
    expect(waiting()).toBe(0);

    opened(42); await settle(); expect(waiting()).toBe(1);
    backend.registry.release('mcp:s', id);
    expect(backend.pendingFor('mcp:s')).toEqual([]);
    expect(backend.pending.list(home, () => true)).toEqual([]);
  });

  it('opens the input in the OS file dialog for the user when asked to, or when the agent leaves it unanswered', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { backend, run, opened, nativeOpens, settle, intercepts } = await upload({ waitMs: 30_000 });
      await run('cdp', { cdpMethod: 'Input.dispatchMouseEvent', cdpParams: { type: 'mouseReleased' } });
      opened(42); await settle();
      const [chooser] = backend.pendingFor('mcp:s');
      // Still the agent's turn (grace): opening it now would only be intercepted again; it waits for the turn to end.
      await run('pending-resolve', { pendingId: chooser.id, answer: { choice: 'user' } });
      expect(backend.pendingFor('mcp:s')).toEqual([]);
      expect(nativeOpens()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000); await settle();
      expect(intercepts().at(-1)).toEqual([false, undefined]);
      expect(nativeOpens()).toEqual([expect.objectContaining({ objectId: 'node-42', userGesture: true })]);

      // Unanswered: after the wait it is the user's.
      opened(7, 'selectMultiple'); await settle();
      expect(backend.pendingFor('mcp:s')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(backend.pendingFor('mcp:s')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1); await settle();
      expect(backend.pendingFor('mcp:s')).toEqual([]);
      expect(nativeOpens()).toEqual([expect.objectContaining({ objectId: 'node-42' }), expect.objectContaining({ objectId: 'node-7', userGesture: true })]);

      // Answered in time: the timer does nothing later.
      opened(42); await settle();
      await run('pending-resolve', { pendingId: backend.pendingFor('mcp:s')[0].id, answer: { choice: 'cancel' } });
      await vi.advanceTimersByTimeAsync(60_000); await settle();
      expect(nativeOpens()).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
});

describe('page frozen by a JavaScript dialog', () => {
  it('ends the command that opened it at once and fails later ones fast until it is answered', async () => {
    const { backend, page, run } = fixture();
    const x = page(home, 'https://confirm.example/');
    backend.bindSession('mcp:s', home);
    await backend.registry.acquire('mcp:s', x.id);
    await run('mcp:s', 'dialog', { page: x.id, dialogOp: 'get' });
    const native = x.wc.debugger;
    native.sendCommand.mockImplementation(async (method: string) => method === 'Input.dispatchMouseEvent' ? new Promise(() => {}) : method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'root' } } } : {});
    const click = run('mcp:s', 'cdp', { page: x.id, cdpMethod: 'Input.dispatchMouseEvent', cdpParams: { type: 'mouseReleased' } });
    native.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete?' }, '');
    await expect(click).rejects.toMatchObject({ code: 'dialog_open', data: expect.objectContaining({ dialog: expect.objectContaining({ type: 'confirm', message: 'Delete?' }) }) });
    await expect(run('mcp:s', 'cdp', { page: x.id, cdpMethod: 'Runtime.evaluate', cdpParams: { expression: '1' } })).rejects.toMatchObject({ code: 'dialog_open' });
    const [item] = backend.pendingFor('mcp:s');
    await run('mcp:s', 'pending-resolve', { pendingId: item.id, answer: { choice: 'accept' } });
    native.emit('message', {}, 'Page.javascriptDialogClosed', { result: true }, '');
    await expect(run('mcp:s', 'cdp', { page: x.id, cdpMethod: 'Runtime.evaluate', cdpParams: { expression: '1' } })).resolves.toBeDefined();
  });
});

describe('embedded js session', () => {
  it('shows open decisions in every js result and answers them from js', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
    const { createEmbeddedBrowser } = await import('../src/embedded/index.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'embedded-pending-'));
    const embedded = await createEmbeddedBrowser({ dataDir: dir, execution: 'trusted-node', browser: {
      profile: scope => sessions[scope.profileId as 'home' | 'work'], createPage: async () => { throw new Error('not used'); }, pageModuleSource: '',
      methods: { 'management.getAll': { args: [], description: 'Installed extensions.', call: () => [{ id: 'bw', name: 'Bitwarden' }] } },
    } });
    try {
      const session = embedded.createSession(home);
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      await session.server.connect(serverT);
      const client = new Client({ name: 'test', version: '0' });
      await client.connect(clientT);
      const { runCode } = await import('./helpers/results.js');
      const js = runCode(client);
      const answers: unknown[] = [];
      const id = embedded.addPending(home, { kind: 'permission', title: 'meet.example wants the camera', detail: { origin: 'https://meet.example' }, choices: ['allow', 'deny'] }, answer => { answers.push(answer); });
      const first = await js('await chrome.call("management.getAll", [])');
      expect(first.value, first.text).toEqual([{ id: 'bw', name: 'Bitwarden' }]);
      expect(first.meta?.pending).toMatchObject([{ id, kind: 'permission', title: 'meet.example wants the camera', choices: ['allow', 'deny'] }]);
      expect(first.sections['Waiting for a decision']).toContain('meet.example wants the camera');
      const done = await js(`await pending.resolve(${JSON.stringify(id)}, { choice: 'allow' })`);
      expect(done.isError, done.text).toBe(false);
      expect(done.value).toMatchObject({ resolved: { id }, pending: [] });
      expect(done.meta?.pending).toBeUndefined();
      expect(done.sections).not.toHaveProperty('Waiting for a decision');
      expect(answers).toEqual([{ choice: 'allow' }]);
      expect(embedded.getPending(home)).toEqual([]);
      const forget = embedded.addSecrets(['stored-task-pass']);
      expect((await js('"login with stored-task-pass"')).value).toBe('login with [redacted secret]');
      expect(embedded.redact('note: stored-task-pass')).toBe('note: [redacted secret]');
      forget();
      expect((await js('"login with stored-task-pass"')).value).toBe('login with stored-task-pass');
      expect(embedded.redact('note: stored-task-pass')).toBe('note: stored-task-pass');
      await session.close();
    } finally {
      await embedded.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('one scope across profiles', () => {
  const all: PageScope = { workspaceId: 'kaze', profileId: 'all' };
  const store = (name: string) => ({ cookies: { get: vi.fn(async () => [{ name, value: name }]) } }) as unknown as Session;
  it('keeps each page in its own profile for cookies and tells createPage which session opens it', async () => {
    const a = store('a'), b = store('b'), fallback = store('default');
    const profile = vi.fn(() => fallback);
    const created: unknown[] = [];
    const backend = new ElectronBackend({
      profile,
      createPage: async (scope, ctx) => { created.push({ scope, ctx }); throw new Error('stop'); },
      pageModuleSource: '',
    });
    const register = (session: Session, url: string, space: string) => backend.register({ scope: all, url, title: url, contents: contents(session, url), close: async () => {}, space });
    register(a, 'https://a.example/', 'Personal');
    const workPage = register(b, 'https://b.example/', 'Work · Profile B');
    backend.bindSession('mcp:s', all);
    const run = (action: string, params: Record<string, unknown> = {}) => backend.command(action as never, { session: 'mcp:s', ...params });
    const tabs = (await run('user-tabs')).data as { items: Array<{ tabId: number; space?: string }> };
    expect(tabs.items.map(t => t.space)).toEqual(['Personal', 'Work · Profile B']);
    expect(((await run('user-tabs', { query: 'profile b' })).data as { items: unknown[] }).items).toHaveLength(1);
    const call = (method: string, args: unknown[]) => run('chrome-call', { chromeMethod: method, chromeArgs: args });
    const workTab = tabs.items[1].tabId;
    expect((await call('cookies.getAll', [{ tabId: workTab, url: 'https://b.example/' }])).data).toEqual([{ name: 'b', value: 'b' }]);
    expect((b.cookies.get as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith({ url: 'https://b.example/' });
    expect((await call('cookies.getAll', [{ url: 'https://x.example/' }])).data).toEqual([{ name: 'default', value: 'default' }]);
    expect(profile).toHaveBeenCalledWith(all, { sessionId: 's' });
    expect((await run('cookies', { page: workPage, url: 'https://b.example/' })).data).toEqual([{ name: 'b', value: 'b' }]);
    await expect(call('cookies.getAll', [{ tabId: 999 }])).rejects.toMatchObject({ code: 'page_unavailable' });
    await expect(call('tabs.create', [{ url: 'https://c.example/' }])).rejects.toThrow();
    expect(created).toEqual([{ scope: all, ctx: { sessionId: 's' } }]);
  });
});

describe('host failures', () => {
  it('keep the code of a page error', async () => {
    const { hostFailure } = await import('../src/electron/registry.js');
    const { ActError } = await import('../src/shared/engine.js');
    const e = hostFailure(new ActError('selector_ambiguous', 'label "Password" is ambiguous', 'Pick by ref.', { candidates: [{ ref: 'e1' }] }), 'act', { tab: 't1' });
    expect(e).toMatchObject({ code: 'selector_ambiguous', hint: 'Pick by ref.', data: { candidates: [{ ref: 'e1' }], tab: 't1', phase: 'act' } });
    expect(hostFailure(new Error('boom'), 'act').code).toBe('host_callback_failed');
  });
});

describe('secret capture', () => {
  it('registers a frame preload and accepts reports only from that session', async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { EventEmitter } = await import('node:events');
    const { captureSecrets, SECRET_CAPTURE_CHANNEL } = await import('../src/electron/secret-capture.js');
    const dir = mkdtempSync(path.join(tmpdir(), 'capture-'));
    const ipc = new EventEmitter();
    const registered: unknown[] = []; const unregistered: string[] = [];
    const session = { registerPreloadScript: (s: unknown) => { registered.push(s); return 'p1'; }, unregisterPreloadScript: (id: string) => { unregistered.push(id); } };
    const got: string[][] = [];
    const stop = captureSecrets(ipc as never, session as never, dir, v => got.push(v));
    expect(registered).toEqual([{ type: 'frame', filePath: path.join(dir, 'secret-capture-preload.js') }]);
    expect(readFileSync(path.join(dir, 'secret-capture-preload.js'), 'utf8')).toContain(SECRET_CAPTURE_CHANNEL);
    ipc.emit(SECRET_CAPTURE_CHANNEL, { sender: { session } }, ['Usr 4471&pw', 7]);
    ipc.emit(SECRET_CAPTURE_CHANNEL, { sender: { session: {} } }, ['other-profile']);
    expect(got).toEqual([['Usr 4471&pw']]);
    stop();
    ipc.emit(SECRET_CAPTURE_CHANNEL, { sender: { session } }, ['after-stop']);
    expect(got).toHaveLength(1);
    expect(unregistered).toEqual(['p1']);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('remote sessions', () => {
  const remote = () => {
    const f = fixture();
    f.backend.bindSession('mcp:r', home, { caller: 'remote' });
    f.backend.bindSession('mcp:l', home);
    return f;
  };

  it('refuses commands that reach this computer, at the command boundary', async () => {
    const { page, run } = remote();
    const site = page(home, 'https://site.example/');
    await run('mcp:r', 'claim', { claim: { tabId: 1 } });
    for (const [action, params] of [
      ['cookies', {}], ['chrome-call', { chromeMethod: 'cookies.getAll', chromeArgs: [{}] }], ['chrome-describe', { chromeMethod: '*' }],
      ['stream-watch', { streamSource: 'chrome', eventName: 'tabs.onCreated' }], ['extension-logs', {}], ['wait-download', {}],
      ['act', { page: site.id, act: { kind: 'upload', target: { selector: 'input' }, files: ['/etc/passwd'] } }],
      ['navigate', { page: site.id, url: 'file:///etc/passwd' }], ['navigate', { page: site.id, url: 'chrome://settings' }],
      ['tabs', { op: 'new', url: 'file:///etc/passwd' }],
      ['cdp', { page: site.id, cdpMethod: 'DOM.setFileInputFiles', cdpParams: { files: ['/etc/passwd'] } }],
      ['cdp', { page: site.id, cdpMethod: 'Network.getAllCookies' }],
    ] as const) await expect(run('mcp:r', action, params), `${action} ${JSON.stringify(params)}`).rejects.toMatchObject({ code: 'not_available_remotely' });
    await expect(run('mcp:r', 'cdp', { page: site.id, cdpMethod: 'Runtime.evaluate', cdpParams: { expression: '1' } })).resolves.toBeDefined();
    // The same commands are a local session's to use.
    await expect(run('mcp:l', 'chrome-describe', { chromeMethod: '*' })).resolves.toBeDefined();
  });

  it('sees and uses web pages only, by their current address', async () => {
    const { backend, page, run } = remote();
    const site = page(home, 'https://site.example/');
    page(home, 'chrome-extension://bw/popup.html', { kind: 'extension_popup', extensionId: 'bw', extensionName: 'Bitwarden' });
    page(home, 'kaze://settings');
    const items = ((await run('mcp:r', 'user-tabs')).data as { items: Array<{ url: string }> }).items;
    expect(items.map(item => item.url)).toEqual(['https://site.example/']);
    expect(((await run('mcp:l', 'user-tabs')).data as { items: unknown[] }).items).toHaveLength(3);
    await expect(run('mcp:r', 'claim', { claim: { tabId: 2 } })).rejects.toMatchObject({ code: 'tab_not_found' });
    await run('mcp:r', 'claim', { claim: { tabId: 1 } });
    expect(backend.isRemoteHeld(site.wc)).toBe(true);
    // The page navigated itself to a local address: the tab is no longer one a remote session may drive.
    (site.wc as unknown as { getURL: () => string }).getURL = () => 'file:///home/user/notes.html';
    await expect(run('mcp:r', 'exec', { page: site.id, code: '1' })).rejects.toMatchObject({ code: 'not_available_remotely' });
  });

  it('answers page dialogs and HTTP logins only; the rest stays with the user', async () => {
    const { backend, run } = remote();
    const permission = backend.addPending(home, { kind: 'permission', title: 'x.com wants the camera', choices: ['allow', 'deny'] }, () => {});
    const files = backend.addPending(home, { kind: 'file_chooser', title: 'Choose a file', choices: ['select', 'cancel'] }, () => {});
    const login = vi.fn();
    const auth = backend.addPending(home, { kind: 'http_auth', title: 'Sign in to proxy', choices: ['submit', 'cancel'], fields: { username: { type: 'string', required: true }, password: { type: 'string', required: true } } }, login);
    expect(backend.pendingFor('mcp:r').map(item => item.id)).toEqual([auth]);
    expect(backend.pendingFor('mcp:l').map(item => item.id).sort()).toEqual([permission, files, auth].sort());
    await expect(run('mcp:r', 'pending-resolve', { pendingId: permission, answer: { choice: 'allow' } })).rejects.toMatchObject({ code: 'not_available_remotely' });
    await expect(run('mcp:r', 'pending-resolve', { pendingId: files, answer: { choice: 'cancel' } })).rejects.toMatchObject({ code: 'not_available_remotely' });
    await run('mcp:r', 'pending-resolve', { pendingId: auth, answer: { choice: 'submit', username: 'a', password: 'b' } });
    expect(login).toHaveBeenCalled();
  });
});

describe('what every session holds, and pinned tabs', () => {
  it('counts tabs held by any session in any scope, as a number only', async () => {
    const { backend, page } = fixture();
    const a = page(home, 'https://a.example/');
    const b = page(work, 'https://b.example/');
    page(home, 'https://free.example/');
    backend.bindSession('mcp:one', home);
    backend.bindSession('mcp:two', work);
    expect(backend.claimedTabs()).toBe(0);
    await backend.registry.acquire('mcp:one', a.id);
    await backend.registry.acquire('mcp:two', b.id);
    expect(backend.claimedTabs()).toBe(2);
    backend.registry.release('mcp:one', a.id);
    expect(backend.claimedTabs()).toBe(1);
  });

  it('reports pinned in user.tabs() and chrome tabs.query, follows updatePage, and filters on it', async () => {
    const { backend, page, run } = fixture();
    const pinned = page(home, 'https://mail.example/', { pinned: true });
    const plain = page(home, 'https://news.example/');
    backend.bindSession('mcp:s', home);
    const items = ((await run('mcp:s', 'user-tabs')).data as { items: Array<Record<string, unknown>> }).items;
    expect(Object.fromEntries(items.map(t => [t.url, t.pinned]))).toEqual({ 'https://mail.example/': true, 'https://news.example/': false });
    const query = async (q: Record<string, unknown> = {}) => (await run('mcp:s', 'chrome-call', { chromeMethod: 'tabs.query', chromeArgs: [q] })).data as Array<Record<string, unknown>>;
    expect((await query()).map(t => t.pinned)).toEqual([true, false]);
    expect((await query({ pinned: true })).map(t => t.url)).toEqual(['https://mail.example/']);
    backend.registry.update(plain.id, { pinned: true });
    backend.registry.update(pinned.id, { pinned: false });
    expect((await query({ pinned: true })).map(t => t.url)).toEqual(['https://news.example/']);
    expect(backend.registry.list(home).map(p => p.pinned)).toEqual([false, true]);
    expect(() => page(home, 'https://x.example/', { pinned: 'yes' })).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
  });
});

describe('leftover agent tabs and conditional close', () => {
  const items = async (run: ReturnType<typeof fixture>['run'], session: string) => ((await run(session, 'user-tabs')).data as { items: Array<{ tabId: number; url: string; origin: string }> }).items;
  const origins = async (run: ReturnType<typeof fixture>['run'], session: string) => Object.fromEntries((await items(run, session)).map(tab => [tab.url, tab.origin]));

  it('leaves a tab an ended session could not close visible as an agent tab, and tells it from one handed back', async () => {
    const { backend, page, run } = fixture();
    page(home, 'https://user.example/');
    backend.bindSession('mcp:a', home); backend.bindSession('mcp:b', home);
    let stuck = true;
    const open = (url: string) => backend.registry.register({ scope: home, url, contents: contents(sessions.home, url), close: async () => { if (stuck) throw new Error('window is busy'); } }, 'mcp:a');
    open('https://leak.example/');
    await run('mcp:a', 'tabs', { op: 'release', page: open('https://given.example/') });
    expect(await origins(run, 'mcp:b')).toEqual({ 'https://user.example/': 'user', 'https://given.example/': 'user' });
    await backend.closeSession('mcp:a');
    expect(backend.claimedTabs()).toBe(0);
    expect(await origins(run, 'mcp:b')).toEqual({ 'https://user.example/': 'user', 'https://given.example/': 'user', 'https://leak.example/': 'agent' });
    const leak = (await items(run, 'mcp:b')).find(tab => tab.origin === 'agent')!;
    const close = () => run('mcp:b', 'close-user-tabs', { closeTabs: [{ tabId: leak.tabId, expect: { origin: 'agent' } }] });
    expect((await close()).data).toMatchObject({ complete: false, failed: [{ code: 'close_failed' }] });
    expect((await origins(run, 'mcp:b'))['https://leak.example/']).toBe('agent'); // a failed close does not turn it into the user's
    stuck = false;
    expect((await close()).data).toEqual({ complete: true, closed: [leak.tabId], failed: [] });
  });

  it('returns a borrowed leftover to the user instead of closing it', async () => {
    const { backend, run } = fixture();
    const close = vi.fn(async () => { throw new Error('busy'); });
    backend.bindSession('mcp:a', home); backend.bindSession('mcp:b', home);
    backend.registry.register({ scope: home, url: 'https://leak.example/', contents: contents(sessions.home, 'https://leak.example/'), close }, 'mcp:a');
    await backend.closeSession('mcp:a');
    close.mockClear();
    await run('mcp:b', 'claim', { claim: { tabId: 1 } });
    await run('mcp:b', 'session-finalize', {});
    expect(close).not.toHaveBeenCalled();
    expect(await origins(run, 'mcp:b')).toEqual({ 'https://leak.example/': 'user' });
  });

  it('checks each tab at its own turn: one the user pins or activates while the batch runs stays open', async () => {
    const { backend, page, run } = fixture();
    const closed: string[] = [];
    const ids: string[] = [];
    const add = (name: string, onClose = () => {}) => { ids.push(page(home, `https://${name}.example/`, { close: async () => { onClose(); await new Promise(resolve => setTimeout(resolve, 5)); closed.push(name); } }).id); };
    add('one', () => { backend.registry.update(ids[1], { pinned: true }); backend.registry.setActive(home, ids[2]); });
    add('two'); add('three'); add('four');
    backend.bindSession('mcp:s', home);
    const tabs = await items(run, 'mcp:s');
    const result = (await run('mcp:s', 'close-user-tabs', { closeTabs: tabs.map(tab => ({ tabId: tab.tabId, expect: { url: tab.tabId === 4 ? 'https://elsewhere/' : tab.url, active: false, pinned: false, origin: 'user' } })) })).data;
    expect(result).toMatchObject({ complete: false, closed: [1], failed: [
      { tabId: 2, code: 'expectation_failed', mismatch: ['pinned'] }, { tabId: 3, mismatch: ['active'] }, { tabId: 4, mismatch: ['url'] }] });
    expect(closed).toEqual(['one']);
  });

  it('keeps every tab on screen: the active one and those the host says are visible', async () => {
    const { backend, page, run } = fixture();
    const active = page(home, 'https://front.example/');
    page(home, 'https://split.example/', { visible: true });
    const other = page(home, 'https://window2.example/');
    page(home, 'https://hidden.example/');
    backend.registry.setActive(home, active.id); backend.registry.update(other.id, { visible: true });
    backend.bindSession('mcp:s', home);
    const list = (await run('mcp:s', 'user-tabs')).data as { items: Array<{ tabId: number; visible: boolean }> };
    expect(Object.fromEntries(list.items.map(tab => [tab.tabId, tab.visible]))).toEqual({ 1: true, 2: true, 3: true, 4: false });
    backend.registry.update(other.id, { visible: false });
    const result = (await run('mcp:s', 'close-user-tabs', { closeTabs: [1, 2, 3, 4].map(tabId => ({ tabId, expect: { visible: false } })) })).data;
    expect(result).toMatchObject({ closed: [3, 4], failed: [{ tabId: 1, mismatch: ['visible'] }, { tabId: 2, mismatch: ['visible'] }] });
    expect(() => page(home, 'https://x.example/', { visible: 1 })).toThrow(expect.objectContaining({ code: 'host_contract_violation' }));
  });
});

describe('disconnect protection on closeSession / finalize(closing=true)', () => {
  it('releases active, visible, and pinned agent tabs to user on closeSession without calling close or keepOnClose', async () => {
    const events: Array<{ kind: string; page: { handle: string; origin: string; url: string }; sessionId?: string }> = [];
    const { backend, run } = fixture();
    backend.registry.subscribe(e => { if (e.kind === 'tab_released') events.push(e); });
    backend.bindSession('mcp:a', home);
    backend.bindSession('mcp:b', home);

    const closes = new Map<string, ReturnType<typeof vi.fn>>();
    const probes = new Map<string, ReturnType<typeof vi.fn>>();
    const open = (name: string, extra: Record<string, unknown> = {}) => {
      const close = vi.fn(async () => {});
      const keepOnClose = vi.fn(() => false);
      closes.set(name, close);
      probes.set(name, keepOnClose);
      return backend.registry.register({ scope: home, url: `https://${name}.example/`, contents: contents(sessions.home, `https://${name}.example/`), close, keepOnClose, ...extra }, 'mcp:a');
    };

    const activeId = open('active');
    const visibleId = open('visible', { visible: true });
    const pinnedId = open('pinned', { pinned: true });
    const hiddenId = open('hidden');
    backend.registry.setActive(home, activeId);

    const result = (await run('mcp:a', 'session-finalize', { closing: true })).data as { closed: string[]; released: string[]; retained: string[]; failed: unknown[] };
    expect(result).toEqual({ closed: [hiddenId], released: [activeId, visibleId, pinnedId], retained: [], failed: [] });
    expect(closes.get('hidden')).toHaveBeenCalledTimes(1);
    for (const name of ['active', 'visible', 'pinned']) {
      expect(closes.get(name)).not.toHaveBeenCalled();
      expect(probes.get(name)).not.toHaveBeenCalled();
    }
    expect(probes.get('hidden')).toHaveBeenCalledTimes(1);

    expect(events.map(e => ({ handle: e.page.handle, origin: e.page.origin, sessionId: e.sessionId }))).toEqual([
      { handle: activeId, origin: 'user', sessionId: 'a' },
      { handle: visibleId, origin: 'user', sessionId: 'a' },
      { handle: pinnedId, origin: 'user', sessionId: 'a' },
    ]);
    const userTabs = ((await run('mcp:b', 'user-tabs')).data as { items: Array<{ url: string; origin: string }> }).items;
    expect(Object.fromEntries(userTabs.map(tab => [tab.url, tab.origin]))).toEqual({
      'https://active.example/': 'user',
      'https://visible.example/': 'user',
      'https://pinned.example/': 'user',
    });
  });

  it('honors async keepOnClose, fails safe on throw/reject/timeout, works on dormant tabs, and keeps close-failure fallback as origin=agent', async () => {
    const logs: string[] = [];
    const events: Array<{ kind: string; page: { handle: string; origin: string } }> = [];
    const backend = new ElectronBackend({
      profile: scope => sessions[scope.profileId as 'home' | 'work'],
      createPage: async () => { throw new Error('not used'); },
      pageModuleSource: '',
      keepOnCloseTimeoutMs: 30,
      log: msg => logs.push(msg),
    });
    backend.registry.subscribe(e => { if (e.kind === 'tab_released') events.push(e); });
    backend.bindSession('mcp:a', home);
    backend.bindSession('mcp:b', home);

    const closes: Record<string, ReturnType<typeof vi.fn>> = {};
    const add = (name: string, opts: { keepOnClose?: () => boolean | Promise<boolean>; close?: () => Promise<void>; dormant?: boolean } = {}) => {
      const close = vi.fn(opts.close ?? (async () => {}));
      closes[name] = close;
      return backend.registry.register({
        scope: home,
        url: `https://${name}.example/`,
        ...(opts.dormant ? {} : { contents: contents(sessions.home, `https://${name}.example/`) }),
        close,
        keepOnClose: opts.keepOnClose,
      }, 'mcp:a');
    };

    const keepTrue = add('keep-true', { keepOnClose: async () => { await new Promise(r => setTimeout(r, 5)); return true; } });
    const keepSync = add('keep-sync', { keepOnClose: () => true });
    const keepDormant = add('keep-dormant', { dormant: true, keepOnClose: async () => true });
    const keepThrow = add('keep-throw', { keepOnClose: () => { throw new Error('sync probe boom'); } });
    const keepReject = add('keep-reject', { keepOnClose: async () => { throw new Error('async probe boom'); } });
    const keepTimeout = add('keep-timeout', { keepOnClose: () => new Promise((_, reject) => { setTimeout(() => reject(new Error('late rejection')), 60); }) });
    const dropFalse = add('drop-false', { keepOnClose: async () => false });
    const failClose = add('fail-close', { keepOnClose: () => false, close: async () => { throw new Error('cannot close'); } });

    await backend.closeSession('mcp:a');
    // Allow the timed-out promise's late rejection to fire and verify it does not cause an unhandled rejection.
    await new Promise(r => setTimeout(r, 80));

    for (const name of ['keep-true', 'keep-sync', 'keep-dormant', 'keep-throw', 'keep-reject', 'keep-timeout']) {
      expect(closes[name]).not.toHaveBeenCalled();
    }
    expect(closes['drop-false']).toHaveBeenCalledTimes(1);
    expect(closes['fail-close']).toHaveBeenCalledTimes(1);
    expect(logs.some(m => m.includes('sync probe boom'))).toBe(true);
    expect(logs.some(m => m.includes('async probe boom'))).toBe(true);
    expect(logs.some(m => m.includes('timed out'))).toBe(true);

    const releasedOrigins = Object.fromEntries(events.map(e => [e.page.handle, e.page.origin]));
    expect(releasedOrigins).toEqual({
      [keepTrue]: 'user',
      [keepSync]: 'user',
      [keepDormant]: 'user',
      [keepThrow]: 'user',
      [keepReject]: 'user',
      [keepTimeout]: 'user',
      [failClose]: 'agent',
    });
    expect(releasedOrigins).not.toHaveProperty(dropFalse);
    expect(backend.claimedTabs()).toBe(0);
  });

  it('re-checks active/visible/pinned and tab existence after awaiting keepOnClose()', async () => {
    const { backend } = fixture();
    backend.bindSession('mcp:a', home);

    let activatedId = '';
    const closeActivated = vi.fn(async () => {});
    activatedId = backend.registry.register({
      scope: home, url: 'https://activated-mid-probe.example/',
      contents: contents(sessions.home, 'https://activated-mid-probe.example/'),
      close: closeActivated,
      keepOnClose: async () => {
        backend.registry.setActive(home, activatedId);
        return false;
      },
    }, 'mcp:a');

    let removedId = '';
    const closeRemoved = vi.fn(async () => {});
    removedId = backend.registry.register({
      scope: home, url: 'https://removed-mid-probe.example/',
      contents: contents(sessions.home, 'https://removed-mid-probe.example/'),
      close: closeRemoved,
      keepOnClose: async () => {
        backend.registry.unregister(removedId, 'tab_closed');
        return false;
      },
    }, 'mcp:a');

    const result = (await backend.command('session-finalize', { session: 'mcp:a', closing: true })).data as { closed: string[]; released: string[]; retained: string[]; failed: unknown[] };
    expect(result).toEqual({ closed: [], released: [activatedId], retained: [], failed: [] });
    expect(closeActivated).not.toHaveBeenCalled();
    expect(closeRemoved).not.toHaveBeenCalled();
    expect(backend.registry.find(activatedId)?.origin).toBe('user');
  });

  it('leaves explicit finish() (closing=false) unchanged: closes unmarked active/visible/pinned/keepOnClose tabs and retains handoff', async () => {
    const events: Array<{ kind: string; page: { handle: string } }> = [];
    const { backend, run } = fixture();
    backend.registry.subscribe(e => { if (e.kind === 'tab_released') events.push(e); });
    backend.bindSession('mcp:a', home);

    const closeTemp = vi.fn(async () => {});
    const probeTemp = vi.fn(() => true);
    const tempId = backend.registry.register({
      scope: home, url: 'https://temp.example/', contents: contents(sessions.home, 'https://temp.example/'),
      visible: true, pinned: true, close: closeTemp, keepOnClose: probeTemp,
    }, 'mcp:a');
    backend.registry.setActive(home, tempId);

    const closeHandoff = vi.fn(async () => {});
    const handoffId = backend.registry.register({
      scope: home, url: 'https://handoff.example/', contents: contents(sessions.home, 'https://handoff.example/'),
      close: closeHandoff,
    }, 'mcp:a');

    const result = (await run('mcp:a', 'session-finalize', { keep: [{ page: handoffId, status: 'handoff' }] })).data as { closed: string[]; released: string[]; retained: string[]; failed: unknown[] };
    expect(result).toEqual({ closed: [tempId], released: [], retained: [handoffId], failed: [] });
    expect(closeTemp).toHaveBeenCalledTimes(1);
    expect(probeTemp).not.toHaveBeenCalled();
    expect(closeHandoff).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(backend.registry.find(handoffId)?.owner).toBe('mcp:a');
  });

  it('wires keepOnClose returned by createPage and closes leaked tab if createPage returns invalid keepOnClose', async () => {
    const closeGood = vi.fn(async () => {});
    const keepOnClose = vi.fn(async () => true);
    const closeBad = vi.fn(async () => {});
    let nextBad = false;
    const backend = new ElectronBackend({
      profile: scope => sessions[scope.profileId as 'home' | 'work'],
      createPage: async scope => {
        const wc = contents(sessions[scope.profileId as 'home' | 'work'], 'https://created.example/');
        if (nextBad) return { contents: wc, close: closeBad, keepOnClose: 'nope' as unknown as () => boolean };
        return { contents: wc, close: closeGood, keepOnClose };
      },
      pageModuleSource: '',
    });
    backend.bindSession('mcp:a', home);
    const created = await backend.command('tabs', { session: 'mcp:a', op: 'new', url: 'https://created.example/' });
    expect(created.page).toBeTruthy();

    nextBad = true;
    await expect(backend.command('tabs', { session: 'mcp:a', op: 'new', url: 'https://bad.example/' })).rejects.toMatchObject({ code: 'host_contract_violation' });
    expect(closeBad).toHaveBeenCalledTimes(1);

    await backend.closeSession('mcp:a');
    expect(keepOnClose).toHaveBeenCalledTimes(1);
    expect(closeGood).not.toHaveBeenCalled();
    expect(backend.registry.find(created.page!)?.origin).toBe('user');
  });
});
