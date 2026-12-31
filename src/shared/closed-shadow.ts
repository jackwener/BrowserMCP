/**
 * Hand closed shadow roots to the engine world (see closedShadowCandidates/adoptShadowRoot in the page module).
 * Shared by every backend that owns a CDP session for the frame: the extension and the embedded Electron driver.
 */
import { PAGE_GLOBAL } from './page-contract.js';

export interface ShadowIO {
  /** Evaluate in the frame's engine world and return a remote object id (undefined for null/undefined results). */
  evaluateHandle(expression: string): Promise<string | undefined>;
  /** A CDP command on the session that owns the frame. */
  cdp(method: string, params: Record<string, unknown>): Promise<any>;
  /** The engine world's execution context id on that session. */
  engineContextId(): Promise<number>;
}

/** Nested closed roots appear only after their parent root is adopted; large documents also drain in batches. */
const MAX_ROUNDS = 8;
/** Must match MAX_SHADOW_CANDIDATES in extension/src/page/index.ts so a full batch triggers another round. */
const BATCH_SIZE = 64;

/** Adopt the closed shadow roots of new candidate hosts. Returns how many were adopted; never throws. */
export async function adoptClosedShadowRoots(io: ShadowIO): Promise<number> {
  let adopted = 0;
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const list = await io.evaluateHandle(`(() => { const c = globalThis.${PAGE_GLOBAL}.closedShadowCandidates?.(); return c && c.length ? c : null; })()`);
      if (!list) break;
      let found = 0;
      let count = 0;
      const handles: string[] = [list];
      try {
        const { result } = await io.cdp('Runtime.getProperties', { objectId: list, ownProperties: true }) as { result: Array<{ name: string; value?: { objectId?: string } }> };
        const hosts = result.filter(p => /^\d+$/.test(p.name) && p.value?.objectId).map(p => p.value!.objectId!);
        count = hosts.length;
        handles.push(...hosts);
        const described = await Promise.all(hosts.map(host =>
          io.cdp('DOM.describeNode', { objectId: host, depth: 0, pierce: true })
            .then(r => (r as { node?: { shadowRoots?: Array<{ backendNodeId: number; shadowRootType?: string }> } })?.node?.shadowRoots ?? [])
            .catch(() => [] as Array<{ backendNodeId: number; shadowRootType?: string }>),
        ));
        const closedIds = described.flat().filter(root => root.shadowRootType === 'closed').map(root => root.backendNodeId);
        if (closedIds.length) {
          const context = await io.engineContextId();
          for (const backendNodeId of closedIds) {
            try {
              const { object } = await io.cdp('DOM.resolveNode', { backendNodeId, executionContextId: context }) as { object: { objectId?: string } };
              if (!object.objectId) continue;
              handles.push(object.objectId);
              const r = await io.cdp('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: `function () { return globalThis.${PAGE_GLOBAL}.adoptShadowRoot(this); }`, returnByValue: true }) as { result?: { value?: unknown } };
              if (r.result?.value === true) found++;
            } catch { /* host detached before resolution */ }
          }
        }
      } finally {
        await Promise.all(handles.map(objectId => io.cdp('Runtime.releaseObject', { objectId }).catch(() => {})));
      }
      adopted += found;
      if (!found && count < BATCH_SIZE) break;
    }
  } catch { /* best effort: a page without access or a navigating frame keeps working without closed roots */ }
  return adopted;
}
