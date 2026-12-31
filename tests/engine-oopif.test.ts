import { expect, it, vi } from 'vitest';
import { performAct, type ActIO } from '../src/shared/engine.js';
import { adoptClosedShadowRoots, type ShadowIO } from '../src/shared/closed-shadow.js';
import { ActionError } from '../src/api/errors.js';

function baseResolved() {
  return {
    ok: true as const, x: 40, y: 20, matches_n: 1, tag: 'button', hit: 'target' as const, blocker: null,
    editable: false, checkable: false, checked: false, isSelect: false, ref: 'e0123456789abcdef_1',
    selector: 'button', usedSelector: 'internal:role=button',
  };
}

it('treats a child-frame click that immediately destroys its frame as delivered and changed', async () => {
  let destroyed = false;
  let topN = 1;
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const cursorCalls: Array<[number, number]> = [];
  const io: ActIO = {
    pointOffset: { x: 0, y: 0 },
    topOffset: { x: 200, y: 100 },
    cursor: async (x, y) => { cursorCalls.push([x, y]); },
    call: async (fn) => {
      if (fn === 'resolve') return baseResolved();
      if (fn === 'activity') {
        if (destroyed) throw new Error('Session with given id not found.');
        return { n: 1, idleMs: 500, ready: 'complete', url: 'chrome-extension://abc/uso.html', doc: 'child-1' };
      }
      if (fn === 'armClickProbe' || fn === 'clearActionTarget') return null;
      if (fn === 'readClickProbe') throw new Error('Session with given id not found.');
      return null;
    },
    callTop: async (fn) => {
      if (fn === 'activity') return { n: topN, idleMs: 200, ready: 'complete', url: 'https://example.com/login', doc: 'top-1' };
      return null;
    },
    cdp: async (method, params) => {
      cdpCalls.push({ method, params });
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        destroyed = true;
        topN = 2;
      }
      return {};
    },
  };

  const result = await performAct(io, { kind: 'click', target: { role: 'button', name: 'Use passkey' }, cursor: true, settleMs: 1000 });
  expect(result.ok).toBe(true);
  expect(result.effect).toBe('changed');
  expect(result.settled).toBeUndefined();
  // Input dispatched in OOPIF local coordinates, while cursor and reported point use top-viewport coordinates.
  const pressed = cdpCalls.find(c => c.params?.type === 'mousePressed');
  expect(pressed?.params).toMatchObject({ x: 40, y: 20 });
  expect(cursorCalls).toEqual([[240, 120]]);
  expect(result.point).toEqual({ x: 240, y: 120 });
});

it('handles an OOPIF destroyed mid-click during mouseReleased without throwing', async () => {
  let destroyed = false;
  const io: ActIO = {
    pointOffset: { x: 0, y: 0 },
    topOffset: { x: 150, y: 80 },
    call: async (fn) => {
      if (fn === 'resolve') return baseResolved();
      if (fn === 'activity') {
        if (destroyed) throw new Error('No frame for given id found');
        return { n: 1, idleMs: 500, ready: 'complete', url: 'chrome-extension://abc/uso.html', doc: 'child-1' };
      }
      return null;
    },
    callTop: async (fn) => fn === 'activity' ? { n: 1, idleMs: 200, ready: 'complete', url: 'https://example.com', doc: 'top-1' } : null,
    cdp: async (_method, params) => {
      if (params?.type === 'mouseReleased') {
        destroyed = true;
        throw new Error('Session with given id not found.');
      }
      return {};
    },
  };

  const result = await performAct(io, { kind: 'click', target: { role: 'button', name: 'Use passkey' }, settleMs: 500 });
  expect(result.ok).toBe(true);
  // Even without a top-document mutation count change, the child frame vanishing counts as changed, not unknown.
  expect(result.effect).toBe('changed');
});

it('still throws not_delivered when a live child frame sees no pointer event and does not navigate', async () => {
  const io: ActIO = {
    call: async (fn) => {
      if (fn === 'resolve') return baseResolved();
      if (fn === 'activity') return { n: 1, idleMs: 500, ready: 'complete', url: 'https://frame.example', doc: 'child-1' };
      if (fn === 'readClickProbe') return false;
      return null;
    },
    callTop: async (fn) => fn === 'activity' ? { n: 9, idleMs: 500, ready: 'complete', url: 'https://example.com', doc: 'top-1' } : null,
    cdp: async () => ({}),
  };

  await expect(performAct(io, { kind: 'click', target: { role: 'button', name: 'Dead' }, settleMs: 0 }))
    .rejects.toMatchObject({ code: 'not_delivered' });
});

it('propagates dialog_open raised during readClickProbe instead of turning it into not_delivered', async () => {
  const io: ActIO = {
    call: async (fn) => {
      if (fn === 'resolve') return baseResolved();
      if (fn === 'activity') return { n: 1, idleMs: 500, ready: 'complete', url: 'https://example.com', doc: 'top-1' };
      if (fn === 'readClickProbe') throw new ActionError('dialog_open', 'confirm open');
      return null;
    },
    cdp: async () => ({}),
  };

  await expect(performAct(io, { kind: 'click', target: { role: 'button', name: 'Delete' }, settleMs: 0 }))
    .rejects.toMatchObject({ code: 'dialog_open' });
});

it('does not throw not_delivered when a coordinate click lands on an unenterable iframe', async () => {
  const io: ActIO = {
    unenterableFrameAtPoint: true,
    call: async (fn) => {
      if (fn === 'pointInfo') return { tag: 'iframe', editable: false, isSelect: false };
      if (fn === 'activity') return { n: 1, idleMs: 200, ready: 'complete', url: 'https://example.com', doc: 'top-1' };
      if (fn === 'readClickProbe') return false;
      return null;
    },
    cdp: async () => ({}),
  };

  const result = await performAct(io, { kind: 'click', target: { x: 100, y: 100 }, settleMs: 0 });
  expect(result.ok).toBe(true);
});

it('adoptClosedShadowRoots drains full candidate batches in parallel even when the first batch has no closed roots', async () => {
  let round = 0;
  const adopted: number[] = [];
  const io: ShadowIO = {
    evaluateHandle: vi.fn(async () => {
      round++;
      if (round === 1) return 'batch-1';
      if (round === 2) return 'batch-2';
      return undefined;
    }),
    engineContextId: vi.fn(async () => 42),
    cdp: vi.fn(async (method, params) => {
      if (method === 'Runtime.getProperties') {
        if (params.objectId === 'batch-1') {
          return { result: Array.from({ length: 64 }, (_, i) => ({ name: String(i), value: { objectId: `h1-${i}` } })) };
        }
        return { result: [{ name: '0', value: { objectId: 'h2-0' } }] };
      }
      if (method === 'DOM.describeNode') {
        if (params.objectId === 'h2-0') return { node: { shadowRoots: [{ backendNodeId: 9001, shadowRootType: 'closed' }] } };
        return { node: {} };
      }
      if (method === 'DOM.resolveNode') return { object: { objectId: `sr-${params.backendNodeId}` } };
      if (method === 'Runtime.callFunctionOn') {
        adopted.push(Number(String(params.objectId).slice(3)));
        return { result: { value: true } };
      }
      return {};
    }),
  };

  const count = await adoptClosedShadowRoots(io);
  expect(count).toBe(1);
  expect(adopted).toEqual([9001]);
  expect(round).toBe(3); // drained batch-1 (full, 64), adopted in batch-2, then checked once more for nested roots
});
