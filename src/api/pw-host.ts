/**
 * The host half of the agent API (src/mcp/js-playwright.mjs builds Playwright's Page/Locator in the guest; every
 * browser operation arrives here as one `op` with plain JSON). Each op runs on the session's own Tab through the
 * existing engine: locate → wait actionable → hit-test → real input → settle.
 *
 * Refs: the page module names elements with document-scoped ids (e<16 hex>_N) that route to their frame and never
 * collide across navigations. Agents see Playwright-style short refs (e12): this file aliases them per tab, in every
 * output and every incoming selector, so a ref from an earlier document is reported as stale instead of resolving to
 * whatever element now carries that number.
 */
import { copyFile, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { ActionError } from './errors.js';
import { Tab, type ActionOutcome } from './tab.js';
import type { Browser } from './browser.js';
import type { SessionContext } from './context.js';
import { pageArgument } from '../shared/api-contract.js';
import { parseKey } from '../shared/engine.js';
import type { FrameStep } from '../protocol.js';
import type { RuntimePage } from '../backends/page-types.js';
import type { ObserveResult } from './tab.js';

type Payload = Record<string, any>;
type Target = { selector: string; frame?: FrameStep[] };

const INTERNAL_REF = /e[a-f0-9]{16}_\d+/g;
const SHORT_REF = /aria-ref=((?:f\d+)?e\d+)(?![\w])/g;
const ENTER_FRAME = /\s*>>\s*internal:control=enter-frame\s*>>\s*/;

export type PwHost = (op: string, payload?: Payload) => Promise<unknown>;

export function createPwHost(browser: Browser, ctx: SessionContext): PwHost {
  const state = ctx.state;
  const aliases = (tabId: string) => {
    let a = state.refAliases.get(tabId);
    if (!a) state.refAliases.set(tabId, a = { toShort: new Map(), toLong: new Map(), next: 1 });
    return a;
  };
  /** Internal ids → e12, in any string or structure the agent will read. */
  const outward = <T>(tabId: string, value: T): T => {
    const a = aliases(tabId);
    const rename = (text: string) => text.replace(INTERNAL_REF, long => {
      let short = a.toShort.get(long);
      if (!short) { short = `e${a.next++}`; a.toShort.set(long, short); a.toLong.set(short, long); }
      return short;
    });
    const walk = (v: unknown): unknown => typeof v === 'string' ? rename(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
    return walk(value) as T;
  };
  /** e12 in a selector → the element's document-scoped id; an unknown ref is stale (or never existed). */
  const inward = (tabId: string, selector: string): string => selector.replace(SHORT_REF, (_m, short: string) => {
    const long = aliases(tabId).toLong.get(short);
    if (!long) throw new ActionError('stale_ref', `Ref ${short} is not from a snapshot of this page.`, 'Take a new snapshot (page.ariaSnapshot() or browser_snapshot) and use a ref it shows.');
    return `aria-ref=${long}`;
  });
  /** A locator target as the engine takes it: frameLocator parts become the frame route, a ref routes to its own frame. */
  const target = (tabId: string, t: Target): { selector: string; frame?: FrameStep[] } => {
    // Each part before an enter-frame is one whole selector for an iframe element (it may chain: "iframe >> nth=0").
    const parts = inward(tabId, t.selector).split(ENTER_FRAME);
    const selector = parts.pop()!;
    let frame: FrameStep[] = [...(t.frame ?? []), ...parts];
    const scope = /aria-ref=e([a-f0-9]{16})_/.exec(selector)?.[1];
    const routed = scope ? state.refFrames.get(tabId)?.get(scope) : undefined;
    if (routed && !frame.length) frame = routed;
    return { selector, ...(frame.length && { frame }) };
  };

  const tab = (id: unknown): Tab => {
    if (typeof id !== 'string' || !id) throw new ActionError('no_page', 'There is no current page in this session.', 'Open one with await page.goto(url), or borrow a user tab with await user.claim({active:true}).');
    return new Tab(id, ctx);
  };
  const info = async (t: Tab) => ({ id: t.id, url: await t.url().catch(() => null) ?? 'about:blank' });
  const withUrl = async (t: Tab, value: unknown) => ({ value: outward(t.id, value), __url: await t.url().catch(() => undefined) });
  /** After a navigation or DOM change the page's frames may have changed too: page.frames() is synchronous in the guest. */
  const frameList = async (t: Tab) => (await t.frames().catch(() => [])).map(f => ({ route: f.route ?? [f.index], url: f.url, name: f.name }));
  const navigated = async (t: Tab, value: unknown) => ({ ...await withUrl(t, value), __frames: await frameList(t) });
  /** The HTTP response of the current document, as far as the page can tell (Navigation Timing). */
  const documentResponse = async (t: Tab) => {
    const doc = await t.evaluate('(() => { const n = performance.getEntriesByType("navigation")[0]; return { url: location.href, status: n ? (n.responseStatus || 0) : 0 }; })()').catch(() => null) as { url: string; status: number } | null;
    return doc ? { url: doc.url, status: doc.status || 200 } : null;
  };
  const setCurrent = (id: string | null) => { state.current = id ?? undefined; };
  const fallbackCurrent = async () => {
    const open = (await browser.tabs.list().catch(() => [])).filter(t => t.id && t.state === 'active');
    setCurrent(open.at(-1)?.id ?? null);
  };
  const waitUntil = (w: unknown): 'load' | 'none' => w === 'commit' ? 'none' : 'load';
  const poll = async <T>(timeout: number, probe: () => Promise<T | undefined>, timedOut: () => Error): Promise<T> => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await probe();
      if (value !== undefined) return value;
      if (Date.now() >= deadline) throw timedOut();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const local = (api: string) => {
    if (state.caller === 'remote') throw new ActionError('not_available_remotely', `${api} writes files on this computer and is not available to a remote session.`);
  };

  /** One locator read in the page module, waiting for the element to exist (Playwright auto-wait) up to timeout. */
  const query = async (t: Tab, tg: Target, op: string, extra: Payload, timeout: number, locator?: string, explicit = true): Promise<unknown> => {
    const { selector, frame } = target(t.id, tg);
    const started = Date.now();
    let gaveUp = false;
    return poll(timeout, async () => {
      // Nothing matches and the page has stopped changing: the element is not coming. Waiting out the default
      // timeout only makes every wrong locator cost seconds (an explicit timeout is always waited out).
      if (!explicit && Date.now() - started >= 1500) {
        const activity = await t.use(page => page.pageCall('activity', undefined, 1000, frame), { read: true }).catch(() => null) as { idleMs?: number; ready?: string } | null;
        if (activity && activity.ready !== 'loading' && (activity.idleMs ?? 0) >= 2000) { gaveUp = true; throw new ActionError('not_found', `No element matches ${locator ?? selector}, and the page had not changed for 2 s.`, 'Take a snapshot (page.ariaSnapshot()) to see what the page shows, then build the locator from it. If the element appears later, pass a { timeout } to wait for it.'); }
      }
      const r = await t.use(page => page.pageCall('locatorQuery', { selector, op, ...extra }, 5000, frame), { read: !['blur', 'scrollIntoView', 'dispatchEvent', 'selectText'].includes(op) }) as { value?: unknown; missing?: true; error?: { code: string; message: string; hint?: string; candidates?: unknown } };
      if (r.error) throw new ActionError(r.error.code, r.error.message, r.error.hint, r.error.candidates ? { candidates: r.error.candidates } : undefined);
      return r.missing ? undefined : { v: r.value };
    }, () => new ActionError(gaveUp ? 'not_found' : 'timeout', `Timeout ${timeout}ms exceeded.\n  - waiting for ${locator ?? selector}`, 'Nothing matches this locator. Take a snapshot (page.ariaSnapshot()) to see what the page shows, then build the locator from it.')).then(r => r.v);
  };
  /** locator.evaluate: hand the matched elements to the page's main world, then run the agent's function there. */
  const evaluateOn = async (t: Tab, tg: Target, source: Payload, arg: unknown, all: boolean, timeout: number, locator?: string): Promise<unknown> => {
    const { selector, frame } = target(t.id, tg);
    if (!all) await query(t, tg, 'ref', {}, timeout, locator);
    const key = `__bmPick${Math.random().toString(36).slice(2)}`;
    const run = (js: string) => t.use(page => frame?.length ? page.evaluateInFrame(js, frame, 30_000) : page.evaluate(js, { timeoutMs: 30_000 }));
    await run(`(() => { const list = []; window[${JSON.stringify(key)}] = list; document.addEventListener(${JSON.stringify(key)}, e => list.push(e.composedPath()[0]), true); return true; })()`);
    try {
      const r = await t.use(page => page.pageCall('locatorQuery', { selector, op: 'pick', pick: key }, 5000, frame)) as { value?: number; error?: { code: string; message: string; hint?: string } };
      if (r.error) throw new ActionError(r.error.code, r.error.message, r.error.hint);
      const fn = source.function ?? `() => (${source.expression})`;
      return await run(`(async () => { const list = window[${JSON.stringify(key)}] || []; const fn = (${fn}); return ${all ? 'await fn(list, ' : 'await fn(list[0], '}${pageArgument(arg)}); })()`);
    } finally {
      await run(`(() => { delete window[${JSON.stringify(key)}]; return true; })()`).catch(() => {});
    }
  };

  /** Outcomes worth the agent's attention, reported with the js result (`changes.actions`), never in the return value. */
  const noteOutcome = (t: Tab, action: string, locator: string | undefined, r: ActionOutcome, since: number) => {
    const notable = r.effect === 'none' || r.verified === false || r.openedTabs?.length || r.download || r.settled === false;
    if (!notable) return;
    ctx.rt.recordChange(ctx.sessionId, { kind: 'action', tab: t.id, since, action: {
      call: `${locator ?? 'locator'}.${action}()`,
      ...(r.effect && { effect: r.effect }),
      ...(r.verified === false && { verified: false, ...(r.actual !== undefined && { actual: outward(t.id, r.actual) }) }),
      ...(r.settled === false && { settled: false, pendingRequests: r.pendingRequests }),
      ...(r.openedTabs?.length && { opened: r.openedTabs.map(o => ({ ...(o.tab && { page: o.tab }), url: o.url })) }),
      ...(r.download && { download: r.download.started.map(d => d.suggestedFilename) }),
    }, ...(r.download && { download: r.download }) });
  };

  const ACTIONS: Record<string, string> = { click: 'click', dblclick: 'dblclick', hover: 'hover', focus: 'focus', fill: 'fill', type: 'type', press: 'press', check: 'check', uncheck: 'uncheck', select: 'select', upload: 'upload', drag: 'drag' };
  const QUERY_ACTIONS = new Set(['blur', 'scrollIntoView', 'dispatchEvent', 'selectText', 'highlight']);

  const ops: Record<string, (p: Payload) => Promise<unknown>> = {
    // ── pages ──
    async pages() {
      const list = await browser.tabs.list();
      return list.filter(t => t.id && t.state === 'active').map(t => ({ id: t.id!, url: t.url ?? 'about:blank' }));
    },
    async newPage(p) {
      const t = await browser.tabs.new(p.url);
      setCurrent(t.id);
      return { page: { ...await info(t), frames: await frameList(t) }, response: p.url ? await documentResponse(t) : null };
    },
    async goto(p) {
      const t = tab(p.page);
      await t.goto(p.url, { waitUntil: waitUntil(p.waitUntil), timeoutMs: p.timeout });
      return navigated(t, await documentResponse(t));
    },
    async reload(p) { const t = tab(p.page); await t.reload(); return navigated(t, await documentResponse(t)); },
    async goBack(p) { const t = tab(p.page); await t.back(); return navigated(t, await documentResponse(t)); },
    async goForward(p) { const t = tab(p.page); await t.forward(); return navigated(t, await documentResponse(t)); },
    async url(p) { return (await tab(p.page).url()) ?? 'about:blank'; },
    async title(p) { return withUrl(tab(p.page), await tab(p.page).title() ?? ''); },
    async content(p) { const t = tab(p.page); return withUrl(t, await t.evaluate('(document.doctype ? new XMLSerializer().serializeToString(document.doctype) : "") + document.documentElement.outerHTML')); },
    async close(p) {
      const t = tab(p.page);
      await t.close();
      if (state.current === t.id) await fallbackCurrent();
      return null;
    },
    async bringToFront(p) { const t = tab(p.page); setCurrent(t.id); return withUrl(t, null); },
    async opener() { return null; },
    async frames(p) {
      const t = tab(p.page);
      const list = await t.frames();
      return withUrl(t, await frameList(t));
    },

    // ── page code ──
    async evaluate(p) {
      const t = tab(p.page);
      const expression = p.function ? `(${p.function})(${pageArgument(p.arg)})` : String(p.expression);
      return withUrl(t, await t.evaluate(expression, { ...(p.frame?.length && { frame: p.frame }), timeoutMs: 30_000 }));
    },
    async waitForFunction(p) {
      const t = tab(p.page);
      const expression = p.function ? `(${p.function})(${pageArgument(p.arg)})` : String(p.expression);
      const interval = typeof p.polling === 'number' ? Math.max(16, p.polling) : 100;
      const deadline = Date.now() + (p.timeout ?? 5000);
      for (;;) {
        const value = await t.evaluate(expression, { timeoutMs: 10_000 });
        if (value) return withUrl(t, value);
        if (Date.now() >= deadline) throw new ActionError('timeout', `Timeout ${p.timeout ?? 5000}ms exceeded while waiting for the function to return a truthy value.`);
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    },
    async waitForLoadState(p) {
      const t = tab(p.page);
      if (p.state === 'commit') return withUrl(t, null);
      const want = p.state === 'domcontentloaded' ? ['interactive', 'complete'] : ['complete'];
      await poll(p.timeout ?? 15000, async () => want.includes(String(await t.evaluate('document.readyState').catch(() => ''))) ? true : undefined,
        () => new ActionError('timeout', `Timeout ${p.timeout}ms exceeded waiting for load state "${p.state}".`));
      if (p.state === 'networkidle') {
        let last = -1, quietSince = Date.now();
        await poll(p.timeout ?? 15000, async () => {
          const cursor = (await t.network.read({ limit: 1, afterSequence: Number.MAX_SAFE_INTEGER - 1 }).catch(() => ({ cursor: 0 }))).cursor;
          const seq = state.netLog.get(t.id)?.seq ?? cursor;
          if (seq !== last) { last = seq; quietSince = Date.now(); }
          return Date.now() - quietSince >= 500 ? true : undefined;
        }, () => new ActionError('timeout', `Timeout ${p.timeout}ms exceeded waiting for load state "networkidle".`));
      }
      return withUrl(t, null);
    },
    async waitForURL(p) {
      const t = tab(p.page);
      const m = p.matcher as { glob?: string; regex?: string; flags?: string };
      const regex = m.regex !== undefined ? new RegExp(m.regex, m.flags) : globRegex(m.glob ?? '');
      let now = '';
      await poll(p.timeout ?? 15000, async () => { now = (await t.url().catch(() => '')) ?? ''; return now === m.glob || regex.test(now) ? true : undefined; },
        () => new ActionError('timeout', `Timeout ${p.timeout}ms exceeded waiting for URL ${m.glob ?? `/${m.regex}/${m.flags ?? ''}`}.`, `The page is at ${now}.`));
      if (p.waitUntil !== 'commit') await ops.waitForLoadState({ page: p.page, state: p.waitUntil === 'domcontentloaded' ? 'domcontentloaded' : 'load', timeout: p.timeout }).catch(() => {});
      return withUrl(t, null);
    },

    // ── locators ──
    async act(p) {
      const t = tab(p.page);
      const o = p.options ?? {};
      if (QUERY_ACTIONS.has(p.action)) return withUrl(t, await query(t, p.target, p.action, { event: p.event, eventInit: p.eventInit }, o.timeout ?? 5000, p.locator).then(() => undefined));
      const action = ACTIONS[p.action];
      if (!action) throw new ActionError('invalid_args', `Unknown action ${p.action}.`);
      if (o.trial) throw new ActionError('not_supported', 'trial actions are not supported.', 'Check actionability with locator.isVisible() / isEnabled().');
      const tg = target(t.id, p.target);
      const to = p.to ? target(t.id, p.to) : undefined;
      const since = state.changes.seq;
      const r = await t.act({
        action: action as never, target: tg, timeoutMs: o.timeout ?? 5000, explicitTimeout: Boolean(p.explicit),
        ...(p.value !== undefined && { value: p.value }),
        ...(p.values && { values: p.values, ...(p.values.length === 1 && typeof p.values[0] === 'string' && { value: p.values[0] }) }),
        ...(p.files && { files: p.files }),
        ...(to && { to }),
        ...(o.button && o.button !== 'left' && { button: o.button }),
        ...(o.clickCount && o.clickCount > 1 && { clickCount: o.clickCount }),
        ...(o.modifiers?.length && { modifiers: o.modifiers }),
        ...(o.position && { position: o.position }),
        ...(o.force && { force: true }),
      });
      noteOutcome(t, p.action, p.locator, r, since);
      const value = p.action === 'select' ? r.selected ?? [] : undefined;
      return r.navigated || r.effect === 'navigated' || r.effect === 'changed' || r.effect === 'unknown' ? navigated(t, value) : withUrl(t, value);
    },
    async query(p) {
      const t = tab(p.page);
      const timeout = p.timeout ?? 5000;
      if (p.op === 'evaluate' || p.op === 'evaluateAll') return withUrl(t, await evaluateOn(t, p.target, p, p.arg, p.op === 'evaluateAll', timeout, p.locator));
      if (p.op === 'waitFor') {
        const want = p.state ?? 'visible';
        await poll(timeout, async () => {
          const n = await query(t, p.target, 'count', {}, 0);
          if (want === 'attached') return (n as number) > 0 ? true : undefined;
          if (want === 'detached') return n === 0 ? true : undefined;
          const visible = (n as number) > 0 && await query(t, { ...p.target, selector: `${p.target.selector} >> visible=true` }, 'count', {}, 0) as number > 0;
          return (want === 'visible') === visible ? true : undefined;
        }, () => new ActionError('timeout', `Timeout ${timeout}ms exceeded waiting for the locator to be ${want}.`, 'Take a snapshot to see the current page.'));
        return withUrl(t, null);
      }
      if (p.op === 'ariaSnapshot') return withUrl(t, await snapshot(t, { target: target(t.id, p.target), depth: p.depth }));
      if (p.op === 'screenshot') {
        if (p.path) local('screenshot path');
        const box = await query(t, p.target, 'boundingBox', {}, timeout, p.locator) as { x: number; y: number; width: number; height: number } | null;
        if (!box) throw new ActionError('not_visible', 'Element is not visible; it has no box to capture.');
        const shot = await t.use(page => page.cdp('Page.captureScreenshot', { format: p.type === 'jpeg' ? 'jpeg' : 'png', ...(p.quality && { quality: p.quality }), clip: { ...box, scale: 1 } })) as { data: string };
        if (p.path) await savePath(p.path, shot.data);
        return withUrl(t, image(shot.data, p.type));
      }
      if (p.soft) {
        try { return withUrl(t, await query(t, p.target, p.op, { name: p.name }, 0, p.locator)); }
        catch (error) { if ((error as { code?: string }).code === 'timeout') return withUrl(t, p.op === 'count' ? 0 : null); throw error; }
      }
      const zero = ['count', 'allInnerTexts', 'allTextContents', 'isVisible', 'isHidden'].includes(p.op);
      return withUrl(t, await query(t, p.target, p.op, { name: p.name }, zero ? 0 : timeout, p.locator, p.explicit !== false));
    },

    // ── observation ──
    async snapshot(p) { const t = tab(p.page); return navigated(t, await snapshot(t, { depth: p.depth })); },
    async screenshot(p) {
      const t = tab(p.page);
      if (p.path) local('screenshot path');
      const shot = await t.screenshot({ fullPage: p.fullPage, format: p.type === 'jpeg' ? 'jpeg' : 'png', quality: p.quality });
      if (p.path) await savePath(p.path, shot.base64);
      return withUrl(t, shot);
    },
    async consoleMessages(p) {
      const t = tab(p.page);
      const batch = await t.console.read({ limit: 200 });
      return withUrl(t, batch.entries.filter(e => e.event !== 'exception').map(e => ({ type: e.level === 'warn' ? 'warning' : e.level ?? 'log', text: e.message ?? '', location: { url: e.url ?? '', lineNumber: e.line ?? 0, columnNumber: 0 } })));
    },
    async pageErrors(p) {
      const t = tab(p.page);
      const batch = await t.console.read({ limit: 200 });
      return withUrl(t, batch.entries.filter(e => e.event === 'exception' || (e.level === 'error' && /^Uncaught/.test(e.message ?? ''))).map(e => ({ name: 'Error', message: e.message ?? '' })));
    },
    async networkCursor(p) { const t = tab(p.page); await t.network.read({ limit: 1 }); return state.netLog.get(t.id)?.seq ?? 0; },
    async requests(p) {
      const t = tab(p.page);
      const batch = await t.network.read({ afterSequence: p.after ?? 0, limit: 500 });
      return withUrl(t, (batch.entries as Array<Record<string, any>>).map(e => ({
        seq: e.seq, url: e.url ?? e.name, method: e.method ?? 'GET', resourceType: e.resourceType ?? e.type,
        ...(e.responseStatus ?? e.status) !== undefined && { status: e.responseStatus ?? e.status },
        requestHeaders: e.requestHeaders ?? {}, headers: e.responseHeaders ?? {},
        ...(e.requestBodyPreview !== undefined && { postData: e.requestBodyPreview }),
        ...(e.errorText && { failure: e.errorText }),
      })));
    },
    async responseBody(p) {
      const t = tab(p.page);
      const detail = await t.network.detail({ seq: p.seq, part: 'response', maxChars: 100_000 }) as { body: { text: string; fullSize: number; captureTruncated: boolean } };
      if (detail.body.captureTruncated) throw new ActionError('body_truncated', `Only part of this response body was captured (${detail.body.fullSize} bytes).`, 'Fetch it again with page.request.get(url).');
      return withUrl(t, p.base64 ? Buffer.from(detail.body.text).toString('base64') : detail.body.text);
    },

    // ── input ──
    async keyboard(p) {
      const t = tab(p.page);
      await t.use(async page => {
        if (p.action === 'insertText') { await page.cdp('Input.insertText', { text: String(p.text ?? '') }); return; }
        if (p.action === 'type') {
          for (const ch of String(p.text ?? '')) {
            if (ch === '\n') await keyEvent(page, 'Enter'); else await page.cdp('Input.insertText', { text: ch });
            if (p.delay) await new Promise(resolve => setTimeout(resolve, p.delay));
          }
          return;
        }
        await keyEvent(page, String(p.key ?? ''), p.action === 'down' ? 'down' : p.action === 'up' ? 'up' : 'press');
      });
      return withUrl(t, null);
    },
    async mouse(p) {
      const t = tab(p.page);
      const at = state.mouse.get(t.id) ?? { x: 0, y: 0 };
      const button = p.button ?? 'left';
      if (p.action === 'click' && !p.delay) {
        // Route coordinate clicks through the engine so clicks landing on an iframe/OOPIF (including in background
        // tabs or inside closed shadow roots) target that frame's owning session with local coordinates.
        try {
          await t.act({ action: 'click', target: { x: p.x, y: p.y }, ...(button !== 'left' && { button }), ...(p.clickCount && p.clickCount > 1 && { clickCount: p.clickCount }), settleMs: 0 });
          state.mouse.set(t.id, { x: p.x, y: p.y });
          return navigated(t, null);
        } catch (error) {
          if ((error as { code?: string })?.code !== 'not_found') throw error;
        }
      }
      await t.use(async page => {
        const buttons = { left: 1, right: 2, middle: 4 }[button as 'left'] ?? 1;
        if (p.action === 'move') {
          const steps = Math.max(1, p.steps ?? 1);
          for (let i = 1; i <= steps; i++) await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x + (p.x - at.x) * i / steps, y: at.y + (p.y - at.y) * i / steps });
          state.mouse.set(t.id, { x: p.x, y: p.y });
        } else if (p.action === 'down' || p.action === 'up') {
          await page.cdp('Input.dispatchMouseEvent', { type: p.action === 'down' ? 'mousePressed' : 'mouseReleased', x: at.x, y: at.y, button, buttons: p.action === 'down' ? buttons : 0, clickCount: p.clickCount ?? 1 });
        } else if (p.action === 'click') {
          await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
          for (let i = 1; i <= (p.clickCount ?? 1); i++) {
            await page.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, buttons, clickCount: i });
            if (p.delay) await new Promise(resolve => setTimeout(resolve, p.delay));
            await page.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, buttons: 0, clickCount: i });
          }
          state.mouse.set(t.id, { x: p.x, y: p.y });
        } else if (p.action === 'wheel') {
          // A background tab may never deliver synthetic wheel input; then scroll the element under the pointer directly.
          const point = at.x || at.y ? at : await page.evaluate<{ x: number; y: number }>('({ x: innerWidth / 2, y: innerHeight / 2 })');
          const before = await page.evaluate<string>('JSON.stringify([scrollX, scrollY])');
          let delivered = true;
          try { await page.cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: p.deltaX ?? 0, deltaY: p.deltaY ?? 0 }); }
          catch { delivered = false; }
          await new Promise(resolve => setTimeout(resolve, 120));
          const after = await page.evaluate<string>('JSON.stringify([scrollX, scrollY])');
          if (!delivered || before === after) {
            await page.evaluate(`(() => { let el = document.elementFromPoint(${point.x}, ${point.y}); while (el && el !== document.documentElement && !(el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) && !(el.scrollWidth > el.clientWidth && /(auto|scroll)/.test(getComputedStyle(el).overflowX))) el = el.parentElement; (el && el !== document.documentElement && el !== document.body ? el : window).scrollBy(${p.deltaX ?? 0}, ${p.deltaY ?? 0}); return true; })()`);
          }
        }
      });
      return withUrl(t, null);
    },

    // ── network from the page ──
    async fetch(p) {
      const t = tab(p.page);
      const script = `(async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ${Number(p.timeout) || 30000});
        try {
          const r = await fetch(${JSON.stringify(p.url)}, { method: ${JSON.stringify(p.method ?? 'GET')}, headers: ${JSON.stringify(p.headers ?? {})}, credentials: 'include', signal: controller.signal${p.body !== undefined ? `, body: ${JSON.stringify(p.body)}` : ''} });
          const headers = {}; r.headers.forEach((v, k) => { headers[k] = v; });
          return { url: r.url, status: r.status, statusText: r.statusText, headers, body: await r.text() };
        } finally { clearTimeout(timer); }
      })()`;
      try { return withUrl(t, await t.evaluate(script, { timeoutMs: (Number(p.timeout) || 30000) + 2000 })); }
      catch (error) {
        const e = error as { message?: string };
        throw new ActionError('request_failed', `${p.method ?? 'GET'} ${p.url} failed: ${e.message ?? String(error)}`, 'page.request runs inside the page, so it follows the page\'s same-origin rules: request URLs of this site (or ones that allow CORS).');
      }
    },
    async cookies(p) {
      const urls: string[] = p.urls ?? (p.page ? [(await tab(p.page).url()) ?? ''] : []);
      const t = p.page ? tab(p.page) : undefined;
      const out: unknown[] = [];
      for (const url of urls.filter(Boolean)) {
        const list = t ? await t.use(page => page.getCookies({ url })) : await browser.chrome.call('cookies.getAll', [{ url }]);
        for (const c of list as Array<Record<string, any>>) out.push({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expirationDate ?? -1, httpOnly: Boolean(c.httpOnly), secure: Boolean(c.secure), sameSite: c.sameSite === 'strict' ? 'Strict' : c.sameSite === 'lax' ? 'Lax' : 'None' });
      }
      return out;
    },
    async addCookies(p) {
      for (const c of p.cookies ?? []) {
        const url = c.url ?? `http${c.secure ? 's' : ''}://${String(c.domain ?? '').replace(/^\./, '')}${c.path ?? '/'}`;
        await browser.chrome.call('cookies.set', [{ url, name: c.name, value: c.value, ...(c.domain && { domain: c.domain }), path: c.path ?? '/', ...(c.secure !== undefined && { secure: c.secure }), ...(c.httpOnly !== undefined && { httpOnly: c.httpOnly }), ...(c.expires && c.expires > 0 && { expirationDate: c.expires }), ...(c.sameSite && { sameSite: String(c.sameSite).toLowerCase() === 'none' ? 'no_restriction' : String(c.sameSite).toLowerCase() }) }]);
      }
      return null;
    },
    async clearCookies(p) {
      const all = await browser.chrome.call('cookies.getAll', [{ ...(p.domain && { domain: p.domain }), ...(p.name && { name: p.name }), ...(p.path && { path: p.path }) }]) as Array<Record<string, any>>;
      for (const c of all) await browser.chrome.call('cookies.remove', [{ url: `http${c.secure ? 's' : ''}://${String(c.domain).replace(/^\./, '')}${c.path}`, name: c.name }]);
      return null;
    },
    async cdp(p) { const t = tab(p.page); return withUrl(t, await t.cdp.send(p.method, p.params ?? {})); },

    // ── dialogs, downloads, file choosers, events ──
    async dialog(p) {
      const t = tab(p.page);
      const r = p.action === 'accept' ? await t.dialog.accept(p.promptText) : await t.dialog.dismiss();
      return withUrl(t, r);
    },
    async download(p) {
      const t = tab(p.page);
      const r = await t.download(p.download) as Record<string, any>;
      const path = r.path ?? r.filename ?? r.items?.[0]?.filename;
      if (p.saveAs) {
        local('download.saveAs');
        if (!path) throw new ActionError('download_failed', `The download did not finish (${r.state ?? 'unknown'}).`);
        await copyFile(path, p.saveAs);
      }
      return { state: r.state ?? (path ? 'complete' : 'unknown'), ...(path && { path }), ...(r.error && { error: r.error }) };
    },
    async fileChooser(p) {
      const pending = (browser as unknown as { pending?: { resolve(id: string, answer: Record<string, unknown>): Promise<unknown> } }).pending;
      if (!pending) throw new ActionError('not_supported', 'File choosers are not intercepted by this browser.', 'Use locator.setInputFiles(paths) on the file input (snapshots list hidden file inputs).');
      await pending.resolve(p.id, { choice: 'select', files: p.files });
      return null;
    },
    async eventCursor() { return { seq: state.changes.seq }; },
    async events(p) {
      const cursor = p.cursor?.seq ?? 0;
      const entries = state.changes.entries.filter(c => c.seq > cursor);
      const out: unknown[] = [];
      if (p.kind === 'page') for (const c of entries) if (c.kind === 'opened') out.push({ page: { id: c.tab, url: c.url ?? 'about:blank' } });
      if (p.kind === 'close') for (const c of entries) if (c.kind === 'closed' && c.tab === p.page) out.push({});
      if (p.kind === 'download') for (const c of entries) if (c.kind === 'action' && c.tab === p.page && c.download) for (const d of c.download.started) out.push({ download: { tab: c.download.tab, afterSequence: c.download.afterSequence, started: [d], url: d.url, suggestedFilename: d.suggestedFilename } });
      if (p.kind === 'dialog') {
        for (const c of entries) if (c.kind === 'dialog' && c.tab === p.page) out.push({ dialog: { type: c.dialogType, message: c.message ?? '' } });
        if (!out.length) { const open = await tab(p.page).dialog.get().catch(() => null); if (open) out.push({ dialog: open }); }
      }
      if (p.kind === 'filechooser') {
        const pending = (browser as unknown as { pending?: { list(): Promise<Array<Record<string, any>>> } }).pending;
        if (pending) for (const item of await pending.list()) if (item.kind === 'file_chooser' && (item.page === p.page || item.tab === p.page)) out.push({ chooser: { id: item.id, multiple: Boolean(item.multiple ?? item.details?.multiple) } });
      }
      return { events: out };
    },

    // ── the user's tabs and this session ──
    async userTabs(p) {
      // Options are checked strictly (unknown keys, wrong types) before the browser is asked.
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw new ActionError('invalid_args', 'user.tabs: options must be an object such as { query: "mail" }.', 'Pass { query?, kind?, limit?, offset? }.', { dispatched: false });
      const r = await browser.user.openTabs({ limit: 50, ...p });
      return r.items;
    },
    async claim(p) {
      const t = await browser.user.claimTab({ ...(p.tabId !== undefined && { tabId: p.tabId }), ...(p.active && { active: true }), ...(p.url !== undefined && { url: p.url }), ...(p.title !== undefined && { title: p.title }) });
      setCurrent(t.id);
      return { ...await info(t), frames: await frameList(t) };
    },
    async closeUserTabs(p) { return browser.user.closeTabs(p.tabs); },
    async finish(p) {
      const r = await browser.tabs.finalize({ keep: (p.keep ?? []).map((k: { page: string; as: 'deliverable' | 'handoff' }) => ({ tab: k.page, status: k.as })) });
      if (!r.retained.length) setCurrent(null);
      return { closed: r.closed.length, returnedToUser: r.released.length, kept: r.retained.length, ...(r.failed.length && { failed: r.failed }) };
    },
    async keep(p) { const t = tab(p.page); if (p.as === 'handoff') await t.markHandoff(); else await t.markDeliverable(); return null; },
    async release(p) { const t = tab(p.page); await t.release(); if (state.current === t.id) await fallbackCurrent(); return null; },
    async reportIssue(p) { return tab(p.page).reportIssue(p.code, { ...(p.note !== undefined && { note: p.note }) }); },
    async nameSession(p) { await browser.nameSession(String(p.name)); return null; },
    async webmcpList(p) { const t = tab(p.page); return t.webmcp.list(p.options ?? {}); },
    async webmcpCall(p) { const t = tab(p.page); return t.webmcp.call(p.name, p.input ?? {}, p.options ?? {}); },
  };

  async function snapshot(t: Tab, opts: { target?: { selector: string; frame?: FrameStep[] }; depth?: number }): Promise<string> {
    await t.observe({ viewport: false, ...(opts.target && { target: opts.target }) });
    const capture = state.observations.get(t.id) as ObserveResult | undefined;
    let text = composeSnapshot(capture);
    if (opts.depth !== undefined) text = text.split('\n').filter(line => (line.length - line.trimStart().length) / 2 <= opts.depth!).join('\n');
    return text;
  }
  async function savePath(path: string, base64: string) {
    local('screenshot path');
    if (!isAbsolute(path)) throw new ActionError('invalid_args', 'path must be absolute.');
    await writeFile(path, Buffer.from(base64, 'base64'));
  }

  return async (op: string, payload: Payload = {}) => {
    const fn = ops[op];
    if (!fn) throw new ActionError('unknown_method', `Unknown browser operation ${op}.`);
    const tabId = typeof payload.page === 'string' ? payload.page : undefined;
    try { return await fn(payload); }
    catch (error) {
      if (!tabId || !error || typeof error !== 'object') throw error;
      const e = error as { message?: string; hint?: string; data?: unknown };
      try {
        if (e.message) e.message = outward(tabId, e.message);
        if (e.hint) e.hint = outward(tabId, e.hint);
        if (e.data) e.data = outward(tabId, e.data);
      } catch { /* frozen */ }
      throw error;
    }
  };
}

/** One text: the page's tree with each child frame's tree under its iframe line, as Playwright's AI snapshot does. */
export function composeSnapshot(capture: ObserveResult | undefined): string {
  if (!capture) return '';
  const lines = (capture.state ?? '').split('\n');
  for (const frame of capture.frames ?? []) {
    const ref = frame.owner?.ref;
    const at = ref ? lines.findIndex(line => line.includes(`[ref=${ref}]`)) : -1;
    const body = frame.unavailable ? [`- note: frame not captured (${frame.unavailable})`] : (frame.state ?? '').split('\n').filter(Boolean);
    if (at < 0) { lines.push(`- iframe${frame.owner?.name ? ` "${frame.owner.name}"` : ''} [ref=${ref}]:`, ...body.map(l => `  ${l}`)); continue; }
    const indent = lines[at].length - lines[at].trimStart().length;
    if (!lines[at].endsWith(':')) lines[at] += ':';
    lines.splice(at + 1, 0, ...body.map(l => `${' '.repeat(indent + 2)}${l}`));
  }
  return lines.join('\n');
}

function image(base64: string, type?: string) { return { __image: true as const, mimeType: type === 'jpeg' ? 'image/jpeg' : 'image/png', base64 }; }

function globRegex(glob: string): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { if (glob[i + 1] === '*') { out += '.*'; i++; } else out += '[^/]*'; }
    else if (c === '?') out += '.';
    else out += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`${out}$`);
}

async function keyEvent(page: RuntimePage, spec: string, phase: 'press' | 'down' | 'up' = 'press'): Promise<void> {
  if (!spec) throw new ActionError('invalid_args', 'key must be a non-empty string such as "Enter" or "Control+A".');
  const { def, modifiers } = parseKey(spec);
  const down = { type: def.text ? 'keyDown' : 'rawKeyDown', key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers, ...(def.text && { text: def.text, unmodifiedText: def.text }) };
  const up = { type: 'keyUp', key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers };
  if (phase !== 'up') await page.cdp('Input.dispatchKeyEvent', down);
  if (phase !== 'down') await page.cdp('Input.dispatchKeyEvent', up);
}
