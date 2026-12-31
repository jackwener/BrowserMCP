/**
 * Page-side module of the interaction engine. Bundled by esbuild and installed in the extension's isolated world of
 * every frame, next to Playwright's InjectedScript (globalThis.__browsermcpInjected). Exposes plain functions on
 * globalThis.__browsermcpPage; the host calls them with JSON arguments. Nothing here is assembled from strings, so this
 * file is type-checked with the extension and exercised by the browser smoke test.
 */
import {
  ENGINE_GLOBAL, PAGE_GLOBAL,
  type ResolveArgs, type ResolveOutcome, type ResolveFail, type Candidate, type FindArgs, type FindResult, type FindEntry, type QueryFindResult, type UploadTarget,
  type AriaArgs, type PointInfo, type FrameProbeResult, type ActivityInfo, type ContentProbe, type SelectResult, type ElementAtResult, type Box, type CheckArgs, type CheckResult,
  type ReadTextArgs, type ReadTextResult, type DomClickArgs, type DomClickResult, type DomSnapshot, type ObserveFrameArgs, type FrameObservation, type ElementDetails,
} from '../../../src/shared/page-contract.js';
import { ARIA_REF_LINE } from '../../../src/shared/element-ref.js';
import { SECRET_FIELD_SELECTOR as SECRET_FIELD } from '../../../src/shared/redact.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Injected = any;

function injected(): Injected {
  const i = (globalThis as any)[ENGINE_GLOBAL];
  if (!i) throw new Error('engine_missing');
  return i;
}

function containsCrossShadow(parent: Node, node: Node): boolean {
  for (let cur: Node = node; ;) {
    if (parent === cur || parent.contains(cur)) return true;
    const host = (cur.getRootNode() as ShadowRoot).host;
    if (!host) return false;
    cur = host;
  }
}

function query(selector: string, root: Node = document): Element[] {
  const i = injected();
  const run = (parsed: any, scope: Node): Element[] => {
    const at = parsed.parts.findIndex((part: any) => part.name === 'aria-ref');
    if (at < 0) return i.querySelectorAll(parsed, scope) as Element[];
    const el = requireRef(parsed.parts[at].body);
    const scopes: Node[] = at ? run({ ...parsed, parts: parsed.parts.slice(0, at) }, scope) : [scope];
    const inside = scopes.some(parent => containsCrossShadow(parent, el));
    if (!inside) return [];
    return at + 1 === parsed.parts.length ? [el] : run({ ...parsed, parts: parsed.parts.slice(at + 1) }, el);
  };
  return run(i.parseSelector(selector), root);
}

/** Playwright's elementState throws for states that do not apply (e.g. 'checked' on a text input): read that as "not in this state". */
function stateOf(el: Element, name: string): { matches: boolean; received: string } {
  try { const r = injected().elementState(el, name); return { matches: r.matches === true, received: String(r.received ?? '') }; } catch (e) { return { matches: false, received: 'error:' + ((e as Error)?.message || String(e)) }; }
}
const is = (el: Element, name: string): boolean => stateOf(el, name).matches;

function box(el: Element): Box { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; }
const text = (el: Element): string => ((el as HTMLElement).innerText || el.textContent || '').replace(/\s+/g, ' ').trim();

function replaySelector(el: Element): string | null {
  try { return injected().generateSelector(el, { testIdAttributeName: 'data-testid' }).selector as string; } catch { return null; }
}
function roleOf(el: Element): string {
  try { const u = injected().utils; return (u?.getAriaRole && u.getAriaRole(el)) || el.getAttribute('role') || ''; } catch { return el.getAttribute('role') || ''; }
}
function nameOf(el: Element): string {
  try { const u = injected().utils; return u?.getElementAccessibleName ? String(u.getElementAccessibleName(el, false) || '') : u?.getElementAccessibleNameText ? String(u.getElementAccessibleNameText(el, false) || '') : ''; } catch { return ''; }
}

// ── one element identity across ARIA, DOM, find and actions ──
// Playwright owns its capture refs. Only our document-local refs cross the public API boundary.
let refEngine: object | null = null;
let refScope = '';
let stableId = new WeakMap<Element, string>();
let nextStableId = 1;
const refToEl = new Map<string, WeakRef<Element>>();
/** What a snapshot showed for each ref (role, accessible name): how to find the element again after a re-render. */
const refShown = new Map<string, { role: string; name: string }>();
let annotatedRefs: string[] = [];
function resetRefsIfEngineChanged(): void {
  const engine = injected();
  if (engine === refEngine) return;
  refEngine = engine;
  // Every isolated frame world and engine generation gets its own namespace, including after navigation.
  refScope = [...crypto.getRandomValues(new Uint8Array(8))].map(n => n.toString(16).padStart(2, '0')).join('');
  stableId = new WeakMap(); nextStableId = 1; refToEl.clear(); refShown.clear(); annotatedRefs = [];
}
function liveElement(ref: string): Element | undefined {
  resetRefsIfEngineChanged();
  const el = refToEl.get(ref)?.deref();
  return el?.isConnected && el.ownerDocument === document ? el : undefined;
}
function pageError(code: string, message: string, hint: string, data?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { code, hint, ...(data && { data }) });
}
/**
 * A ref whose element a framework replaced (React/Vue re-render: same role and name, new node) finds it again, as a
 * role locator would — only when exactly one element in this document has that role and name, so an action never
 * lands on a different one. Same document only: after a navigation the namespace is new and nothing is re-found.
 */
function refind(ref: string): Element | undefined {
  const shown = refShown.get(ref);
  if (!shown?.name) return undefined;
  const i = injected();
  let found: Element[];
  try { found = i.querySelectorAll(i.parseSelector(`internal:role=${shown.role}[name=${JSON.stringify(shown.name)}s]`), document); }
  catch { return undefined; }
  if (found.length !== 1 || !found[0].isConnected) return undefined;
  refToEl.set(ref, new WeakRef(found[0]));
  return found[0];
}
function requireRef(ref: string): Element {
  const el = liveElement(ref) ?? refind(ref);
  if (!el) throw pageError('stale_ref', `Element ref ${ref} is stale or belongs to another document/frame.`, 'The element is gone or the page changed since that snapshot. Take a new snapshot and use a ref it shows, or a locator (getByRole, getByText …).');
  return el;
}
/** Register identity without retaining detached elements or evicting live refs from a large capture. */
function stableRefOf(el: Element): string {
  resetRefsIfEngineChanged();
  let ref = stableId.get(el);
  if (ref === undefined) {
    ref = `e${refScope}_${nextStableId++}`;
    stableId.set(el, ref);
    if (nextStableId % 512 === 0) {
      for (const [key, value] of refToEl) {
        const node = value.deref();
        if (!node?.isConnected || node.ownerDocument !== document) refToEl.delete(key);
      }
    }
  }
  refToEl.set(ref, new WeakRef(el));
  return ref;
}
export function ariaRefOf(el: Element): string | null { return stableRefOf(el); }

const REGION_ROLES = new Set(['form', 'dialog', 'alertdialog', 'region', 'navigation', 'main', 'complementary', 'banner', 'contentinfo', 'search', 'group', 'listitem', 'row', 'article', 'tabpanel', 'menu', 'list', 'table']);
/** Where an element sits, in words a model can tell apart: the nearest named region, form or dialog, or the shadow host. */
function regionOf(el: Element): string {
  for (let n = el; ;) {
    const parent = n.parentElement;
    if (!parent) {
      const root = n.getRootNode();
      if (!(root instanceof ShadowRoot)) return 'page';
      const host = root.host;
      const label = host.getAttribute('aria-label');
      return `shadow root of <${host.localName}${host.id ? `#${host.id}` : ''}>${label ? ` "${label.slice(0, 60)}"` : ''}`;
    }
    n = parent;
    const role = roleOf(n);
    const name = REGION_ROLES.has(role) ? nameOf(n).replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (name || ['form', 'dialog', 'alertdialog', 'navigation', 'main', 'search'].includes(role)) return `${role}${name ? ` "${name}"` : ''}`;
  }
}
const candidate = (el: Element): Candidate => ({ ref: ariaRefOf(el), role: roleOf(el), name: nameOf(el).replace(/\s+/g, ' ').trim().slice(0, 80), within: regionOf(el), tag: el.tagName.toLowerCase(), text: text(el).slice(0, 80), visible: is(el, 'visible'), box: box(el) });
/** A locator searches only its own document: say so when this one has child frames the target may be in. */
function frameHint(): { hint?: string } {
  // css= pierces shadow roots (open and adopted closed ones); frames nested inside frames belong to their own documents.
  const n = query('css=iframe,frame').length;
  return n ? { hint: `This document contains ${n} frame${n > 1 ? 's' : ''} (more may be nested inside them), and a locator does not search inside frames. For a target in a frame use page.frameLocator('iframe').getByRole(…), or its ref from a snapshot (the snapshot shows frame content under the iframe line).` } : {};
}
/**
 * Role locators match names by case-insensitive substring ("Designer 1" also matches "Designer 10"–"19"). Of several
 * matches, the single one whose whole name equals the requested name (case and spacing aside) is what was meant.
 */
function exactName(matches: Element[], name: string | undefined): Element | null {
  if (name === undefined) return null;
  const norm = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
  const want = norm(name);
  if (!want) return null;
  const names = matches.map(m => norm(nameOf(m)));
  const equal = matches.filter((_, i) => names[i] === want);
  if (equal.length) return equal.length === 1 ? equal[0] : null;
  // A card link's name is all its text ("Designer 1 Hangzhou …"): the requested name as a whole phrase, not the start of
  // a longer word or number ("Designer 1" inside "Designer 10"), identifies it.
  const phrase = new RegExp(`(?:^|[^\\p{L}\\p{N}])${want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^\\p{L}\\p{N}])`, 'u');
  const whole = matches.filter((_, i) => phrase.test(names[i]));
  return whole.length === 1 ? whole[0] : null;
}
/** The ambiguity message itself names the candidates: a model that reads only the message can still pick one. */
function ambiguity(n: number, selector: string, visibleN: number, matches: Element[], name?: string): { code: string; message: string; hint: string; candidates: Candidate[] } {
  const candidates = matches.slice(0, 8).map(candidate);
  const list = candidates.map(c => `[ref=${c.ref}] ${c.role || c.tag}${c.name ? ` "${c.name}"` : ''} in ${c.within}${c.visible ? '' : ' (hidden)'}`).join('; ');
  const substring = name !== undefined ? ` A name matches by case-insensitive substring and no single one of these is named "${name}".` : '';
  const lines = candidates.map((c, k) => `    ${k + 1}) ${c.role || c.tag}${c.name ? ` "${c.name}"` : ''} [ref=${c.ref}] in ${c.within}${c.visible ? '' : ' (hidden)'}`).join('\n');
  void list;
  return { code: 'selector_ambiguous', message: `strict mode violation: ${selector} resolved to ${n} elements${visibleN && visibleN !== n ? ` (${visibleN} visible)` : ''}:\n${lines}${n > 8 ? `\n    …${n - 8} more` : ''}`, hint: `Pick one: page.getByRef('<ref>') with a ref listed above, or narrow the locator (.filter({ hasText }), a container locator, .first()/.nth(i)).${substring}`, candidates };
}

// ── a label locator trusts the page's label → field links; a page can get them wrong ──
const SECRET_WORD = /pass(?:word|wort|code|phrase)?|passwd|\bpin\b|密码|口令|パスワード|비밀번호/i;
const TEXT_FIELD = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio]):not([type=file]),textarea';
const labelTexts = (el: Element): string[] => [...new Set([...((el as HTMLInputElement).labels ?? [])].map(l => (l.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
/**
 * A label locator resolved to `el`. It is not a match when the page's own links contradict it: the field also carries a
 * differently worded label (a copied `for=` pointing two labels at one field), or a password label landed on a field that
 * is not a password field while the form has one. Either way the field the label names is ambiguous: list the form's
 * text fields so the caller picks by ref. Returns null when nothing contradicts.
 */
function labelConflict(el: Element, label: string): ResolveFail | null {
  const texts = labelTexts(el);
  const form = (el as HTMLInputElement).form ?? el.closest('form') ?? el.ownerDocument;
  const type = el instanceof HTMLInputElement ? el.type : el instanceof HTMLTextAreaElement ? 'textarea' : '';
  let why: string | null = null;
  if (texts.length > 1) why = `the page links ${texts.length} labels (${texts.map(t => `"${t.slice(0, 40)}"`).join(', ')}) to this one ${type || el.tagName.toLowerCase()} field`;
  else if (SECRET_WORD.test(label) && type && type !== 'password' && form.querySelector('input[type=password]')) why = `label "${label}" names a ${type} field, but this form has a password field`;
  if (!why) return null;
  const fields = [...form.querySelectorAll(TEXT_FIELD)].filter(f => is(f, 'visible')).slice(0, 8);
  if (!fields.includes(el)) fields.unshift(el);
  const list = fields.map(f => { const c = candidate(f); const labels = labelTexts(f); return `[ref=${c.ref}] ${(f as HTMLInputElement).type || f.tagName.toLowerCase()} field${f.id ? ` #${f.id}` : ''}${(f as HTMLInputElement).name ? ` name=${(f as HTMLInputElement).name}` : ''}${labels.length ? ` labelled ${labels.map(t => `"${t.slice(0, 40)}"`).join(' + ')}` : ' (no label)'}`; }).join('; ');
  return { error: { code: 'selector_ambiguous', message: `label "${label}" is ambiguous: ${why}. Fields in this form: ${list}`, hint: 'The page mislabels its fields. Pick the field by its ref (type, id and name show which is which) and do not type a secret into a field you have not identified.', candidates: fields.map(candidate) }, retry: false };
}
/** The label a target names: the old `{label}` target's, or a Playwright getByLabel('…') selector's (its last part). */
function targetLabel(args: { label?: string; selector: string }): string | undefined {
  if (args.label !== undefined) return args.label;
  const m = /(?:^|>>\s*)internal:label=("(?:[^"\\]|\\.)*")[is]?\s*$/.exec(args.selector);
  if (!m) return undefined;
  try { return JSON.parse(m[1]) as string; } catch { return undefined; }
}
function fieldOf(el: Element): { type: string; name: string } | undefined {
  if (el instanceof HTMLInputElement) return { type: el.type, name: nameOf(el).replace(/\s+/g, ' ').trim().slice(0, 80) };
  if (el instanceof HTMLTextAreaElement) return { type: 'textarea', name: nameOf(el).replace(/\s+/g, ' ').trim().slice(0, 80) };
  if ((el as HTMLElement).isContentEditable) return { type: 'contenteditable', name: nameOf(el).replace(/\s+/g, ' ').trim().slice(0, 80) };
  return undefined;
}

/** Shared single-target selection; list queries deliberately keep all matches. */
function singleTarget(matches: Element[], selector: string, name?: string): Element | ResolveFail {
  if (!matches.length) return { error: { code: 'not_found', message: `no element matches ${selector}`, ...frameHint() }, retry: true };
  if (matches.length === 1) return matches[0];
  const visible = matches.filter(el => is(el, 'visible'));
  const pool = visible.length ? visible : matches;
  const selected = pool.length === 1 ? pool[0] : exactName(pool, name);
  return selected ?? { error: ambiguity(matches.length, selector, visible.length, pool, name), retry: false };
}
function requireSingleTarget(matches: Element[], selector: string, name?: string): Element {
  const result = singleTarget(matches, selector, name);
  if ('error' in result) {
    const e = result.error;
    throw pageError(e.code, e.message, e.hint ?? '', e.candidates ? { candidates: e.candidates } : undefined);
  }
  return result;
}

// Action state belongs to this isolated world, never to shared DOM attributes.
let actionElement: Element | null = null;
export function actionTarget(): Element | null {
  const el = actionElement;
  return el?.isConnected && el.ownerDocument === document ? el : null;
}
const actEl = actionTarget;
function rememberActionTarget(el: Element): void { actionElement = el; }
export function clearActionTarget(): void { actionElement = null; }

const ALIGN_BLOCKS = new Set(['start', 'center', 'end', 'nearest']);

/** Locate → strict/unique-visible → states → scroll → wall-clock stable box → hit-test → remember target. */
export async function resolve(args: ResolveArgs): Promise<ResolveOutcome> {
  const { selector, fallback, strict, states, align } = args;
  let usedSelector = selector;
  let matches = query(selector);
  if (!matches.length && fallback) { usedSelector = fallback; matches = query(fallback); }
  const el = strict ? singleTarget(matches, selector, args.name) : matches[0] ?? singleTarget(matches, selector, args.name);
  if ('error' in el) return el;
  const label = targetLabel(args);
  if (label !== undefined && usedSelector === selector) { const conflict = labelConflict(el, label); if (conflict) return conflict; }
  for (const st of states) {
    const r = stateOf(el, st);
    if (r.received === 'error:notconnected') return { error: { code: 'stale_ref', message: 'element detached during resolution' }, retry: true };
    if (!r.matches) return { error: { code: st === 'visible' ? 'not_visible' : st === 'enabled' ? 'not_enabled' : 'not_editable', message: `element is not ${st}${r.received.startsWith('error:') ? ` (${r.received.slice(6)})` : ''}`, candidates: [candidate(el)] }, retry: true };
  }
  try { el.scrollIntoView({ block: (ALIGN_BLOCKS.has(align.block) ? align.block : 'center') as ScrollLogicalPosition, inline: (ALIGN_BLOCKS.has(align.inline) ? align.inline : 'nearest') as ScrollLogicalPosition, behavior: 'instant' as ScrollBehavior }); } catch { /* not scrollable */ }
  // stable bounding box by wall clock: requestAnimationFrame is paused in background tabs
  let prev: string | null = null; let stable = 0; const t0 = performance.now();
  for (;;) {
    const r = el.getBoundingClientRect(); const cur = [r.left, r.top, r.width, r.height].map(Math.round).join(',');
    stable = prev === cur ? stable + 1 : 0; prev = cur;
    if (stable >= 1 || performance.now() - t0 > 700) break;
    await new Promise((res) => setTimeout(res, 40));
  }
  for (const st of states) if (!is(el, st)) return { error: { code: `not_${st}`, message: `element is not ${st} after scrolling` }, retry: true };
  const b = el.getBoundingClientRect();
  if (b.width <= 0 || b.height <= 0) return { error: { code: 'not_visible', message: 'element has no clickable box (hidden or zero-size)', hint: 'Click the visible control that stands for it (often its label or a wrapper). Only if a click was not delivered: await locator.dispatchEvent("click") runs its click handlers without a mouse event.' }, retry: true };
  const x = Math.max(0, args.position ? b.left + args.position.x : b.left + b.width / 2), y = Math.max(0, args.position ? b.top + args.position.y : b.top + b.height / 2);
  if (x > innerWidth || y > innerHeight) return { error: { code: 'not_visible', message: 'element is outside the viewport' }, retry: true };
  const tag = el.tagName.toLowerCase();
  const type = (el as HTMLInputElement).type;
  const checkable = (tag === 'input' && (type === 'checkbox' || type === 'radio')) || ['checkbox', 'radio', 'switch'].includes(el.getAttribute('role') || '');
  const hit = injected().expectHitTarget({ x, y }, el);
  rememberActionTarget(el);
  return {
    ok: true, x, y, matches_n: matches.length, tag,
    hit: hit === 'done' ? 'target' : 'other',
    blocker: hit === 'done' ? null : (hit && hit.hitTargetDescription) || 'another element',
    editable: is(el, 'editable'), checkable, checked: checkable ? is(el, 'checked') : false, isSelect: tag === 'select',
    ref: ariaRefOf(el), selector: replaySelector(el), usedSelector, field: fieldOf(el),
  };
}

/** Element at viewport (x, y), piercing open and adopted closed shadow roots. */
function deepElementFromPoint(x: number, y: number): Element | null {
  let el = document.elementFromPoint(x, y);
  const seen = new Set<Node>();
  while (el && el.shadowRoot && !seen.has(el.shadowRoot)) {
    seen.add(el.shadowRoot);
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

/** Remember the element under a viewport point for a point-targeted action. */
export function pointInfo(args: { x: number; y: number }): PointInfo | null {
  const el = deepElementFromPoint(args.x, args.y);
  if (!el) return null;
  rememberActionTarget(el);
  const tag = el.tagName.toLowerCase();
  const editable = Boolean((el as HTMLElement).isContentEditable || ((tag === 'input' || tag === 'textarea') && !(el as HTMLInputElement).readOnly && !(el as HTMLInputElement).disabled));
  return { tag, editable, isSelect: tag === 'select' };
}

// ── actions on the remembered element ──
const target = (): Element => { const el = actEl(); if (!el) throw new Error('error:notconnected'); return el; };
const retarget = (el: Element): Element => (injected().retarget(el, 'follow-label') as Element | null) || el;

function targetHasFocus(el: Element): boolean {
  const active = (el.getRootNode() as Document | ShadowRoot).activeElement;
  if (!el.isConnected || !active) return false;
  return active === el || el.contains(active) || (
    (el as HTMLElement).isContentEditable && (active as HTMLElement).isContentEditable && active.contains(el)
  );
}
export function focus(): string {
  const el = actEl(); if (!el) return 'error:notconnected';
  const t = retarget(el);
  // Editable descendants receive input through their editing host, not their own focus().
  let focusTarget = t;
  while ((focusTarget as HTMLElement).isContentEditable && (focusTarget.parentElement as HTMLElement | null)?.isContentEditable) focusTarget = focusTarget.parentElement!;
  const result = String(injected().focusNode(focusTarget, false));
  if (result !== 'done') return result;
  // Body/document targets intentionally send page-level keys to the current focus.
  return t === document.body || t === document.documentElement || targetHasFocus(t) ? 'done' : 'error:focusfailed';
}
export function readValue(): string | null {
  const el = actEl(); if (!el) return null;
  const t = retarget(el) as HTMLInputElement;
  return (t as HTMLElement).isContentEditable ? (t.textContent ?? '') : (t.value ?? null);
}
/** Playwright's fill: 'done' (value set for date/color/range…), 'needsinput' (focused + selected, host must insert text), or 'error:…'. */
export function fill(args: { value: string }): string {
  const el = actEl(); if (!el) return 'error:notconnected';
  try {
    if ((retarget(el) as HTMLElement).isContentEditable) {
      const focused = focus();
      if (focused !== 'done') return focused;
    }
    const result = String(injected().fill(el, args.value));
    return result === 'needsinput' && !targetHasFocus(retarget(el)) ? 'error:focusfailed' : result;
  } catch (e) { return 'error:' + ((e as Error)?.message || String(e)); }
}
export function isChecked(): boolean | null { const el = actEl(); if (!el) return null; const r = stateOf(el, 'checked'); return r.received.startsWith('error:') ? null : r.matches; }
export function select(args: { value?: string; values?: Array<string | { value?: string; label?: string; index?: number }> }): SelectResult {
  const el = actEl(); if (!el) return { error: 'gone' };
  const i = injected();
  const wanted = (args.values ?? [args.value ?? '']).map(v => typeof v === 'string' ? { valueOrLabel: v } : v);
  let r = i.selectOptions(el, wanted);
  if (r === 'error:optionsnotfound' && args.value !== undefined && /^\d+$/.test(args.value)) r = i.selectOptions(el, [{ index: Number(args.value) }]);
  if (typeof r === 'string' && r.startsWith('error:')) {
    const available = [...(el as HTMLSelectElement).options ?? []].map((o) => o.label || o.value).slice(0, 50);
    return { error: r.slice(6), available };
  }
  return { selected: Array.isArray(r) ? r.map(String) : [] };
}
export function caretToEnd(): void {
  const el = retarget(target()) as HTMLElement;
  if (el.isContentEditable) {
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el); range.collapse(false);
    const selection = el.ownerDocument.getSelection();
    selection?.removeAllRanges(); selection?.addRange(range);
  } else {
    const input = el as HTMLInputElement;
    if (typeof input.setSelectionRange === 'function') {
      try { input.setSelectionRange(input.value.length, input.value.length); } catch { /* non-text input */ }
    }
  }
}
/** Remember the file input associated with the target (inside it, its label's control, or the nearest form). */
export function resolveUpload(args: { selector: string; fallback: string | null; name?: string; files: number }): UploadTarget | ResolveFail {
  let matches = query(args.selector);
  if (!matches.length && args.fallback) matches = query(args.fallback);
  const el = singleTarget(matches, args.selector, args.name);
  if ('error' in el) return el;
  const direct = el instanceof HTMLInputElement && el.type === 'file' ? [el] : [];
  const controlled = el instanceof HTMLLabelElement && el.control instanceof HTMLInputElement && el.control.type === 'file' ? [el.control] : [];
  const nested = [...el.querySelectorAll<HTMLInputElement>('input[type=file]')];
  const inForm = el.closest('form')?.querySelectorAll<HTMLInputElement>('input[type=file]') ?? [];
  const candidates = [...new Set([...direct, ...controlled, ...nested, ...inForm])];
  if (!candidates.length) candidates.push(...document.querySelectorAll<HTMLInputElement>('input[type=file]'));
  if (candidates.length !== 1) return { error: { code: candidates.length ? 'selector_ambiguous' : 'not_a_file_input', message: candidates.length ? 'Several file inputs are available. Target one of them (its ref from a snapshot, or a locator for that input).' : 'No file input is associated with this target.' } };
  const input = candidates[0];
  if (input.disabled) return { error: { code: 'not_enabled', message: 'The file input is disabled.' } };
  if (args.files > 1 && !input.multiple) return { error: { code: 'invalid_args', message: 'This file input accepts only one file.' } };
  rememberActionTarget(input);
  return { ok: true, ref: ariaRefOf(input), selector: replaySelector(input), matches_n: 1 };
}
export function fileSelectionCount(): number { const el = actEl(); return el instanceof HTMLInputElement ? el.files?.length ?? 0 : 0; }

// ── closed shadow roots ──
// Page script cannot reach a closed shadow root, and neither can this world: element.shadowRoot is null, so the
// snapshot, locators and hit tests stopped at the host and the controls inside were invisible. The host hands this
// world the roots it found through CDP (DOM.describeNode pierces closed roots; DOM.resolveNode resolves one here), and
// this world's own Element.prototype.shadowRoot returns them. Pages never see the change: an isolated world has its own
// prototypes. Playwright's snapshot, role engine and hit testing then walk them like open roots.
const nativeShadowRoot = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')!.get!;
const adoptedRoots = new WeakMap<Element, ShadowRoot>();
Object.defineProperty(Element.prototype, 'shadowRoot', {
  configurable: true, enumerable: true,
  get(this: Element) { return nativeShadowRoot.call(this) ?? adoptedRoots.get(this) ?? null; },
});
const OWN_LAYERS = new Set(['browsermcp-overlay-root', 'browsermcp-annotate']);
const ownLayer = (node: Node | null): boolean => node instanceof Element && OWN_LAYERS.has(node.id);
const SHADOW_HOST_TAGS = new Set(['ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'DIV', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'MAIN', 'NAV', 'P', 'SECTION', 'SPAN']);
const DOCUMENT_NON_OVERLAY_TAGS = new Set(['HEAD', 'BODY', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
/** Checked state bitmask per host: 1=checked, 2=checked while :defined, 4=checked while :popover-open. */
const shadowChecked = new WeakMap<Element, number>();
const MAX_SHADOW_CANDIDATES = 64;
function shadowCheckState(el: Element, custom: boolean, prev: number): number {
  const hasPopover = el.hasAttribute('popover');
  // Fast steady-state path: already checked in all applicable states.
  if (!hasPopover && ((custom && (prev & 3) === 3) || (!custom && (prev & 1) === 1))) return prev;
  let state = 1;
  if (custom && el.matches(':defined')) state |= 2;
  if (hasPopover) {
    try { if (el.matches(':popover-open')) state |= 4; } catch { /* unsupported pseudo-class */ }
  }
  return state;
}
/**
 * Elements that may host a closed shadow root, for the host to check through CDP: custom elements (including
 * unregistered ones such as extension overlays that never call customElements.define), popover hosts, overlays
 * mounted directly on <html> or <body>, and empty host-capable elements including 0x0 fixed/top-layer portals.
 * Prioritized so extension overlays are never starved by hundreds of light-DOM elements, and re-checked only
 * when an element upgrades (:defined) or opens as a popover (:popover-open).
 */
export function closedShadowCandidates(): Element[] {
  const tier1: Array<{ el: Element; state: number }> = [];
  const tier2: Array<{ el: Element; state: number }> = [];
  const tier3: Array<{ el: Element; state: number }> = [];
  const visit = (root: Document | ShadowRoot, inShadow: boolean) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, (node) => ownLayer(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
    for (let n = walker.nextNode() as Element | null; n; n = walker.nextNode() as Element | null) {
      const shadow = n.shadowRoot;
      if (shadow) { visit(shadow, true); continue; }
      const custom = n.localName.includes('-');
      if (!custom && !SHADOW_HOST_TAGS.has(n.tagName)) continue;
      const prev = shadowChecked.get(n) ?? 0;
      const state = shadowCheckState(n, custom, prev);
      if ((prev & state) === state) continue;
      const underHtml = !inShadow && n.parentElement === document.documentElement && !DOCUMENT_NON_OVERLAY_TAGS.has(n.tagName);
      const popover = n.hasAttribute('popover');
      if (underHtml || popover || (custom && !(state & 2))) {
        tier1.push({ el: n, state });
        continue;
      }
      const empty = !n.childElementCount && !(n.textContent ?? '').trim();
      if (!custom && !empty) continue;
      const underBody = !inShadow && n.parentElement === document.body;
      if (inShadow || underBody) {
        tier2.push({ el: n, state });
        continue;
      }
      if (!custom) {
        const r = n.getBoundingClientRect();
        if (!r.width || !r.height) {
          // Leave display:none hosts unchecked so they are inspected if shown later.
          try { if (getComputedStyle(n).display === 'none') continue; } catch { continue; }
        }
      }
      tier3.push({ el: n, state });
    }
  };
  visit(document, false);
  const picked = [...tier1, ...tier2, ...tier3].slice(0, MAX_SHADOW_CANDIDATES);
  for (const { el, state } of picked) shadowChecked.set(el, (shadowChecked.get(el) ?? 0) | state);
  return picked.map(item => item.el);
}
/** Called by the host on a closed ShadowRoot it resolved into this world. */
export function adoptShadowRoot(root: unknown): boolean {
  if (!(root instanceof ShadowRoot) || !root.host || nativeShadowRoot.call(root.host)) return false;
  adoptedRoots.set(root.host, root);
  watchDocument(root, true);
  return true;
}

// ── page activity: did an action change anything, and when did the page go quiet ──
// One watcher per isolated world, installed with the module, so it has history before the first action. It sees the
// shared DOM without writing to it. Same-origin child documents count as this page (a datepicker in an iframe).
// Mutations that are not the page reacting are ignored: our own overlay layers, attribute writes that keep the old
// value (sites that rewrite a class every frame), and repeated style writes on one element (animation loops). A style
// write counts once it is the first on its element for STYLE_REPEAT_MS, so a menu shown with style.display still counts.
const STYLE_REPEAT_MS = 200;
const activityState = { n: 0, last: performance.now(), installed: performance.now() };
const watchedDocuments = new WeakSet<Document | ShadowRoot>();
const styledAt = new WeakMap<Node, number>();
function bump(at: number): void { activityState.n++; activityState.last = at; }
function watchDocument(doc: Document | ShadowRoot, counted: boolean): void {
  if (watchedDocuments.has(doc)) return;
  watchedDocuments.add(doc);
  if (counted) bump(performance.now());
  new MutationObserver((records) => {
    const now = performance.now();
    let real = false;
    for (const r of records) {
      if (ownLayer(r.target) || [...r.addedNodes, ...r.removedNodes].some(ownLayer)) continue;
      if (r.type === 'attributes') {
        const target = r.target as Element;
        if (r.oldValue === target.getAttributeNS(r.attributeNamespace, r.attributeName!)) continue;
        if (r.attributeName === 'style') {
          const previous = styledAt.get(target);
          styledAt.set(target, now);
          // Without history (first write right after install) a style write cannot be told apart from an animation.
          if (previous === undefined ? now - activityState.installed < STYLE_REPEAT_MS : now - previous <= STYLE_REPEAT_MS) continue;
        }
      }
      real = true;
    }
    if (real) bump(now);
  }).observe(doc, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true });
  // input/change are composed and reach the document; scroll inside a shadow tree does not bubble out of it.
  for (const type of doc instanceof Document ? ['input', 'change', 'scroll'] : ['scroll']) doc.addEventListener(type, () => bump(performance.now()), true);
}
/** A document-level MutationObserver does not see inside shadow trees: watch each one (open or adopted closed). */
function watchShadowRoots(root: Document | ShadowRoot, counted: boolean): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const shadow = (n as Element).shadowRoot;
    if (!shadow) continue;
    watchDocument(shadow, counted);
    watchShadowRoots(shadow, counted);
  }
}
function watchFrames(doc: Document, counted: boolean): void {
  let frames: Iterable<Element>;
  try { frames = query('css=iframe,frame', doc); } catch { frames = doc.querySelectorAll('iframe,frame'); }
  for (const frame of frames) {
    let child: Document | null = null;
    try { child = (frame as HTMLIFrameElement).contentDocument; } catch { child = null; }
    if (!child) continue; // cross-origin: its own world reports it
    watchDocument(child, counted);
    watchFrames(child, counted);
  }
}
watchDocument(document, false);
watchFrames(document, false);

/** What has rendered so far: the document's own URL (a new tab first shows the browser's placeholder page under the
 * target URL), its parse state, and the length and head of its visible text. Cheap enough to poll. */
export function contentProbe(): ContentProbe {
  const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim();
  return { href: location.href, ready: document.readyState, chars: text.length, head: text.slice(0, 200) };
}

/** A document identity shared by every world of one document: it changes when the frame navigates to a new document. */
const documentId = (): string => String(performance.timeOrigin);
/** Snapshot before an action, compared after it: the action navigated, changed this page, or did nothing visible to the DOM. */
export function activity(args: { scan?: boolean } = {}): ActivityInfo {
  watchFrames(document, true);
  // Before an action: start watching shadow trees, so a change inside one counts as the action's effect.
  if (args.scan) watchShadowRoots(document, false);
  const now = performance.now();
  return { n: activityState.n, idleMs: Math.round(now - activityState.last), ready: document.readyState, url: location.href, doc: documentId() };
}

// ── frames ──
let probedFrame: Element | null = null;
export function frameElement(): Element | null { return probedFrame?.isConnected ? probedFrame : null; }
/** Every iframe/frame element in this document in document order, piercing open and adopted closed shadow roots. */
export function frameElements(): Element[] { return query('css=iframe,frame'); }
function probeFrameElement(fe: HTMLIFrameElement, scroll = false): FrameProbeResult {
  probedFrame = fe;
  let sameOrigin = false; try { sameOrigin = Boolean(fe.contentWindow && fe.contentWindow.document); } catch { sameOrigin = false; }
  if (scroll) try { fe.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior }); } catch { /* not scrollable */ }
  const r = fe.getBoundingClientRect();
  const cs = getComputedStyle(fe);
  return { found: true, sameOrigin, x: r.left + fe.clientLeft + (parseFloat(cs.paddingLeft) || 0), y: r.top + fe.clientTop + (parseFloat(cs.paddingTop) || 0), src: fe.src || '' };
}
export function frameProbe(args: { step: string | number; scroll?: boolean }): FrameProbeResult {
  probedFrame = null;
  const list = typeof args.step === 'number' ? query('css=iframe,frame') : query(args.step);
  const fe = (typeof args.step === 'number' ? list[args.step] : list[0]) as HTMLIFrameElement | undefined;
  if (!fe || !/^(IFRAME|FRAME)$/.test(fe.tagName)) return { found: false };
  return probeFrameElement(fe, args.scroll);
}
/** If viewport point (x, y) lands on an iframe/frame (including inside shadow roots), remember it and report its content box origin. */
export function frameAtPoint(args: { x: number; y: number }): FrameProbeResult {
  probedFrame = null;
  const fe = deepElementFromPoint(args.x, args.y) as HTMLIFrameElement | null;
  if (!fe || !/^(IFRAME|FRAME)$/.test(fe.tagName)) return { found: false };
  return probeFrameElement(fe, false);
}
export function clearFrameProbe(): void { probedFrame = null; }

// ── click delivery: a real mouse event must hit the page; DOM click is an explicit other call ──
let probeHits = 0;
let probeCleanup: (() => void) | null = null;
/** Listen before the host dispatches the mouse event. Capture phase, so a handler that stops the event still counts as delivery. */
export function armClickProbe(): void {
  probeCleanup?.();
  probeHits = 0;
  const on = () => { probeHits++; };
  document.addEventListener('pointerdown', on, true);
  document.addEventListener('mousedown', on, true);
  probeCleanup = () => {
    document.removeEventListener('pointerdown', on, true);
    document.removeEventListener('mousedown', on, true);
    probeCleanup = null;
  };
}
export function readClickProbe(): boolean {
  const hit = probeHits > 0;
  probeCleanup?.();
  probeHits = 0;
  return hit;
}

/** HTMLElement.click() on a resolved element. No scroll, no hit-test, no mouse event — the caller already chose this instead of a pointer. */
export function domClick(args: DomClickArgs): DomClickResult {
  let matches = query(args.selector);
  const primary = matches.length > 0;
  if (!primary && args.fallback) matches = query(args.fallback);
  const el = singleTarget(matches, args.selector, args.name);
  if ('error' in el) return el;
  const label = targetLabel(args);
  if (label !== undefined && primary) { const conflict = labelConflict(el, label); if (conflict) return conflict; }
  const enabled = stateOf(el, 'enabled');
  if (!enabled.matches) return { error: { code: 'not_enabled', message: `element is not enabled${enabled.received.startsWith('error:') ? ` (${enabled.received.slice(6)})` : ''}`, candidates: [candidate(el)] }, retry: true };
  rememberActionTarget(el);
  (el as HTMLElement).click();
  const b = el.getBoundingClientRect();
  return { ok: true, ref: ariaRefOf(el), tag: el.tagName.toLowerCase(), selector: replaySelector(el), x: b.width > 0 ? b.left + b.width / 2 : 0, y: b.height > 0 ? b.top + b.height / 2 : 0 };
}

// ── reading: linear text, not the action map ──
const READ_MAX_CHARS = 60_000;
/** 0.8 viewport per step, so this reaches a finite page of about 30 screens before giving up. */
const READ_MAX_STEPS = 40;
/** Growths at the bottom, not reset while scrolling through what was just appended. */
const READ_UNBOUNDED_GROWS = 3;

interface ScrollPort { read(): { x: number; y: number; height: number; scrollHeight: number }; scrollTo(x: number, y: number): void }

function asPort(el: Element, heightFallback: number): ScrollPort {
  return {
    read: () => ({
      x: el.scrollLeft || 0,
      y: el.scrollTop || 0,
      height: el.clientHeight || heightFallback,
      scrollHeight: el.scrollHeight || 0,
    }),
    scrollTo(x: number, y: number) {
      const left = Math.max(0, x);
      const top = Math.max(0, y);
      try { el.scrollTo({ left, top, behavior: 'instant' }); } catch { /* unsupported scrollTo */ }
      el.scrollLeft = left;
      el.scrollTop = top;
    },
  };
}

/** The scrollport that can still move. An inner overflow box wins when it has more hidden content than the document. */
function pickPort(): ScrollPort {
  const root = document.scrollingElement || document.documentElement;
  const doc = asPort(root, window.innerHeight || 800);
  let best = doc;
  let bestRange = doc.read().scrollHeight - doc.read().height;
  if (!document.body) return doc;
  for (const el of query('css=*', document.body)) {
    let oy = '';
    try { oy = getComputedStyle(el).overflowY; } catch { oy = ''; }
    if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
    const port = asPort(el, 0);
    const m = port.read();
    if (m.height <= 0) continue;
    const range = m.scrollHeight - m.height;
    if (range > bestRange + 1) { best = port; bestRange = range; }
  }
  return best;
}
/** A closed <details> shows only its <summary>: anything else inside has no box on screen. */
function inClosedDetails(node: Node): boolean {
  let child: Node = node;
  for (let parent: Node | null = node.parentNode; parent; child = parent, parent = parent.parentNode ?? (parent as ShadowRoot).host ?? null) {
    if (parent instanceof HTMLDetailsElement && !parent.open && child.nodeName !== 'SUMMARY') return true;
  }
  return false;
}
function skipRead(el: Element | null, visible: WeakMap<Element, boolean>): boolean {
  if (el && inClosedDetails(el)) return true;
  while (el) {
    const tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return true;
    if (ownLayer(el)) return true;
    if (el.hasAttribute('hidden')) return true;
    const cached = visible.get(el);
    if (cached === false) return true;
    if (cached === undefined) {
      const style = getComputedStyle(el);
      // opacity:0 is not inherited, so every ancestor is checked: text inside a transparent banner is not on screen.
      const shown = style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0';
      visible.set(el, shown);
      if (!shown) return true;
    }
    el = el.parentElement ?? (el.getRootNode() as ShadowRoot).host ?? null;
  }
  return false;
}
/**
 * The text a person can see under root: rendered, not transparent, open shadow roots included. Block boundaries become
 * spaces so words from adjacent blocks never run together; inline boundaries add nothing, so `Hel<b>lo</b>` stays one word.
 */
function shownText(root: Element): string {
  if (skipRead(root, new WeakMap())) return '';
  const parts: string[] = [];
  // visibility is inherited and a child may set it back to visible, so a hidden element is still descended into.
  const visit = (node: Node, textShown: boolean) => {
    for (const n of node.childNodes) {
      if (node instanceof HTMLDetailsElement && !node.open && n.nodeName !== 'SUMMARY') continue;
      if (n.nodeType === Node.TEXT_NODE) { if (textShown) parts.push(n.textContent ?? ''); continue; }
      if (!(n instanceof Element) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.tagName) || ownLayer(n) || n.hasAttribute('hidden')) continue;
      // display:none and opacity:0 hide the whole subtree; ancestors were already checked on the way down.
      const style = getComputedStyle(n);
      if (style.display === 'none' || style.opacity === '0') continue;
      const shown = style.visibility !== 'hidden' && style.visibility !== 'collapse';
      const block = n.tagName === 'BR' || (style.display !== 'inline' && style.display !== 'contents');
      if (block) parts.push(' ');
      visit(n, shown);
      if (n.shadowRoot) visit(n.shadowRoot, shown);
      if (block) parts.push(' ');
    }
  };
  visit(root, true);
  if (root.shadowRoot) visit(root.shadowRoot, true);
  return parts.join('').replace(/\s+/g, ' ').trim();
}
/** Playwright's visible (a box, not visibility:hidden) and not transparent: what a person can see, for verification. */
function shownElement(el: Element): boolean {
  return is(el, 'visible') && !skipRead(el, new WeakMap());
}
function pageLines(): Array<{ node: Node; text: string }> {
  const out: Array<{ node: Node; text: string }> = [];
  const docRoot = document.documentElement ?? document.body;
  if (!docRoot) return out;
  const visible = new WeakMap<Element, boolean>();
  const visit = (root: Node) => {
    for (const n of root.childNodes) {
      if (root instanceof HTMLDetailsElement && !root.open && n.nodeName !== 'SUMMARY') continue;
      if (n.nodeType === Node.TEXT_NODE) {
        const parent = n.parentElement ?? (n.getRootNode() as ShadowRoot).host;
        if (!skipRead(parent, visible)) {
          const t = (n.textContent || '').replace(/\s+/g, ' ').trim();
          if (t) out.push({ node: n, text: t });
        }
      } else if (n instanceof Element && !skipRead(n, visible)) {
        visit(n);
        if (n.shadowRoot) visit(n.shadowRoot);
      }
    }
  };
  visit(docRoot);
  return out;
}

/**
 * Text of a bounded page. Scrolls to mount lazy content, tracks nodes already seen, then restores the scroll position.
 * A feed that grows every time we reach the bottom stops after a few passes: the head already read is the answer.
 */
const READ_CAPTURE_MAX_CHARS = 240_000;
const READ_PREFIX = Math.random().toString(36).slice(2);
let readSeq = 0;
let lastRead: { id: string; text: string; reachedBottom: boolean; reason?: 'scan_limit' | 'unbounded' } | null = null;
function sliceRead(capture: NonNullable<typeof lastRead>, start: number, maxChars: number): ReadTextResult {
  const text = capture.text.slice(start, start + maxChars);
  const nextStart = start + text.length < capture.text.length ? start + text.length : undefined;
  const complete = capture.reachedBottom && nextStart === undefined;
  return { readId: capture.id, text, complete, ...(!complete && { reason: nextStart !== undefined ? 'budget' as const : capture.reason ?? 'scan_limit' as const }), chars: text.length, start, ...(nextStart !== undefined && { nextStart }) };
}
export async function readText(args: ReadTextArgs = {}): Promise<ReadTextResult> {
  const maxChars = args.maxChars && args.maxChars > 0 ? Math.round(args.maxChars) : READ_MAX_CHARS;
  const start = args.start && args.start > 0 ? Math.round(args.start) : 0;
  if (args.readId) return lastRead?.id === args.readId ? sliceRead(lastRead, start, maxChars) : { readId: args.readId, text: '', complete: false, reason: 'stale', chars: 0, start };
  if (start) return { readId: '', text: '', complete: false, reason: 'stale', chars: 0, start };
  const maxSteps = args.maxSteps && args.maxSteps > 0 ? Math.round(args.maxSteps) : READ_MAX_STEPS;
  const waitMs = args.waitMs === undefined ? 40 : Math.max(0, args.waitMs);
  const wait = () => new Promise((r) => setTimeout(r, waitMs));
  const port = pickPort();
  const saved = port.read();
  const seen = new WeakMap<Node, string>();
  const lines: string[] = [];
  let chars = 0;
  const absorb = () => {
    for (const { node, text } of pageLines()) {
      if (seen.get(node) === text) continue;
      seen.set(node, text);
      const separator = lines.length ? 1 : 0;
      const remaining = READ_CAPTURE_MAX_CHARS - chars - separator;
      if (remaining <= 0) break;
      const kept = text.slice(0, remaining);
      chars += kept.length + separator;
      lines.push(kept);
    }
  };
  const finish = (reachedBottom: boolean, reason?: 'scan_limit' | 'unbounded'): ReadTextResult => {
    lastRead = { id: `${READ_PREFIX}-${++readSeq}`, text: lines.join('\n'), reachedBottom, reason };
    return sliceRead(lastRead, 0, maxChars);
  };
  try {
    port.scrollTo(saved.x, 0);
    // Count height increases and do not reset them while scrolling through a tall append.
    let grows = 0;
    let lastHeight = port.read().scrollHeight;
    for (let step = 0; step < maxSteps; step++) {
      await wait();
      absorb();
      if (chars >= READ_CAPTURE_MAX_CHARS) return finish(false, 'scan_limit');
      const m = port.read();
      // Only a growth at the previous bottom counts. A taller image mid-page does not make this a feed.
      const reachedPriorBottom = m.y + m.height >= lastHeight - 1;
      if (reachedPriorBottom && m.scrollHeight > lastHeight + 1) {
        grows++;
        if (grows >= READ_UNBOUNDED_GROWS) return finish(false, 'unbounded');
      }
      lastHeight = m.scrollHeight;
      const atBottom = m.y + m.height >= m.scrollHeight - 1;
      if (atBottom) {
        const heightBefore = m.scrollHeight;
        port.scrollTo(saved.x, m.y + 1);
        await wait();
        absorb();
        if (chars >= READ_CAPTURE_MAX_CHARS) return finish(false, 'scan_limit');
        const after = port.read();
        if (after.scrollHeight <= heightBefore + 1) return finish(true);
        grows++;
        lastHeight = after.scrollHeight;
        if (grows >= READ_UNBOUNDED_GROWS) return finish(false, 'unbounded');
      }
      const here = port.read();
      port.scrollTo(saved.x, here.y + Math.max(1, Math.floor(here.height * 0.8)));
    }
    return finish(false, 'scan_limit');
  } finally {
    port.scrollTo(saved.x, saved.y);
  }
}

// ── observation: the aria snapshot is the action map, not the document ──
const CRED = /user[-_ ]?name|e[-_ ]?mail|one[-_ ]?time[-_ ]?code|password|passcode|passwd|\botp\b|\b(?:2fa|mfa)\b|phone|mobile|\btel\b|\bcc-|cvc|cvv|csc|card|credit|payment|security[-_ ]?code|\biban\b|account[-_ ]?number|routing|ssn|social[-_ ]?security/i;
/** Credential fields never expose their value to the model (the ChatGPT plugin's rule). */
export function isCredentialField(el: Element): boolean {
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return false;
  if ((el as HTMLInputElement).type === 'password') return true;
  const hay = ['type', 'autocomplete', 'id', 'name', 'placeholder', 'aria-label', 'title'].map((a) => el.getAttribute(a) || '').join(' ');
  return CRED.test(hay);
}
function intersectsViewport(el: Element): boolean {
  const vw = window.visualViewport?.width ?? innerWidth, vh = window.visualViewport?.height ?? innerHeight;
  for (const r of el.getClientRects()) if (r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh) return true;
  return false;
}
function observationRoot(args: AriaArgs): Element | Document {
  if (args.ref) return requireRef(args.ref);
  if (!args.selector) return document;
  let matches = query(args.selector);
  if (!matches.length && args.fallback) matches = query(args.fallback);
  return requireSingleTarget(matches, args.selector, args.name);
}

// ── state the ARIA tree does not carry ──
/** An empty text-level leaf the patched snapshot kept because it is a field of a record (see extract-playwright-injected). */
const SLOT_TAGS = new Set(['P', 'SPAN', 'DIV', 'DD', 'TD', 'EM', 'STRONG', 'B', 'SMALL', 'LABEL', 'TIME', 'DATA', 'OUTPUT']);
function isEmptySlot(el: Element): boolean {
  if (!SLOT_TAGS.has(el.tagName) || el.children.length || (el.textContent ?? '').trim()) return false;
  const box = el.getBoundingClientRect();
  return !(box.width > 0 && box.height > 0); // still painting a box: a decoration, not a missing value
}
/** Class tokens that look authored (salary, job-salary), not generated (css-1x2y3z, sc-AbCdE, _a3f9). */
function namingTokens(el: Element): string[] {
  const tokens = [...el.classList].filter(t => t.length <= 32 && /^[a-z][a-z0-9]*(?:[-_]{1,2}[a-z0-9]+)*$/i.test(t) && !/\d{3}|^(?:css|sc|jsx|svelte|emotion)-/i.test(t));
  return el.id && !/\d{3}/.test(el.id) ? [`#${el.id}`, ...tokens] : tokens;
}
const SELECTED_TOKEN = /^(?:.*[-_])?(?:cur|current|active|actived|selected|checked|on)$/i;
/**
 * Suffix for a snapshot line: [empty class="salary"] for an empty field, [current] for aria-current (Playwright drops
 * it), and [selected? class="cur"] when a sibling group without ARIA state marks exactly one member with a selection
 * class. The question mark says the state is inferred from styling, not declared.
 */
function stateHints(el: Element, empty: boolean): string {
  let out = '';
  if (empty) {
    const names = namingTokens(el);
    out += names.length ? ` [empty ${names[0].startsWith('#') ? `id="${names[0].slice(1)}"` : `class="${names.slice(0, 2).join(' ')}"`}]` : ' [empty]';
  }
  // Playwright gives a <details> disclosure no state: its summary (what a click toggles) says whether the content shows.
  const details = el.tagName === 'SUMMARY' && el.parentElement instanceof HTMLDetailsElement ? el.parentElement : null;
  if (details && !el.hasAttribute('aria-expanded')) out += details.open ? ' [expanded]' : ' [collapsed]';
  const current = el.getAttribute('aria-current');
  if (current && current !== 'false') out += current === 'true' ? ' [current]' : ` [current=${current}]`;
  else if (!['aria-selected', 'aria-pressed', 'aria-checked'].some(a => el.hasAttribute(a)) && !(el instanceof HTMLInputElement)) {
    const token = selectionToken(el);
    if (token) out += ` [selected? class="${token}"]`;
  }
  return out;
}
/** The selection class of el when it is the only one of its same-tag siblings (2..50 of them) that has one. */
function selectionToken(el: Element): string | null {
  const parent = el.parentElement;
  if (!parent) return null;
  const siblings = [...parent.children].filter(s => s.tagName === el.tagName);
  if (siblings.length < 2 || siblings.length > 50) return null;
  const marked = siblings.filter(s => [...s.classList].some(t => SELECTED_TOKEN.test(t)));
  if (marked.length !== 1 || marked[0] !== el) return null;
  return [...el.classList].find(t => SELECTED_TOKEN.test(t))!;
}

/** Roots to snapshot for a full-document capture: <body> plus any extension/portal overlays mounted directly under <html>. */
function documentAriaRoots(): Element[] {
  if (!document.body) return document.documentElement ? [document.documentElement] : [];
  const roots: Element[] = [document.body];
  for (const child of document.documentElement?.children ?? []) {
    if (!DOCUMENT_NON_OVERLAY_TAGS.has(child.tagName) && !ownLayer(child)) roots.push(child);
  }
  return roots;
}

export function aria(args: AriaArgs = {}): string {
  const root = observationRoot(args);
  const i = injected();
  annotatedRefs = [];
  resetRefsIfEngineChanged();
  const targets = root === document ? documentAriaRoots() : [root as Element];
  const out: string[] = [];
  const inAx = new Set<Element>();
  const captureOne = (target: Element) => {
    const raw: string = i.ariaSnapshot(target, { mode: 'ai' });
    if (!raw) return;
    // Resolve native refs through the same engine that emitted them, synchronously before any next ariaSnapshot overwrites them.
    const elements = new Map<string, Element>();
    for (const line of raw.split('\n')) {
      const match = ARIA_REF_LINE.exec(line);
      if (!match) continue;
      let refs: Element[];
      try { refs = i.querySelectorAll(i.parseSelector(`aria-ref=${match[2]}`), document); }
      catch { refs = []; }
      const el = refs[0];
      if (refs.length !== 1 || !el?.isConnected || el.ownerDocument !== document) {
        throw pageError('snapshot_ref_unavailable', `Could not resolve captured ref ${match[2]}.`, 'Retry the snapshot; if it repeats, read the element with a locator (innerText, getAttribute).');
      }
      elements.set(match[2], el);
      inAx.add(el);
    }
    let dropBelow: number | null = null; // indent depth of a dropped (offscreen) node: its deeper children go too
    for (const line of raw.split('\n')) {
      const indent = line.length - line.trimStart().length;
      if (dropBelow !== null) { if (indent > dropBelow) continue; dropBelow = null; }
      const m = ARIA_REF_LINE.exec(line);
      if (!m) { out.push(line); continue; }
      const el = elements.get(m[2])!;
      // pin the line to the element's stable ref (identity is independent of the viewport filter below)
      const empty = !m[4] && !m[1].includes(' "') && isEmptySlot(el);
      const hints = stateHints(el, empty);
      const closing = hints && m[3].endsWith("'") ? m[3].slice(0, -1) + hints + "'" : m[3] + hints;
      const ref = stableRefOf(el);
      const shown = /^\s*-\s'?([\w-]+)(?: "((?:[^"\\]|\\.)*)")?/.exec(m[1]);
      if (shown) {
        let name = '';
        try { name = shown[2] ? JSON.parse(`"${shown[2]}"`) : ''; } catch { /* not a JSON string: no re-find */ }
        refShown.delete(ref); refShown.set(ref, { role: shown[1], name });
        if (refShown.size > 5000) refShown.delete(refShown.keys().next().value!);
      }
      let rline = m[1] + ref + closing + (m[4] ?? '');
      // a ref opens that branch even when it is off screen; viewport is not a page of the tree.
      // An empty slot has no box of its own: it is on screen where its record is.
      if (args.viewport && !args.ref && !intersectsViewport(empty && el.parentElement ? el.parentElement : el)) { dropBelow = indent; continue; }
      if (m[4] && isCredentialField(el)) { out.push(rline.slice(0, rline.length - m[4].length) + ': <redacted>'); continue; }
      // Drop a value that just repeats the accessible name (Playwright renders `textbox "X": X` → the reported "X X" dup).
      if (m[4]) { const val = m[4].replace(/^:\s*/, '').trim(); if (val && rline.includes('"' + val + '"')) rline = rline.slice(0, rline.length - m[4].length); }
      out.push(rline);
    }
  };
  for (const target of targets) captureOne(target);
  annotatedRefs = [...inAx].map(stableRefOf);
  // AX snapshots omit hidden file controls. Include them as addressable upload targets.
  const missingFiles = [...(root instanceof HTMLInputElement && root.type === 'file' ? [root] : []), ...(query('css=input[type=file]', root) as HTMLInputElement[])].filter((el) => !inAx.has(el));
  for (const input of missingFiles.slice(0, 20)) {
    const label = input.labels?.[0]?.textContent?.trim() || input.getAttribute('aria-label') || input.name || 'file upload';
    const hidden = !is(input, 'visible') || !intersectsViewport(input);
    out.push(`- file-input ${JSON.stringify(label.slice(0, 100))} [ref=${stableRefOf(input)}]${hidden ? ' [hidden]' : ''}${input.multiple ? ' [multiple]' : ''}${input.accept ? ': ' + JSON.stringify('accepts ' + input.accept.slice(0, 100)) : ''}`);
  }
  if (missingFiles.length > 20) out.push(`- ${missingFiles.length - 20} more file inputs omitted`);
  // the plugin always ends its state with the focused element; ours names the focused ref so the next action can target it
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  const focusRef = active && active !== document.body && active !== document.documentElement && containsCrossShadow(root, active) ? ariaRefOf(active) : null;
  return out.join('\n') + (focusRef ? `\nFocused: [ref=${focusRef}]` : '');
}

/** Read live properties, not initial HTML value/checked attributes. */
function domAttributes(el: Element): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const key of ['id', 'name', 'type', 'role', 'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-expanded', 'aria-selected', 'aria-checked', 'aria-disabled', 'placeholder', 'title', 'href', 'src', 'contenteditable', 'tabindex', 'data-testid']) {
    const value = el.getAttribute(key); if (value !== null) attrs[key] = value;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    attrs.value = isCredentialField(el) ? '<redacted>' : el.value;
    attrs.disabled = String(el.disabled);
    attrs.required = String(el.required);
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) attrs.readonly = String(el.readOnly);
  if (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type)) { attrs.checked = String(el.checked); attrs.indeterminate = String(el.indeterminate); }
  if (el instanceof HTMLOptionElement) attrs.selected = String(el.selected);
  if (el instanceof HTMLSelectElement || el instanceof HTMLInputElement && el.type === 'file') attrs.multiple = String(el.multiple);
  return attrs;
}

const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton', 'switch', 'tab', 'treeitem', 'searchbox']);
function isControl(el: Element): boolean {
  return /^(A|BUTTON|INPUT|SELECT|TEXTAREA|DETAILS|SUMMARY|OPTION)$/.test(el.tagName)
    || el.hasAttribute('onclick') || el.hasAttribute('href') || (el as HTMLElement).isContentEditable
    || (el.hasAttribute('tabindex') && Number(el.getAttribute('tabindex')) >= 0)
    || INTERACTIVE_ROLES.has(el.getAttribute('role') ?? '');
}

/** Independent DOM evidence, including open shadow roots; shares stable refs with ARIA and actions. */
export function visibleDom(args: ObserveFrameArgs = {}): DomSnapshot {
  const root = observationRoot(args);
  const elements = [...(root instanceof Element ? [root] : []), ...query('css=*', root)]
    .filter(el => isControl(el) && is(el, 'visible') && (args.viewport === false || intersectsViewport(el)));
  const start = Math.max(0, Math.floor(args.start ?? 0));
  const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 60)));
  const entries = elements.slice(start, start + limit).map(el => {
    let truncated = false;
    const clip = (value: string, max: number) => { if (value.length <= max) return value; truncated = true; return value.slice(0, max) + '…'; };
    return { ref: ariaRefOf(el)!, tag: el.tagName.toLowerCase(), text: clip(isCredentialField(el) ? '<redacted>' : text(el), 160), attrs: Object.fromEntries(Object.entries(domAttributes(el)).map(([k, v]) => [k, clip(v, 300)])), truncated };
  });
  const nextStart = start + entries.length < elements.length ? start + entries.length : undefined;
  return { entries, total: elements.length, start, ...(nextStart !== undefined && { nextStart }), scope: args.viewport === false ? 'document' : 'viewport' };
}

/** Capture one document and describe its frame owners without entering or scrolling them. */
export function observeFrame(args: ObserveFrameArgs = {}): FrameObservation {
  const content = args.format === 'dom' ? { dom: visibleDom(args) } : { state: aria(args) };
  const root = observationRoot(args);
  const children = root ? [...(root instanceof Element && /^(IFRAME|FRAME)$/.test(root.tagName) ? [root] : []), ...query('css=iframe,frame', root)]
    .filter(el => el.getAttribute('aria-hidden') !== 'true' && is(el, 'visible') && (!args.viewport || intersectsViewport(el)))
    .map(el => ({ ref: ariaRefOf(el)!, id: el.id, name: el.getAttribute('name') ?? '', src: el.getAttribute('src') ?? '' })) : [];
  return { ...content, children };
}

/** Exact evidence for a single target, with the same strict resolution as actions and no scrolling. */
export function readElement(args: FindArgs): ElementDetails | ResolveFail {
  let matches = query(args.selector);
  if (!matches.length && args.fallback) matches = query(args.fallback);
  const el = singleTarget(matches, args.selector, args.name);
  if ('error' in el) return el;
  return { ref: ariaRefOf(el)!, tag: el.tagName.toLowerCase(), name: nameOf(el), text: isCredentialField(el) ? '<redacted>' : (el as HTMLElement).innerText ?? el.textContent ?? '', attrs: domAttributes(el) };
}

const describe = (el: Element, i: number): FindEntry => {
  const attrs = Object.fromEntries(Object.entries(domAttributes(el)).map(([key, value]) => [key, value.slice(0, 200)]));
  return { nth: i, ref: ariaRefOf(el), selector: replaySelector(el), tag: el.tagName.toLowerCase(), role: roleOf(el), name: nameOf(el).slice(0, 120), text: text(el).slice(0, 120), attrs, visible: is(el, 'visible'), enabled: stateOf(el, 'enabled').received.startsWith('error:') ? null : is(el, 'enabled'), editable: stateOf(el, 'editable').received.startsWith('error:') ? null : is(el, 'editable'), box: box(el) };
};

/** Same engine, same selector and fallback as act; every entry is replayable via `selector` and `ref`. */
export function find(args: FindArgs): FindResult {
  let usedSelector = args.selector;
  let matches = query(args.selector);
  if (!matches.length && args.fallback) { usedSelector = args.fallback; matches = query(args.fallback); }
  const visible_n = matches.filter((m) => is(m, 'visible')).length;
  return { matches_n: matches.length, visible_n, selector: usedSelector, entries: matches.slice(0, Math.max(1, Math.min(args.limit, 100))).map(describe) };
}

/** Search DOM evidence independently of ARIA, including attributes, live values and open shadow roots. */
export function findByQuery(args: { query: string; limit: number }): QueryFindResult {
  const q = args.query.trim().toLowerCase();
  if (!q) return { matches_n: 0, entries: [] };
  const entries: QueryFindResult['entries'] = [];
  let matches = 0;
  for (const el of query('css=*')) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || !is(el, 'visible')) continue;
    const ownText = [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent ?? '').join(' ');
    const evidence = [ownText, ...(isControl(el) ? [text(el), nameOf(el)] : []), ...Object.values(domAttributes(el))].join(' ').toLowerCase();
    if (!evidence.includes(q)) continue;
    matches++;
    if (entries.length >= Math.max(1, Math.min(args.limit, 50))) continue;
    const ancestors: Element[] = [];
    let node: Element | null = el;
    while (node && ancestors.length < 8) {
      ancestors.push(node);
      node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host || null);
    }
    const interactive = ancestors.find(isControl);
    entries.push({ ...describe(el, matches - 1), path: ancestors.slice(1, 5).reverse().map(n => `${n.tagName.toLowerCase()}${n.id ? '#' + n.id : ''}`), interactiveAncestorRef: interactive ? ariaRefOf(interactive) : null });
  }
  return { matches_n: matches, entries };
}

/** The element under a viewport point and up to three ancestors: turns visual evidence into locators. */
export function elementAt(args: { x: number; y: number }): ElementAtResult {
  const el = deepElementFromPoint(args.x, args.y);
  if (!el) return { matches_n: 0, entries: [] };
  const chain: Element[] = []; let n: Element | null = el;
  while (n && n !== document.body && n !== document.documentElement && chain.length < 4) { chain.push(n); n = n.parentElement ?? ((n.getRootNode() as ShadowRoot).host || null); }
  return { matches_n: chain.length, entries: chain.map(describe) };
}

// ── screenshot annotation: public refs from the last successful ARIA capture ──
const ANNOTATE_ID = 'browsermcp-annotate';
export function annotate(): number {
  unannotate();
  resetRefsIfEngineChanged();
  const layer = document.createElement('div');
  layer.id = ANNOTATE_ID;
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('style', 'all:initial;position:fixed;inset:0;z-index:2147483645;pointer-events:none;font:11px/1 -apple-system,Segoe UI,Arial,sans-serif;');
  let count = 0;
  for (const ref of annotatedRefs) {
    const el = liveElement(ref); if (!el || !is(el, 'visible') || !intersectsViewport(el)) continue;
    const r = el.getBoundingClientRect();
    const tag = document.createElement('span');
    tag.textContent = ref; // the label matches the ref observe shows
    tag.setAttribute('style', `position:absolute;left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top - 12)}px;background:#1d4ed8;color:#fff;padding:1px 3px;border-radius:2px;white-space:nowrap;`);
    const outline = document.createElement('div');
    outline.setAttribute('style', `position:absolute;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;outline:1px solid rgba(29,78,216,.8);`);
    layer.append(outline, tag);
    if (++count >= 300) break;
  }
  document.documentElement.appendChild(layer);
  return count;
}
export function unannotate(): void { document.getElementById(ANNOTATE_ID)?.remove(); }

/** Evaluate an expectation once (the host polls until it holds or times out). */
const fold = (value: string): string => value.replace(/\s+/g, ' ').trim().toLowerCase();
export function check(args: CheckArgs): CheckResult {
  const failed: string[] = [];
  const actual: Record<string, unknown> = {};
  let element: Element | undefined;
  if (args.selector !== undefined) {
    let matches = query(args.selector);
    if (!matches.length && args.fallback) matches = query(args.fallback);
    element = matches.length ? requireSingleTarget(matches, args.selector, args.targetName) : undefined;
    // A text locator resolves to the innermost element containing the text; for a text node directly inside a closed
    // <details> that is the details element itself, which is visible. "Is this text visible" asks about the text.
    actual.visible = !!element && shownElement(element) && (args.targetText === undefined || fold(shownText(element)).includes(fold(args.targetText)));
    const visibilityOnly = ['text', 'notText', 'value', 'checked', 'selected', 'enabled'].every(key => args[key as keyof CheckArgs] === undefined);
    if (args.visible !== undefined || visibilityOnly) {
      if (actual.visible !== (args.visible ?? true)) failed.push(`visible is ${actual.visible}, expected ${args.visible ?? true}`);
    }
    if (!element && !visibilityOnly) failed.push('target matches nothing');
  }
  if (args.selector === undefined || element) {
    const root = element ?? document.documentElement ?? document.body;
    const content = element && isCredentialField(element) ? '<redacted>' : root ? shownText(root) : '';
    if (args.text !== undefined || args.notText !== undefined) {
      actual.text = content.slice(0, 1000);
      if (args.text !== undefined && !content.includes(args.text)) failed.push(`text does not include "${args.text}"`);
      if (args.notText !== undefined && content.includes(args.notText)) failed.push(`text still includes "${args.notText}"`);
    }
    if (element) {
      if (args.value !== undefined) {
        const value = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement
          ? element.value : (element as HTMLElement).isContentEditable ? element.textContent ?? '' : undefined;
        actual.value = isCredentialField(element) ? '<redacted>' : value ?? null;
        if (value !== args.value) failed.push('value does not match');
      }
      for (const key of ['checked', 'enabled'] as const) {
        if (args[key] === undefined) continue;
        const state = stateOf(element, key);
        actual[key] = state.received.startsWith('error:') ? null : state.matches;
        if (actual[key] !== args[key]) failed.push(`${key} is ${actual[key]}, expected ${args[key]}`);
      }
      if (args.selected !== undefined) {
        actual.selected = element instanceof HTMLSelectElement ? [...element.selectedOptions].map(option => option.value) : null;
        const values = actual.selected as string[] | null;
        if (!values || values.length !== args.selected.length || !values.every(value => args.selected!.includes(value))) failed.push('selected values do not match');
      }
    }
  }
  if (args.url !== undefined && !location.href.includes(args.url)) failed.push(`url ${location.href} does not include "${args.url}"`);
  if (args.title !== undefined && !document.title.includes(args.title)) failed.push(`title "${document.title}" does not include "${args.title}"`);
  return { ok: failed.length === 0, failed, url: location.href, title: document.title, actual };
}

/**
 * Current values of the secret fields in this document, its open shadow roots and same-origin frames: passwords,
 * one-time codes, card numbers and security codes. The host removes these strings from everything it returns to the
 * model, however the agent's code read them (evaluate, network, logs). Values under 4 characters are not tracked.
 */
export function secretValues(): string[] {
  const out = new Set<string>();
  const visit = (root: Document | ShadowRoot, depth: number): void => {
    if (depth > 6) return;
    for (const el of root.querySelectorAll(SECRET_FIELD)) { const v = (el as HTMLInputElement).value; if (v && v.length >= 4) out.add(v); }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
      if (el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement) { try { const d = el.contentDocument; if (d) visit(d, depth + 1); } catch { /* cross-origin */ } }
    }
  };
  visit(document, 0);
  return [...out].slice(0, 32);
}

// ── Playwright locator reads and element operations (the agent API's locator.innerText(), isVisible(), …) ──
export type LocatorQueryResult = { value: unknown } | { missing: true } | { error: { code: string; message: string; hint?: string; candidates?: Candidate[] } };
const ALL_OPS = new Set(['count', 'allInnerTexts', 'allTextContents', 'pick', 'refs']);
/** Ops that answer for "no element" instead of waiting for one (Playwright: isVisible/isHidden never wait). */
const NO_WAIT = new Set(['isVisible', 'isHidden']);
export function locatorQuery(args: { selector: string; op: string; name?: string; event?: string; eventInit?: Record<string, unknown>; pick?: string }): LocatorQueryResult {
  let matches: Element[];
  try { matches = query(args.selector); }
  catch (e) {
    const code = (e as { code?: string })?.code;
    if (code) throw e;
    return { error: { code: 'invalid_selector', message: `Unexpected token in selector: ${(e as Error)?.message ?? String(e)}`, hint: 'Build locators with page.getByRole/getByText/getByLabel/locator(css); refs are written page.getByRef("e12").' } };
  }
  const op = args.op;
  if (ALL_OPS.has(op)) {
    if (op === 'count') return { value: matches.length };
    if (op === 'allInnerTexts') return { value: matches.map(el => isCredentialField(el) ? '<redacted>' : (el as HTMLElement).innerText ?? el.textContent ?? '') };
    if (op === 'allTextContents') return { value: matches.map(el => isCredentialField(el) ? '<redacted>' : el.textContent ?? '') };
    if (op === 'refs') return { value: matches.map(el => ariaRefOf(el)) };
    // pick: hand the matched elements to the page's own world through a DOM event both worlds see (locator.evaluate).
    for (const el of matches) el.dispatchEvent(new CustomEvent(args.pick!, { bubbles: true, composed: true }));
    return { value: matches.length };
  }
  if (!matches.length) {
    if (op === 'isVisible') return { value: false };
    if (op === 'isHidden') return { value: true };
    return { missing: true };
  }
  if (matches.length > 1) {
    const visible = matches.filter(el => is(el, 'visible'));
    return { error: ambiguity(matches.length, args.selector, visible.length, visible.length ? visible : matches, args.name) };
  }
  const el = matches[0];
  const state = (name: string): boolean | null => { const r = stateOf(el, name); return r.received.startsWith('error:') && name !== 'visible' ? null : r.matches; };
  switch (op) {
    case 'innerText': return { value: isCredentialField(el) ? '<redacted>' : (el as HTMLElement).innerText ?? el.textContent ?? '' };
    case 'textContent': return { value: isCredentialField(el) ? '<redacted>' : el.textContent };
    case 'innerHTML': return { value: el.innerHTML };
    case 'inputValue': {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) return { error: { code: 'not_an_input', message: 'Not an <input>, <textarea> or <select> element', hint: 'Use innerText() or textContent() for other elements.' } };
      return { value: isCredentialField(el) ? '<redacted>' : el.value };
    }
    case 'selectedValues': return { value: el instanceof HTMLSelectElement ? [...el.selectedOptions].map(o => o.value) : [] };
    case 'getAttribute': return { value: el.getAttribute(args.name ?? '') };
    case 'isVisible': return { value: is(el, 'visible') };
    case 'isHidden': return { value: !is(el, 'visible') };
    case 'isEnabled': return { value: state('enabled') };
    case 'isDisabled': return { value: state('disabled') };
    case 'isEditable': return { value: state('editable') };
    case 'isChecked': {
      const r = state('checked');
      if (r === null) return { error: { code: 'not_checkable', message: 'Not a checkbox or radio button', hint: 'isChecked() applies to checkboxes, radios and elements with role checkbox/radio/switch.' } };
      return { value: r };
    }
    case 'isFocused': { let a = document.activeElement; while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement; return { value: a === el }; }
    case 'boundingBox': { const r = el.getBoundingClientRect(); return { value: r.width || r.height ? { x: r.left, y: r.top, width: r.width, height: r.height } : null }; }
    case 'accessibleName': return { value: nameOf(el) };
    case 'role': return { value: roleOf(el) };
    case 'ref': return { value: ariaRefOf(el) };
    case 'blur': (el as HTMLElement).blur?.(); return { value: null };
    case 'scrollIntoView': el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior }); return { value: null };
    case 'selectText': {
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) { el.focus(); el.select(); }
      else { const range = document.createRange(); range.selectNodeContents(el); const sel = getSelection(); sel?.removeAllRanges(); sel?.addRange(range); }
      return { value: null };
    }
    case 'highlight': return { value: null };
    case 'dispatchEvent': {
      const type = String(args.event ?? '');
      const init = { bubbles: true, cancelable: true, composed: true, ...(args.eventInit ?? {}) };
      const event = /^(click|dblclick|mouse\w+|contextmenu)$/.test(type) ? new MouseEvent(type, init) : /^key/.test(type) ? new KeyboardEvent(type, init) : /^(focus|blur|focusin|focusout)$/.test(type) ? new FocusEvent(type, init) : /^(input|beforeinput)$/.test(type) ? new InputEvent(type, init) : new CustomEvent(type, init);
      el.dispatchEvent(event);
      return { value: null };
    }
  }
  return { error: { code: 'invalid_args', message: `unknown locator query ${op}` } };
}

export const api = { locatorQuery, check, resolve, resolveUpload, fileSelectionCount, pointInfo, focus, readValue, fill, isChecked, select, caretToEnd, actionTarget, clearActionTarget, activity, contentProbe, closedShadowCandidates, adoptShadowRoot, frameElements, frameProbe, frameAtPoint, frameElement, clearFrameProbe, aria, observeFrame, visibleDom, readElement, find, findByQuery, elementAt, annotate, unannotate, armClickProbe, readClickProbe, domClick, readText, secretValues };
export type PageApi = typeof api;

(globalThis as any)[PAGE_GLOBAL] = api;
