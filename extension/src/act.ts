/** Extension edge of the interaction engine: engine-world evaluation, CDP on the attached tab, cursor overlay, navigation wait. */
import type { ActSpec, ActResult } from '../../src/protocol.js';
import { performAct as run, ActError, frameSteps } from '../../src/shared/engine';
import * as executor from './cdp';
import { callPage, frameCommand, evaluateInWorld } from './world';
import { PAGE_GLOBAL } from '../../src/shared/page-contract';
import { routeFrames, routePoint } from './frames';
import { networkActivity } from './inflight';
import { exposeClosedShadowRoots } from './shadow';

export { ActError };

/** Resolve once a navigation started within `classifyMs` has finished (or immediately with navigated:false). */
export function waitForNavigation(tabId: number, classifyMs: number, timeoutMs: number): Promise<{ navigated: boolean; url?: string }> {
  return new Promise((resolve) => {
    let started = false; let done = false;
    const finish = (navigated: boolean, url?: string) => { if (done) return; done = true; chrome.webNavigation.onBeforeNavigate.removeListener(onStart); chrome.webNavigation.onCompleted.removeListener(onEnd); chrome.webNavigation.onErrorOccurred.removeListener(onEnd); chrome.tabs.onUpdated.removeListener(onUpdated); clearTimeout(classify); clearTimeout(overall); resolve({ navigated, url }); };
    type NavDetails = { tabId: number; frameId: number; url: string };
    const onStart = (d: NavDetails) => { if (d.tabId === tabId && d.frameId === 0) { started = true; clearTimeout(classify); } };
    const onEnd = (d: NavDetails) => { if (started && d.tabId === tabId && d.frameId === 0) finish(true, d.url); };
    const onUpdated = (id: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => { if (id === tabId && started && info.status === 'complete') finish(true, tab.url); };
    chrome.webNavigation.onBeforeNavigate.addListener(onStart);
    chrome.webNavigation.onCompleted.addListener(onEnd);
    chrome.webNavigation.onErrorOccurred.addListener(onEnd);
    chrome.tabs.onUpdated.addListener(onUpdated);
    const classify = setTimeout(() => { if (!started) finish(false); }, classifyMs);
    const overall = setTimeout(() => finish(started), timeoutMs);
  });
}

/** Pass the actual Element handle to CDP, including shadow roots and child frame sessions. */
async function setFiles(tabId: number, frameId: string | null, files: string[], aggressive: boolean): Promise<void> {
  const objectId = await evaluateInWorld(tabId, frameId, `globalThis.${PAGE_GLOBAL}.actionTarget()`, aggressive, undefined, false);
  if (typeof objectId !== 'string') throw new ActError('stale_ref', 'Upload target is no longer connected');
  try {
    await frameCommand(tabId, frameId, 'DOM.setFileInputFiles', { files, objectId }, aggressive);
  } finally {
    await frameCommand(tabId, frameId, 'Runtime.releaseObject', { objectId }, aggressive).catch(() => {});
  }
}

export async function performAct(tabId: number, spec: ActSpec, opts: { aggressive: boolean; cursor?: (x: number, y: number) => Promise<unknown> }): Promise<ActResult> {
  await executor.ensureAttached(tabId, opts.aggressive);
  const steps = frameSteps(spec.target.frame);
  if (typeof spec.target.x === 'number' && typeof spec.target.y === 'number') {
    const base = steps.length ? await routeFrames(tabId, steps, opts.aggressive, true) : null;
    const start = base ?? { frameId: null, offset: { x: 0, y: 0 }, topOffset: { x: 0, y: 0 } };
    const routed = await routePoint(tabId, start, spec.target.x, spec.target.y, opts.aggressive);
    await exposeClosedShadowRoots(tabId, routed.frameId, opts.aggressive);
    const { frame: _frame, ...target } = spec.target;
    return run({
      call: (fn, args, timeoutMs) => callPage(tabId, routed.frameId, fn, args, opts.aggressive, timeoutMs),
      cdp: (method, params) => frameCommand(tabId, routed.frameId, method, params ?? {}, opts.aggressive),
      setFiles: files => setFiles(tabId, routed.frameId, files, opts.aggressive),
      cursor: opts.cursor,
      waitForNavigation: (classifyMs, timeoutMs) => waitForNavigation(tabId, classifyMs, timeoutMs),
      pointOffset: routed.offset,
      topOffset: routed.topOffset,
      ...(routed.frameId !== null && { callTop: (fn: string, args?: unknown, timeoutMs?: number) => callPage(tabId, null, fn, args, opts.aggressive, timeoutMs) }),
      ...(routed.unenterableFrame && { unenterableFrameAtPoint: true }),
      network: since => networkActivity(tabId, since),
    }, { ...spec, target: { ...target, x: routed.x, y: routed.y } });
  }
  const route = await routeFrames(tabId, steps, opts.aggressive, true);
  await exposeClosedShadowRoots(tabId, route?.frameId ?? null, opts.aggressive);
  if (route) {
    const { frame: _frame, ...target } = spec.target;
    return run({
      call: async (fn, args, timeoutMs) => {
        const result = await callPage(tabId, route.frameId, fn, args, opts.aggressive, timeoutMs);
        // resolve scrolls the element and can move every ancestor iframe. Input coordinates must use the
        // post-scroll offsets, not the positions captured while initially entering the frame chain.
        if (fn === 'resolve' && (result as { ok?: boolean })?.ok) {
          const current = await routeFrames(tabId, steps, opts.aggressive);
          if (!current || current.frameId !== route.frameId) throw new ActError('frame_unreachable', 'The frame changed during element resolution', 'Observe and locate the target again.');
          Object.assign(route.offset, current.offset);
          Object.assign(route.topOffset, current.topOffset);
        }
        return result;
      },
      // Dispatch DOM.* and Input.* to the frame's owning session (OOPIF session with local coords, or root session for in-process frames).
      cdp: (method, params) => frameCommand(tabId, route.frameId, method, params ?? {}, opts.aggressive),
      setFiles: files => setFiles(tabId, route.frameId, files, opts.aggressive),
      cursor: opts.cursor,
      waitForNavigation: (classifyMs, timeoutMs) => waitForNavigation(tabId, classifyMs, timeoutMs),
      pointOffset: route.offset,
      topOffset: route.topOffset,
      // A click in a frame often changes the page around it (closes the dialog that holds the frame).
      ...(route.frameId !== null && { callTop: (fn: string, args?: unknown, timeoutMs?: number) => callPage(tabId, null, fn, args, opts.aggressive, timeoutMs) }),
      network: since => networkActivity(tabId, since),
    }, { ...spec, target });
  }
  return run({
    call: (fn, args, timeoutMs) => callPage(tabId, null, fn, args, opts.aggressive, timeoutMs),
    cdp: (method, params) => executor.sendDebuggerCommand({ tabId }, method, params),
    setFiles: files => setFiles(tabId, null, files, opts.aggressive),
    cursor: opts.cursor,
    waitForNavigation: (classifyMs, timeoutMs) => waitForNavigation(tabId, classifyMs, timeoutMs),
    network: since => networkActivity(tabId, since),
  }, spec);
}
