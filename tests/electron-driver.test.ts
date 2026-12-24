import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { ElectronDriver } from '../src/electron/driver.js';

function createMockDriver(handler: (method: string, params: Record<string, unknown>, sessionId?: string) => unknown) {
  let attached = false;
  const native = Object.assign(new EventEmitter(), {
    attach: vi.fn(() => { attached = true; }),
    detach: vi.fn(() => { attached = false; }),
    isAttached: vi.fn(() => attached),
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => handler(method, params, sessionId)),
  });
  const contents = {
    isDestroyed: () => false,
    getURL: () => 'https://example.com/login',
    isLoadingMainFrame: () => false,
    get debugger() { return native; },
  } as unknown as WebContents;
  return { driver: new ElectronDriver(contents, ''), native };
}

it('cleans up captured debugger listeners after WebContents destruction without touching the dead native object', async () => {
  let destroyed = false, attached = false;
  const native = Object.assign(new EventEmitter(), {
    attach: vi.fn(() => { attached = true; }),
    detach: vi.fn(() => { attached = false; }),
    isAttached: vi.fn(() => { if (destroyed) throw new Error('native access after destruction'); return attached; }),
    sendCommand: vi.fn(async () => ({})),
  });
  const contents = { isDestroyed: () => destroyed, get debugger() { if (destroyed) throw new Error('Object has been destroyed'); return native; } } as unknown as WebContents;
  const driver = new ElectronDriver(contents, '');
  await driver.ready();
  expect(native.listenerCount('message')).toBe(1);
  destroyed = true;
  expect(() => driver.dispose()).not.toThrow();
  expect(() => driver.dispose()).not.toThrow();
  expect(native.listenerCount('message')).toBe(0);
  expect(native.listenerCount('detach')).toBe(0);
  expect(native.detach).not.toHaveBeenCalled();
  await expect(driver.ready()).rejects.toMatchObject({ code: 'stale_page' });
});

it('frames() enumerates in-process frames, extension OOPIFs, and nested child frames in DOM order with routes (ignoring workers)', async () => {
  const { driver, native } = createMockDriver((method, params, sessionId) => {
    if (method === 'Page.getFrameTree') {
      if (sessionId === 'sess-oopif') {
        return {
          frameTree: {
            frame: { id: 'f-oopif', url: 'chrome-extension://abcdef/universal-sign-on.html', name: '1p-uso' },
            childFrames: [{ frame: { id: 'f-nested', url: 'chrome-extension://abcdef/inner.html', name: 'inner' } }],
          },
        };
      }
      return {
        frameTree: {
          frame: { id: 'f-root', url: 'https://example.com/login', name: '' },
          childFrames: [{ frame: { id: 'f-same', url: 'https://example.com/frame', name: 'same' } }],
        },
      };
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'f-root' ? 1 : params.frameId === 'f-oopif' ? 2 : 3 };
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression ?? '');
      if (expr.includes('closedShadowCandidates')) return { result: { value: null } };
      if (expr.includes('frameElements')) {
        if (sessionId === undefined && params.contextId === 1) return { result: { objectId: 'list-root' } };
        if (sessionId === 'sess-oopif' && params.contextId === 2) return { result: { objectId: 'list-oopif' } };
        return { result: { value: null } };
      }
      return { result: { value: 'installed' } };
    }
    if (method === 'Runtime.getProperties') {
      if (params.objectId === 'list-root') {
        return { result: [{ name: '0', value: { objectId: 'el-oopif' } }, { name: '1', value: { objectId: 'el-same' } }] };
      }
      if (params.objectId === 'list-oopif') {
        return { result: [{ name: '0', value: { objectId: 'el-nested' } }] };
      }
      return { result: [] };
    }
    if (method === 'DOM.describeNode') {
      if (params.objectId === 'el-oopif') return { node: { frameId: 'f-oopif' } };
      if (params.objectId === 'el-same') return { node: { frameId: 'f-same' } };
      if (params.objectId === 'el-nested') return { node: { frameId: 'f-nested' } };
    }
    return {};
  });

  await driver.ready();
  native.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'sess-worker', targetInfo: { targetId: 'w-1', type: 'worker', url: 'https://example.com/sw.js' } });
  native.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'sess-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: '' } });

  const list = await driver.frames();
  expect(list).toEqual([
    { index: 0, route: [0], frameId: 'f-oopif', name: '1p-uso', url: 'chrome-extension://abcdef/universal-sign-on.html', crossOrigin: true, oopif: true },
    { index: 1, route: [0, 0], frameId: 'f-nested', name: 'inner', url: 'chrome-extension://abcdef/inner.html', crossOrigin: true, oopif: false },
    { index: 2, route: [1], frameId: 'f-same', name: 'same', url: 'https://example.com/frame', crossOrigin: false, oopif: false },
  ]);
  // Worker session was never queried with Page.getFrameTree.
  expect(native.sendCommand).not.toHaveBeenCalledWith('Page.getFrameTree', expect.anything(), 'sess-worker');
  expect(driver.sessionFor('f-nested')).toBe('sess-oopif');
});

it('dispatches OOPIF clicks to the OOPIF session with local coords and handles top-level {x,y} clicks landing on a self-destroying OOPIF', async () => {
  let oopifDestroyed = false;
  let topMutations = 1;
  const dispatched: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];

  const { driver, native } = createMockDriver((method, params, sessionId) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-root', url: 'https://example.com/login' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'f-oopif' ? 2 : 1 };
    if (method === 'DOM.describeNode' && params.objectId === 'iframe-obj') return { node: { frameId: 'f-oopif' } };
    if (method === 'Input.dispatchMouseEvent') {
      dispatched.push({ method, params, sessionId });
      if (params.type === 'mouseReleased') {
        oopifDestroyed = true;
        topMutations++;
        native.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'sess-oopif' });
      }
      return {};
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression ?? '');
      if (expr.includes('closedShadowCandidates')) return { result: { value: null } };
      if (expr.includes('frameElement()')) return { result: { objectId: 'iframe-obj' } };
      if (expr.includes('frameAtPoint')) {
        if (sessionId === undefined) return { result: { value: { found: true, sameOrigin: false, x: 200, y: 100, src: 'chrome-extension://abc/uso.html' } } };
        return { result: { value: { found: false } } };
      }
      if (expr.includes('pointInfo')) return { result: { value: { tag: 'button', editable: false, isSelect: false } } };
      if (expr.includes('armClickProbe') || expr.includes('clearActionTarget') || expr.includes('clearFrameProbe')) return { result: { value: null } };
      if (expr.includes('readClickProbe')) {
        if (oopifDestroyed) throw new Error('Session with given id not found.');
        return { result: { value: true } };
      }
      if (expr.includes('activity')) {
        if (sessionId === 'sess-oopif' || params.contextId === 2) {
          if (oopifDestroyed) throw new Error('Session with given id not found.');
          return { result: { value: { n: 1, idleMs: 200, ready: 'complete', url: 'chrome-extension://abc/uso.html', doc: 'child-doc' } } };
        }
        return { result: { value: { n: topMutations, idleMs: 200, ready: 'complete', url: 'https://example.com/login', doc: 'top-doc' } } };
      }
      return { result: { value: 'installed' } };
    }
    return {};
  });

  await driver.ready();
  native.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'sess-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: 'chrome-extension://abc/uso.html' } });

  const result = await driver.act({ kind: 'click', target: { x: 260, y: 125 }, settleMs: 500 });
  expect(result.ok).toBe(true);
  expect(result.effect).toBe('changed');
  expect(result.point).toEqual({ x: 260, y: 125 });
  // Mouse events went to the OOPIF's own session with local coordinates (260-200=60, 125-100=25).
  expect(dispatched.length).toBe(3);
  for (const call of dispatched) {
    expect(call.sessionId).toBe('sess-oopif');
    expect(call.params).toMatchObject({ x: 60, y: 25 });
  }
});

it('rejects an in-flight OOPIF command immediately when Target.detachedFromTarget fires instead of timing out', async () => {
  const { driver, native } = createMockDriver((method, _params, sessionId) => {
    if (method === 'Input.dispatchMouseEvent' && sessionId === 'sess-oopif') {
      return new Promise(() => {}); // simulates Electron dropping the CDP reply when the child target detaches
    }
    return {};
  });
  await driver.ready();
  native.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'sess-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: 'chrome-extension://abc/uso.html' } });
  const pending = driver.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 10, y: 10 }, 'sess-oopif', 15000);
  native.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'sess-oopif' });
  await expect(pending).rejects.toMatchObject({ code: 'frame_unreachable' });
});
