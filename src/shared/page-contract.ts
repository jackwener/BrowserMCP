import type { FrameStep } from '../protocol.js';

/**
 * Contract between the host-side engine (src/shared/engine.ts) and the page-side module
 * (extension/src/page/index.ts) that runs inside the extension's isolated world next to Playwright's
 * InjectedScript. Only plain JSON crosses this boundary: the host calls `globalThis.__browsermcpPage.<fn>(args)`.
 */
export const ENGINE_GLOBAL = '__browsermcpInjected';
export const PAGE_GLOBAL = '__browsermcpPage';

export interface ResolveArgs {
  selector: string;
  fallback: string | null;
  /** strict: several matches are only accepted when exactly one is visible */
  strict: boolean;
  /** actionability states to require, e.g. ['visible','enabled','editable'] */
  states: string[];
  align: { block: string; inline: string };
  /** The requested accessible name: of several substring matches, the one whose whole name equals it is the target. */
  name?: string;
  /** The label a label locator asked for: a field the page also links to differently worded labels is ambiguous, not a match. */
  label?: string;
  /** Point relative to the element's top-left corner (Playwright's click `position`); default is its center. */
  position?: { x: number; y: number };
}

/** One of several matches: ref to act on, accessible role and name, and the region it sits in (named landmark, form, dialog or shadow host). */
export interface Candidate { ref: string | null; role: string; name: string; within: string; tag: string; text: string; visible: boolean; box: Box }
export interface Box { x: number; y: number; w: number; h: number }

export interface Resolved {
  ok: true;
  x: number; y: number;
  matches_n: number;
  tag: string;
  hit: 'target' | 'other';
  blocker: string | null;
  editable: boolean; checkable: boolean; checked: boolean; isSelect: boolean;
  /** opaque Element ref shared across observation and action */
  ref: string | null;
  /** Playwright-generated selector for replay */
  selector: string | null;
  /** set for a text field: input type and accessible name */
  field?: { type: string; name: string };
  usedSelector: string;
}
export interface ResolveFail { error: { code: string; message: string; hint?: string; candidates?: Candidate[] }; retry?: boolean }
export type ResolveOutcome = Resolved | ResolveFail;

export interface FindArgs { name?: string; selector: string; fallback: string | null; limit: number }
export interface FindEntry {
  nth: number;
  ref: string | null;
  selector: string | null;
  tag: string; role: string; name: string; text: string;
  attrs: Record<string, string>;
  visible: boolean; enabled: boolean | null; editable: boolean | null;
  box: Box;
}
export interface FindResult { matches_n: number; visible_n: number; selector: string; entries: FindEntry[] }
export interface QueryFindResult { matches_n: number; entries: Array<FindEntry & { path: string[]; interactiveAncestorRef: string | null }> }

export interface AriaArgs {
  name?: string;
  selector?: string;
  fallback?: string | null;
  /** only the subtree of elements intersecting the viewport */
  viewport?: boolean;
  /** open one branch of a previous snapshot (opaque ref). Ignores viewport so an off-screen branch can be read. */
  ref?: string;
}

/** Compact DOM evidence. Truncated fields can be read exactly with tab.read({target:{ref}}). */
export interface DomEntry { ref: string; tag: string; text: string; attrs: Record<string, string>; truncated: boolean }
export interface DomSnapshot { entries: DomEntry[]; total: number; start: number; nextStart?: number; scope: 'viewport' | 'document'; /** Continue the live control list with tab.observe(dom.next). */ next?: { format: 'dom'; frame?: FrameStep[]; target?: Target; start: number; limit?: number; viewport: boolean; includeFrames: false } }
export interface ObserveFrameArgs extends AriaArgs { format?: 'aria' | 'dom'; start?: number; limit?: number }
export interface FrameOwner { ref: string; id: string; name: string; src: string }
export interface FrameObservation { state?: string; dom?: DomSnapshot; children: FrameOwner[]; warnings?: string[] }
/** Full current DOM evidence for one element; no preview clipping. */
export interface ElementDetails { ref: string; tag: string; name: string; text: string; attrs: Record<string, string> }

export interface ReadTextArgs { maxChars?: number; start?: number; readId?: string; maxSteps?: number; waitMs?: number }
/** Linear document text from one bounded scan. `readId` and `nextStart` continue that same capture. */
export interface ReadTextResult { readId: string; text: string; complete: boolean; reason?: 'budget' | 'scan_limit' | 'unbounded' | 'stale'; chars: number; start: number; nextStart?: number }

export interface DomClickArgs { name?: string; label?: string; selector: string; fallback: string | null }
export interface UploadTarget { ok: true; ref: string | null; selector: string | null; matches_n: number }
export interface DomClickOk { ok: true; ref: string | null; tag: string; selector: string | null; x: number; y: number }
export type DomClickResult = DomClickOk | ResolveFail

export interface PointInfo { tag: string; editable: boolean; isSelect: boolean }

export interface FrameProbeResult { found: boolean; sameOrigin?: boolean; x?: number; y?: number; src?: string }

/** Page activity in the action's document: `n` counts real changes, `idleMs` is the time since the last one. */
/** Rendered content of a document: its own URL, parse state, visible text length and first 200 characters. */
export interface ContentProbe { href: string; ready: DocumentReadyState; chars: number; head: string }
export interface ActivityInfo { n: number; idleMs: number; ready: DocumentReadyState; url: string; doc: string }

export interface SelectResult { selected?: string[]; error?: string; available?: string[] }

export interface ElementAtResult { matches_n: number; entries: FindEntry[] }

/** What a flow expects of the page at a step; every field given must hold. */
export type Target = ({ frame?: FrameStep | FrameStep[]; /** container (css/selector/ref) to resolve inside */ within?: string }) & (
  | { ref: number | string }
  | { selector: string; nth?: number }
  | { role?: string; name?: string; label?: string; text?: string; testid?: string; nth?: number }
  | { x: number; y: number });


export interface Expectation { target?: Target; text?: string; notText?: string; url?: string; title?: string; visible?: boolean; value?: string; checked?: boolean; selected?: string[]; enabled?: boolean }
/** Compiled once by the host; evaluated in the target document. */
/** targetText: the text of a text locator, so `visible` asks whether that text (not its container) is on screen. */
export interface CheckArgs extends Omit<Expectation, 'target'> { selector?: string; fallback?: string | null; targetText?: string; targetName?: string }
export interface CheckResult { ok: boolean; failed: string[]; url: string; title: string; actual?: Record<string, unknown> }
