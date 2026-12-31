/** Shared frame routing for observations, reads and actions. Observation never scrolls frame owners. */
import type { FrameStep } from '../../src/protocol.js';
import { ActError, PAGE_GLOBAL } from '../../src/shared/engine';
import * as executor from './cdp';
import { exposeClosedShadowRoots } from './shadow';
import { callPage, evaluateInWorld, frameCommand, frameSessionOwner, noteFrameSessionOwner } from './world';

export interface FrameRoute {
  frameId: string | null;
  /** Offset from the target frame's viewport into its owning CDP session's root viewport (0,0 at an OOPIF root). */
  offset: { x: number; y: number };
  /** Offset from the target frame's viewport into the top document's viewport (for cursor overlay and reported point). */
  topOffset: { x: number; y: number };
}

async function enterProbedFrame(
  tabId: number,
  parentFrameId: string | null,
  probe: { x?: number; y?: number },
  offset: { x: number; y: number },
  topOffset: { x: number; y: number },
  stepDesc: string,
  aggressive: boolean,
): Promise<string> {
  let objectId: string | undefined;
  try {
    objectId = await evaluateInWorld(tabId, parentFrameId, `globalThis.${PAGE_GLOBAL}.frameElement()`, aggressive, 5_000, false) as string | undefined;
    if (!objectId) throw new ActError('frame_unreachable', `the iframe ${stepDesc} vanished while routing`, 'Observe and retry.');
    const { node } = await frameCommand(tabId, parentFrameId, 'DOM.describeNode', { objectId }, aggressive, 5_000) as { node: { frameId?: string } };
    if (!node.frameId) throw new ActError('frame_unreachable', `the iframe ${stepDesc} has no frame id yet`, 'The frame may still be loading; observe and retry.');
    const dx = probe.x ?? 0, dy = probe.y ?? 0;
    topOffset.x += dx; topOffset.y += dy;
    const parentOwner = frameSessionOwner(tabId, parentFrameId);
    const hasOwnTarget = await executor.hasFrameTarget(tabId, node.frameId, aggressive);
    if (hasOwnTarget) {
      // Crossed into an OOPIF's own target session: Input.* there takes OOPIF-local coordinates.
      offset.x = 0; offset.y = 0;
    } else {
      if (parentOwner) noteFrameSessionOwner(tabId, node.frameId, parentOwner);
      offset.x += dx; offset.y += dy;
    }
    return node.frameId;
  } finally {
    if (objectId) await frameCommand(tabId, parentFrameId, 'Runtime.releaseObject', { objectId }, aggressive, 2_000).catch(() => {});
    await callPage(tabId, parentFrameId, 'clearFrameProbe', undefined, aggressive, 2_000).catch(() => {});
  }
}

/**
 * Enter `target.frame` step by step, the way Codex chains `>> internal:control=enter-frame >>`: each step is resolved in
 * the engine world of the frame reached so far (main → child → grandchild …), the resolved <iframe> element is mapped to
 * its CDP frameId with DOM.describeNode on that frame's own session, and viewport offsets accumulate (resetting the
 * session-relative offset when crossing into an OOPIF target).
 */
export async function routeFrames(tabId: number, steps: FrameStep[], aggressive: boolean, scroll = false): Promise<{ frameId: string; offset: { x: number; y: number }; topOffset: { x: number; y: number } } | null> {
  if (!steps.length) return null;
  let frameId: string | null = null;
  const offset = { x: 0, y: 0 };
  const topOffset = { x: 0, y: 0 };
  for (const [depth, step] of steps.entries()) {
    const where = frameId === null ? 'the document' : `frame ${depth} (${steps[depth - 1]})`;
    await exposeClosedShadowRoots(tabId, frameId, aggressive);
    const probe = await callPage(tabId, frameId, 'frameProbe', { step, scroll }, aggressive, 5_000) as { found: boolean; x?: number; y?: number };
    if (!probe.found) throw new ActError('frame_not_found', `no iframe matches ${JSON.stringify(step)} in ${where}`, 'Pass the css selector of the <iframe> or its 0-based index among iframes in that frame; chain steps outermost first.');
    frameId = await enterProbedFrame(tabId, frameId, probe, offset, topOffset, JSON.stringify(step), aggressive);
  }
  return frameId === null ? null : { frameId, offset, topOffset };
}

/** Descend from a starting frame into any iframe (including inside closed shadow roots) under viewport point (x, y). */
export async function routePoint(
  tabId: number,
  start: FrameRoute,
  x: number,
  y: number,
  aggressive: boolean,
): Promise<FrameRoute & { x: number; y: number; unenterableFrame: boolean }> {
  let frameId = start.frameId;
  const offset = { ...start.offset };
  const topOffset = { ...start.topOffset };
  let localX = x, localY = y;
  let unenterableFrame = false;
  for (let depth = 0; depth < 8; depth++) {
    await exposeClosedShadowRoots(tabId, frameId, aggressive);
    const probe = await callPage(tabId, frameId, 'frameAtPoint', { x: localX, y: localY }, aggressive, 5_000) as { found: boolean; x?: number; y?: number };
    if (!probe.found) break;
    const nextOffset = { ...offset }, nextTop = { ...topOffset };
    try {
      const nextFrameId = await enterProbedFrame(tabId, frameId, probe, nextOffset, nextTop, `at (${localX},${localY})`, aggressive);
      // Confirm the child document can host the engine world before switching into it.
      await callPage(tabId, nextFrameId, 'activity', undefined, aggressive, 2_000);
      frameId = nextFrameId;
      offset.x = nextOffset.x; offset.y = nextOffset.y;
      topOffset.x = nextTop.x; topOffset.y = nextTop.y;
      localX -= probe.x ?? 0; localY -= probe.y ?? 0;
    } catch {
      unenterableFrame = true;
      break;
    }
  }
  return { frameId, offset, topOffset, x: localX, y: localY, unenterableFrame };
}
