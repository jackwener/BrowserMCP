import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../extension/src/sessions.js';

vi.mock('../extension/src/cdp.js', () => ({ ensureAttached: vi.fn(async () => {}), detach: vi.fn(async () => {}) }));

const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

function chromeMock() {
  const tabs = {
    onRemoved: event(), onActivated: event(), onUpdated: event(),
    get: vi.fn(async (tabId) => ({ id: tabId, url: 'https://example.com/', windowId: 1 })),
    remove: vi.fn(async (_tabId) => {}),
    ungroup: vi.fn(async (_tabId) => {}),
    update: vi.fn(async (_tabId, _change) => {}),
    query: vi.fn(async () => []),
    create: vi.fn(),
    group: vi.fn(async () => 10),
  };
  vi.stubGlobal('chrome', {
    tabs,
    storage: { session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
    windows: { onFocusChanged: event(), onRemoved: event() },
    runtime: { onMessage: event() },
    tabGroups: { onRemoved: event(), update: vi.fn(async () => {}) },
    webNavigation: { onCreatedNavigationTarget: event(), onErrorOccurred: event() },
  });
  return tabs;
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('browser tab ownership', () => {
  it('finalizes only its own agent tabs and preserves user tabs and deliverables', async () => {
    const tabs = chromeMock();
    const manager = new SessionManager(() => {});
    await manager.ready();
    const session = manager.get('test');
    await manager.claimUserTab(session, { tabId: 1 });
    await manager.adoptCreatedTab(session, { id: 2, windowId: 1 });
    await manager.adoptCreatedTab(session, { id: 3, windowId: 1 });
    const other = manager.get('other');
    await manager.adoptCreatedTab(other, { id: 4, windowId: 1 });

    expect(await manager.finalize(session, [{ page: '3', status: 'deliverable' }])).toEqual({
      closed: ['2'], released: ['1', '3'], retained: [], failed: [],
    });
    expect(tabs.remove.mock.calls).toEqual([[2]]);
    expect(session.leases.size).toBe(0);
    expect(await manager.resolveTab(other, '4')).toBe(4);
  });
  it('honors handle retention and aborts malformed or foreign keep before any cleanup', async () => {
    const tabs = chromeMock(); const manager = new SessionManager(() => {}); await manager.ready();
    const session = manager.get('test');
    await manager.adoptCreatedTab(session, { id: 2, windowId: 1 });
    await manager.adoptCreatedTab(session, { id: 3, windowId: 1 });
    manager.mark(session, 3, 'deliverable');
    await expect(manager.finalize(session, [{ page: 'itab', status: 'deliverable' }])).rejects.toThrow();
    await expect(manager.finalize(session, [{ page: '99', status: 'deliverable' }])).rejects.toThrow();
    expect(tabs.remove).not.toHaveBeenCalled();
    expect(await manager.finalize(session, [])).toEqual({ closed: ['2'], released: ['3'], retained: [], failed: [] });
  });

});

it('discovers tabs with explicit scope and consistent literal URL filtering', async () => {
  const tabs = chromeMock();
  tabs.query.mockResolvedValue([
    {id:3,url:'https://x.com/home',title:'Home / X',windowId:1,active:true,lastAccessed:20},
    {id:4,url:'chrome://settings',title:'Settings',windowId:1,active:false},
    {id:5,url:'https://example.com/',title:'Owned',windowId:1,active:false},
  ]);
  const manager = new SessionManager(() => {});
  await manager.ready();
  manager.sessions.set('occupied', {leases:new Map([[5,{state:'active'}]])});
  const result = await manager.listUserTabs({query:' X.COM/HOME '});
  expect(result).toMatchObject({matched:1,totalVisible:3,totalInScope:1,excluded:{owned:1,unsupported:1},items:[{tabId:3}]});
  expect((await manager.listUserTabs()).items).toEqual(result.items);
  expect(await manager.listUserTabs({query:'missing'})).toMatchObject({matched:0,totalInScope:1,items:[]});
});

describe('leftover agent tabs and conditional close', () => {
  const setup = async () => {
    const tabs = chromeMock();
    const open = new Map([1, 2, 3].map(id => [id, { id, url: `https://example.com/${id}`, title: `T${id}`, windowId: 1, active: false, pinned: false, groupId: -1 }]));
    tabs.get.mockImplementation(async id => { const tab = open.get(id); if (!tab) throw new Error(`No tab with id: ${id}`); return { ...tab }; });
    tabs.query.mockImplementation(async () => [...open.values()].map(tab => ({ ...tab })));
    tabs.remove.mockImplementation(async id => { open.delete(id); });
    const manager = new SessionManager(() => {}); await manager.ready();
    return { tabs, open, manager };
  };
  const origins = async manager => Object.fromEntries((await manager.listUserTabs({}, true)).items.map(tab => [tab.tabId, tab.origin]));

  it('tells a tab an ended session could not close from one it handed back', async () => {
    const { tabs, manager } = await setup();
    const session = manager.get('test');
    await manager.adoptCreatedTab(session, { id: 2, windowId: 1 });
    await manager.adoptCreatedTab(session, { id: 3, windowId: 1 });
    await manager.endTab(session, 3, 'release');
    tabs.remove.mockRejectedValue(new Error('Tabs cannot be edited right now'));
    expect((await manager.finalize(session, [])).failed).toHaveLength(1);
    expect(await origins(manager)).toEqual({ 1: 'user', 3: 'user' }); // the live session still holds 2 and may retry
    expect((await manager.finalize(session, [], true)).failed).toHaveLength(1);
    expect(manager.sessions.has('test')).toBe(false);
    expect(await origins(manager)).toEqual({ 1: 'user', 2: 'agent', 3: 'user' });
    const next = manager.get('next');
    await manager.claimUserTab(next, { tabId: 2 });
    await manager.finalize(next, []);
    expect(await origins(manager)).toEqual({ 1: 'user', 2: 'user', 3: 'user' });
  });

  it('checks conditions on the live tab and closes only the ones that still match', async () => {
    const { tabs, open, manager } = await setup();
    open.get(2).pinned = true; open.get(3).pendingUrl = 'https://example.com/next';
    const expectOf = id => ({ url: `https://example.com/${id}`, active: false, pinned: false, origin: 'user' });
    const result = await manager.closeUserTabs([1, 2, 3, 9].map(tabId => ({ tabId, expect: expectOf(tabId) })));
    expect(result).toMatchObject({ complete: false, closed: [1], failed: [
      { tabId: 2, code: 'expectation_failed', mismatch: ['pinned'] }, { tabId: 3, code: 'expectation_failed', mismatch: ['url'] }, { tabId: 9, code: 'tab_unavailable' }] });
    expect(tabs.remove.mock.calls).toEqual([[1]]);
    expect(await manager.closeUserTabs([{ tabId: 2 }])).toEqual({ complete: true, closed: [2], failed: [] });
  });

  it('counts the other half of a split view as visible, in the list and at closing time', async () => {
    const { tabs, open, manager } = await setup();
    Object.assign(open.get(1), { active: true, splitViewId: 7 }); open.get(2).splitViewId = 7; open.get(3).splitViewId = -1;
    const items = (await manager.listUserTabs({}, true)).items;
    expect(Object.fromEntries(items.map(tab => [tab.tabId, tab.visible]))).toEqual({ 1: true, 2: true, 3: false });
    const result = await manager.closeUserTabs([1, 2, 3].map(tabId => ({ tabId, expect: { visible: false } })));
    expect(result).toMatchObject({ closed: [3], failed: [{ tabId: 1, mismatch: ['visible'] }, { tabId: 2, mismatch: ['visible'] }] });
    expect(tabs.remove.mock.calls).toEqual([[3]]);
  });

  it('sends origin and pinned only to hosts that ask', async () => {
    const { manager } = await setup();
    const [plain] = (await manager.listUserTabs()).items;
    expect(plain).not.toHaveProperty('origin'); expect(plain).not.toHaveProperty('pinned'); expect(plain).not.toHaveProperty('visible');
  });

  it('releases active, visible (split-view), and pinned agent tabs instead of closing them on disconnect, while keeping explicit finish unchanged', async () => {
    const { tabs, open, manager } = await setup();
    open.set(4, { id: 4, url: 'https://example.com/4', title: 'T4', windowId: 1, active: false, pinned: true, groupId: -1 });
    open.set(5, { id: 5, url: 'https://example.com/5', title: 'T5', windowId: 1, active: false, pinned: false, groupId: -1 });
    Object.assign(open.get(1), { active: true, splitViewId: 7 });
    open.get(2).splitViewId = 7; // visible via split view with tab 1
    // Explicit finish (closing = false) still closes unmarked agent tabs even if active, visible, or pinned.
    const explicit = manager.get('explicit');
    await manager.adoptCreatedTab(explicit, open.get(2));
    await manager.adoptCreatedTab(explicit, open.get(4));
    expect(await manager.finalize(explicit, [])).toEqual({ closed: ['2', '4'], released: [], retained: [], failed: [] });
    expect(tabs.remove.mock.calls).toEqual([[2], [4]]);

    // Recreate tabs and test unexpected session close (closing = true).
    tabs.remove.mockClear();
    open.set(2, { id: 2, url: 'https://example.com/2', title: 'T2', windowId: 1, active: false, pinned: false, splitViewId: 7, groupId: 10 });
    open.set(4, { id: 4, url: 'https://example.com/4', title: 'T4', windowId: 1, active: false, pinned: true, groupId: 10 });
    open.get(1).groupId = 10;
    open.get(3).groupId = 10; // hidden, not pinned
    const disc = manager.get('disconnect');
    disc.groupId = 10;
    for (const id of [1, 2, 3, 4]) await manager.adoptCreatedTab(disc, open.get(id));
    expect(await manager.finalize(disc, [], true)).toEqual({ closed: ['3'], released: ['1', '2', '4'], retained: [], failed: [] });
    expect(tabs.remove.mock.calls).toEqual([[3]]);
    expect(tabs.ungroup.mock.calls).toEqual([[1], [2], [4]]);
    expect(await origins(manager)).toEqual({ 1: 'user', 2: 'user', 4: 'user', 5: 'user' });
  });
});
