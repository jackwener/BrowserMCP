/**
 * The agent-facing browser API: a strict subset of Playwright's Page / Frame / Locator / BrowserContext and
 * @playwright/test's `expect`, built where agent code runs (the guest). Names, parameters, defaults and return values
 * follow Playwright; what this runtime does not implement fails loudly with `not_supported`, never silently.
 *
 * Locators are built here, synchronously, with Playwright's own selector builders (js-locators.mjs, vendored), so
 * regular expressions and chaining never cross the bridge. Every browser operation is one `host(op, payload)` call
 * with plain JSON; the host (src/api/pw-host.ts) runs it against the session's tab.
 *
 * Platform-free: no Node imports. Runs in the worker thread and in the remote sandbox alike.
 */
import {
  getByRoleSelector, getByTextSelector, getByLabelSelector, getByPlaceholderSelector, getByAltTextSelector,
  getByTitleSelector, getByTestIdSelector, asLocator, escapeForTextSelector,
} from './js-locators.mjs';
import { PLAYWRIGHT_MEMBERS } from './js-playwright-members.mjs';

const DEFAULT_TIMEOUT = 5000;
const DEFAULT_NAVIGATION_TIMEOUT = 15000;
const DEFAULT_EXPECT_TIMEOUT = 5000;
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/** A coded error the model can branch on; `message` uses Playwright's wording where Playwright has one. */
function apiError(code, message, hint, data) {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  if (data) error.data = data;
  return error;
}

/** Prefix a host error with the Playwright API that raised it, as Playwright does (`locator.click: …`). */
/**
 * Hints in this API's words for errors every backend raises (each backend's own hint may name its internals).
 * The dialog one matters most: "retry" after a click that opened a confirm submits twice.
 */
const HINTS = {
  dialog_open: 'Answer it: await pending.resolve(id, { choice: "accept" | "dismiss" }) (its id is under "Waiting for a decision"), or register page.on("dialog", d => d.accept()) before the action. If your action opened it, the action already went through: do not repeat it.',
  stale_ref: 'Take a new browser_snapshot and use its refs, or a locator such as page.getByRole(role, { name }), which finds the element again.',
};

function rethrow(api, error, locator, selector) {
  if (error && typeof error === 'object') {
    if (HINTS[error.code]) try { error.hint = HINTS[error.code]; } catch { /* frozen */ }
    let message = String(error.message ?? error);
    // The engine names the compiled selector; the agent wrote a locator — show that.
    if (locator && selector && message.includes(selector)) message = message.split(selector).join(locator);
    if (!message.startsWith(`${api}:`)) message = `${api}: ${message}${locator && !message.includes(locator) ? `\n  - waiting for ${locator}` : ''}`;
    try { error.message = message; } catch { /* frozen */ }
  }
  throw error;
}

function closest(name, candidates) {
  const lower = name.toLowerCase();
  let best, score = Infinity;
  for (const c of candidates) {
    const d = distance(lower, c.toLowerCase());
    if (d < score) { score = d; best = c; }
  }
  return score <= Math.max(2, Math.floor(name.length / 3)) ? best : undefined;
}
function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = temp;
    }
  }
  return row[b.length];
}

/**
 * Wrap an API object so a missing member says why: a Playwright member this runtime does not implement is
 * `not_supported` (with the supported alternative when there is one); any other name suggests the closest real one.
 */
/**
 * A promise from an API method, which names the missing `await` when code uses it as the value:
 * `page.requests().map(...)` → "page.requests() returns a Promise: write (await page.requests()).map(...)".
 */
const PROMISE_MEMBERS = new Set(['then', 'catch', 'finally', 'constructor']);
function awaitable(promise, call) {
  return new Proxy(promise, {
    get(target, key) {
      if (typeof key !== 'string' || PROMISE_MEMBERS.has(key)) {
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      throw apiError('missing_await', `${call}() returns a Promise, so .${key} is not available on it.`, `Await it first: (await ${call}(...)).${key}`);
    },
  });
}

function guard(object, cls, label, alternatives = {}) {
  return new Proxy(object, {
    get(target, key, receiver) {
      if (typeof key === 'string' && key in target && !key.startsWith('_') && key !== 'constructor') {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== 'function') return value;
        return function (...args) {
          const result = Reflect.apply(value, this, args);
          return Object.prototype.toString.call(result) === '[object Promise]' ? awaitable(result, `${label}.${key}`) : result;
        };
      }
      if (typeof key !== 'string' || key in target || key === 'then' || key === 'toJSON' || key === 'constructor' || key.startsWith('_')) return Reflect.get(target, key, receiver);
      const playwright = PLAYWRIGHT_MEMBERS[cls] ?? [];
      const supported = Object.getOwnPropertyNames(Object.getPrototypeOf(target)).filter(n => n !== 'constructor' && !n.startsWith('_'))
        .concat(Object.keys(target).filter(n => !n.startsWith('_')));
      return () => {
        if (playwright.includes(key)) {
          const instead = alternatives[key];
          throw apiError('not_supported', `${label}.${key}() is not supported in BrowserMCP.`, instead ?? `Supported ${cls} members: ${supported.sort().join(', ')}.`);
        }
        const near = closest(key, [...new Set([...supported, ...playwright])]);
        throw apiError('unknown_method', `${label}.${key} is not a function: ${cls} has no member "${key}".`, near ? `Did you mean ${label}.${near}()?` : `Supported ${cls} members: ${supported.sort().join(', ')}.`);
      };
    },
  });
}

const PAGE_ALTERNATIVES = {
  $: 'Use page.locator(selector) — locators are the supported element API.',
  $$: 'Use page.locator(selector).all().',
  evaluateHandle: 'Use page.evaluate(fn, arg); it returns JSON-serializable values.',
  waitForNavigation: 'Use page.waitForURL(url) or page.waitForLoadState().',
  route: 'Request interception is not available on the user\'s live browser. Read traffic with page.requests().',
  setContent: 'Use page.goto(url).',
  setViewportSize: 'The viewport belongs to the user\'s window and is not resized.',
  pause: 'There is no inspector; return evidence from the cell instead.',
};

function checkTimeout(value, name = 'timeout') {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) throw apiError('invalid_args', `${name} must be a non-negative number of milliseconds.`);
}

/** A URL matcher (string glob, RegExp or predicate) reduced to what the host can test, or tested here. */
function urlMatcher(url) {
  if (url instanceof RegExp) return { regex: url.source, flags: url.flags };
  if (typeof url === 'string') return { glob: url };
  if (typeof url === 'function') return { predicate: true };
  throw apiError('invalid_args', 'url must be a string, a RegExp or a function.');
}
function globToRegex(glob) {
  if (glob.startsWith('/') && glob.endsWith('/')) return new RegExp(glob.slice(1, -1));
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { if (glob[i + 1] === '*') { out += '.*'; i++; } else out += '[^/]*'; }
    else if (c === '?') out += '.';
    else out += /[.+^${}()|[\]\\]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(out + '$');
}
function urlMatches(matcher, value) {
  if (matcher instanceof RegExp) return matcher.test(value);
  if (typeof matcher === 'function') { try { return Boolean(matcher(new URL(value))); } catch { return false; } }
  return matcher === value || globToRegex(matcher).test(value);
}

/** What a page function becomes on the wire: its source, never a closure. */
function pageFunction(fn, api) {
  if (typeof fn === 'function') return { function: fn.toString() };
  if (typeof fn === 'string') return { expression: fn };
  throw apiError('invalid_args', `${api}: pass a function or an expression string.`);
}

export function createPlaywright({ host, emitImage, toBytes }) {
  const call = async (op, payload) => host(op, payload);
  const pages = new Map();
  let current = null;
  let actionTimeout = DEFAULT_TIMEOUT;
  let navigationTimeout = DEFAULT_NAVIGATION_TIMEOUT;

  function pageFor(info) {
    if (!info) return null;
    let page = pages.get(info.id);
    if (!page) { page = guard(new Page(info.id), 'Page', 'page', PAGE_ALTERNATIVES); pages.set(info.id, page); }
    if (info.url !== undefined) page._url = info.url;
    if (info.frames) page._frames = info.frames;
    if (info.closed) page._closed = true;
    return page;
  }
  /** `page` before any tab exists: goto opens one; anything else says how to get a page. */
  const noPage = () => apiError('no_page', 'There is no current page in this session yet.', 'Call await page.goto(url) to open one, await context.newPage(), or borrow a tab the user has open: await user.claim({active:true}).');

  // ── Page ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  class Page {
    constructor(id) {
      this._id = id; this._url = 'about:blank'; this._closed = false;
      this._listeners = { dialog: [], filechooser: [] };
      this.keyboard = guard(new Keyboard(this), 'Keyboard', 'keyboard');
      this.mouse = guard(new Mouse(this), 'Mouse', 'mouse');
      this.request = guard(new APIRequestContext(this), 'APIRequestContext', 'page.request');
    }
    get _label() { return 'page'; }
    async _op(op, payload = {}, api = `page.${op}`, locator, selector = payload.target?.selector) {
      if (this._id === null) {
        if (op !== 'goto') throw noPage();
      }
      if (this._closed) throw apiError('page_closed', `${api}: Target page, context or browser has been closed`, 'Use context.pages() for the open pages, or context.newPage().');
      try {
        const result = await call(op, { page: this._id, ...payload });
        if (result && typeof result === 'object' && '__url' in result) { this._url = result.__url ?? this._url; if (result.__frames) this._frames = result.__frames; return result.value; }
        return result;
      } catch (error) {
        if (error?.code === 'dialog_open' && error.data?.dialog && this._listeners.dialog.length) {
          // Playwright semantics: a registered dialog listener answers it, and the action that opened it completes.
          await this._dispatchDialog(error.data.dialog);
          return undefined;
        }
        if (error?.code === 'stale_page' || error?.code === 'page_released') this._closed = true;
        return rethrow(api, error, locator, selector);
      }
    }
    async _dispatchDialog(info) {
      const dialog = guard(new Dialog(this, info), 'Dialog', 'dialog');
      for (const listener of [...this._listeners.dialog]) {
        if (listener.once) this._listeners.dialog = this._listeners.dialog.filter(l => l !== listener);
        await listener.fn(dialog);
      }
      if (!dialog._handled) await dialog.dismiss();
    }
    toString() { return `Page(${this._url})`; }
    [INSPECT]() { return this.toString(); }
    toJSON() { return { type: 'Page', url: this._url }; }

    // navigation
    url() { if (this._id === null) return 'about:blank'; return this._url; }
    async title() { return this._op('title'); }
    async content() { return this._op('content'); }
    async goto(url, options = {}) {
      if (typeof url !== 'string') throw apiError('invalid_args', 'page.goto: url must be a string.');
      checkTimeout(options.timeout);
      if (this._id === null) {
        // The placeholder `page` of an empty session becomes the tab goto opens, so the same variable keeps working.
        const opened = await call('newPage', { url, timeout: options.timeout ?? navigationTimeout, waitUntil: options.waitUntil });
        this._id = opened.page.id; this._url = opened.page.url ?? url; this._frames = opened.page.frames;
        pages.set(this._id, this);
        current = this;
        return opened.response ? response(this, opened.response) : null;
      }
      const result = await this._op('goto', { url, timeout: options.timeout ?? navigationTimeout, waitUntil: options.waitUntil, referer: options.referer });
      return result ? response(this, result) : null;
    }
    async reload(options = {}) { const r = await this._op('reload', { timeout: options.timeout ?? navigationTimeout, waitUntil: options.waitUntil }); return r ? response(this, r) : null; }
    async goBack(options = {}) { const r = await this._op('goBack', { timeout: options.timeout ?? navigationTimeout, waitUntil: options.waitUntil }); return r ? response(this, r) : null; }
    async goForward(options = {}) { const r = await this._op('goForward', { timeout: options.timeout ?? navigationTimeout, waitUntil: options.waitUntil }); return r ? response(this, r) : null; }
    async close() { if (this._id === null) return; await this._op('close'); this._closed = true; if (current === this) current = null; }
    isClosed() { return this._closed; }
    async bringToFront() { await this._op('bringToFront'); current = this; }
    context() { return context; }
    async opener() { const info = await this._op('opener'); return info ? pageFor(info) : null; }
    mainFrame() { return guard(new Frame(this, []), 'Frame', 'frame'); }
    /** Synchronous, as in Playwright: the frames known when this call started or the page last navigated. */
    frames() { return [this.mainFrame(), ...(this._frames ?? []).map(f => guard(new Frame(this, f.route, f), 'Frame', 'frame'))]; }
    frame(selector) {
      const want = typeof selector === 'string' ? { name: selector } : selector ?? {};
      return this.frames().find(f => (want.name === undefined || f.name() === want.name) && (want.url === undefined || urlMatches(want.url, f.url()))) ?? null;
    }
    setDefaultTimeout(timeout) { checkTimeout(timeout); actionTimeout = timeout; }
    setDefaultNavigationTimeout(timeout) { checkTimeout(timeout); navigationTimeout = timeout; }
    viewportSize() { return this._viewport ?? null; }

    // locators
    locator(selector, options) { return locatorFor(this, [], selectorOf(selector, 'page.locator'), options); }
    // Playwright's older element shortcuts, which models still write: the same as the locator forms.
    async $eval(selector, fn, arg) { return this.locator(selector).first().evaluate(fn, arg); }
    async $$eval(selector, fn, arg) { return this.locator(selector).evaluateAll(fn, arg); }
    getByRole(role, options = {}) { return this.locator(getByRoleSelector(role, options)); }
    getByText(text, options = {}) { return this.locator(getByTextSelector(text, options)); }
    getByLabel(text, options = {}) { return this.locator(getByLabelSelector(text, options)); }
    getByPlaceholder(text, options = {}) { return this.locator(getByPlaceholderSelector(text, options)); }
    getByAltText(text, options = {}) { return this.locator(getByAltTextSelector(text, options)); }
    getByTitle(text, options = {}) { return this.locator(getByTitleSelector(text, options)); }
    getByTestId(testId) { return this.locator(getByTestIdSelector('data-testid', testId)); }
    /** The element a snapshot line `[ref=e12]` names. */
    getByRef(ref) { return this.locator(refSelector(ref)); }
    frameLocator(selector) { return guard(new FrameLocator(this, [], selectorOf(selector, 'page.frameLocator')), 'FrameLocator', 'frameLocator'); }

    // page-level shortcuts with a selector (Playwright keeps them; they behave as locator(selector).<action>)
    async click(selector, options) { return this.locator(selector).click(options); }
    async dblclick(selector, options) { return this.locator(selector).dblclick(options); }
    async fill(selector, value, options) { return this.locator(selector).fill(value, options); }
    async type(selector, text, options) { return this.locator(selector).type(text, options); }
    async press(selector, key, options) { return this.locator(selector).press(key, options); }
    async hover(selector, options) { return this.locator(selector).hover(options); }
    async focus(selector, options) { return this.locator(selector).focus(options); }
    async check(selector, options) { return this.locator(selector).check(options); }
    async uncheck(selector, options) { return this.locator(selector).uncheck(options); }
    async setChecked(selector, checked, options) { return this.locator(selector).setChecked(checked, options); }
    async selectOption(selector, values, options) { return this.locator(selector).selectOption(values, options); }
    async setInputFiles(selector, files, options) { return this.locator(selector).setInputFiles(files, options); }
    async tap(selector, options) { return this.locator(selector).tap(options); }
    async dispatchEvent(selector, type, eventInit, options) { return this.locator(selector).dispatchEvent(type, eventInit, options); }
    async dragAndDrop(source, target, options = {}) { return this.locator(source).dragTo(this.locator(target), options); }
    async textContent(selector, options) { return this.locator(selector).textContent(options); }
    async innerText(selector, options) { return this.locator(selector).innerText(options); }
    async innerHTML(selector, options) { return this.locator(selector).innerHTML(options); }
    async inputValue(selector, options) { return this.locator(selector).inputValue(options); }
    async getAttribute(selector, name, options) { return this.locator(selector).getAttribute(name, options); }
    async isVisible(selector, options) { return this.locator(selector).isVisible(options); }
    async isHidden(selector, options) { return this.locator(selector).isHidden(options); }
    async isEnabled(selector, options) { return this.locator(selector).isEnabled(options); }
    async isDisabled(selector, options) { return this.locator(selector).isDisabled(options); }
    async isEditable(selector, options) { return this.locator(selector).isEditable(options); }
    async isChecked(selector, options) { return this.locator(selector).isChecked(options); }

    // evaluation and waiting
    async evaluate(pageFunctionOrExpression, arg) { return this._op('evaluate', { ...pageFunction(pageFunctionOrExpression, 'page.evaluate'), arg }); }
    async waitForTimeout(timeout) { checkTimeout(timeout); await new Promise(resolve => setTimeout(resolve, timeout)); }
    async waitForLoadState(state = 'load', options = {}) {
      if (!['load', 'domcontentloaded', 'networkidle', 'commit'].includes(state)) throw apiError('invalid_args', `page.waitForLoadState: state must be one of load, domcontentloaded, networkidle, commit.`);
      await this._op('waitForLoadState', { state, timeout: options.timeout ?? navigationTimeout });
    }
    async waitForURL(url, options = {}) {
      const timeout = options.timeout ?? navigationTimeout;
      checkTimeout(timeout);
      const matcher = urlMatcher(url);
      if (!matcher.predicate) { await this._op('waitForURL', { matcher, timeout, waitUntil: options.waitUntil }); return; }
      const deadline = Date.now() + timeout;
      for (;;) {
        const now = await this._op('url');
        if (urlMatches(url, now)) return;
        if (Date.now() >= deadline) throw apiError('timeout', `page.waitForURL: Timeout ${timeout}ms exceeded.`, `The page is at ${now}.`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    async waitForFunction(pageFunctionOrExpression, arg, options = {}) {
      const timeout = options.timeout ?? actionTimeout;
      checkTimeout(timeout);
      return this._op('waitForFunction', { ...pageFunction(pageFunctionOrExpression, 'page.waitForFunction'), arg, timeout, polling: options.polling });
    }
    async waitForSelector(selector, options = {}) {
      await this.locator(selector).waitFor({ state: options.state ?? 'visible', timeout: options.timeout });
      return null;
    }
    async waitForEvent(event, optionsOrPredicate = {}) { return waitForEvent(this, event, optionsOrPredicate); }
    async waitForResponse(urlOrPredicate, options = {}) {
      const timeout = options.timeout ?? navigationTimeout;
      const since = await this._op('networkCursor');
      const deadline = Date.now() + timeout;
      for (;;) {
        const entries = await this._op('requests', { after: since });
        for (const entry of entries) {
          if (entry.status === undefined) continue;
          const res = response(this, entry);
          if (typeof urlOrPredicate === 'function' ? await urlOrPredicate(res) : urlMatches(urlOrPredicate, entry.url)) return res;
        }
        if (Date.now() >= deadline) throw apiError('timeout', `page.waitForResponse: Timeout ${timeout}ms exceeded while waiting for event "response".`);
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    async waitForRequest(urlOrPredicate, options = {}) {
      const res = await this.waitForResponse(typeof urlOrPredicate === 'function' ? r => urlOrPredicate(r.request()) : urlOrPredicate, options);
      return res.request();
    }

    // observation
    async ariaSnapshot(options = {}) {
      checkTimeout(options.timeout);
      return this._op('snapshot', { depth: options.depth, boxes: options.boxes, mode: options.mode });
    }
    async screenshot(options = {}) {
      const shot = await this._op('screenshot', { fullPage: options.fullPage, type: options.type, quality: options.quality, path: options.path, clip: options.clip });
      emitImage(shot);
      return toBytes(shot.base64);
    }
    async consoleMessages(options = {}) { return (await this._op('consoleMessages', { filter: options.filter })).map(m => guard(new ConsoleMessage(this, m), 'ConsoleMessage', 'message')); }
    async pageErrors(options = {}) { return (await this._op('pageErrors', { filter: options.filter })).map(e => Object.assign(new Error(e.message), { name: e.name ?? 'Error', stack: e.stack ?? `${e.name ?? 'Error'}: ${e.message}` })); }
    async requests() { return (await this._op('requests', {})).map(entry => guard(new Request(this, entry), 'Request', 'request')); }

    // events: only the ones that block the page are delivered to listeners here
    on(event, listener) { return this._listen(event, listener, false); }
    once(event, listener) { return this._listen(event, listener, true); }
    addListener(event, listener) { return this._listen(event, listener, false); }
    off(event, listener) { if (this._listeners[event]) this._listeners[event] = this._listeners[event].filter(l => l.fn !== listener); return this; }
    removeListener(event, listener) { return this.off(event, listener); }
    removeAllListeners(event) { if (event) this._listeners[event] = []; else for (const key of Object.keys(this._listeners)) this._listeners[key] = []; return this; }
    _listen(event, listener, once) {
      if (typeof listener !== 'function') throw apiError('invalid_args', `page.on: listener must be a function.`);
      if (!(event in this._listeners)) {
        const instead = { popup: "const popup = await page.waitForEvent('popup') (start it before the click)", download: "const download = await page.waitForEvent('download')", console: 'await page.consoleMessages()', pageerror: 'await page.pageErrors()', request: 'await page.requests()', response: "await page.waitForResponse(url) or page.requests()", load: "await page.waitForLoadState('load')", framenavigated: 'await page.waitForURL(url)' }[event];
        throw apiError('not_supported', `page.on('${event}') is not supported in BrowserMCP: listeners run only for 'dialog' and 'filechooser'.`, instead ? `Use ${instead}.` : 'Use page.waitForEvent(event).');
      }
      this._listeners[event].push({ fn: listener, once });
      return this;
    }
  }

  // ── Frame ────────────────────────────────────────────────────────────────────────────────────────────────────────
  class Frame {
    constructor(page, route, info = {}) { this._page = page; this._route = route; this._info = info; }
    page() { return this._page; }
    url() { return this._route.length ? this._info.url ?? '' : this._page.url(); }
    name() { return this._info.name ?? ''; }
    isDetached() { return false; }
    async title() { return this._route.length ? this.evaluate('document.title') : this._page.title(); }
    async content() { return this._route.length ? this.evaluate('document.documentElement.outerHTML') : this._page.content(); }
    async evaluate(fn, arg) { return this._page._op('evaluate', { ...pageFunction(fn, 'frame.evaluate'), arg, frame: this._route }, 'frame.evaluate'); }
    childFrames() { return this._page.frames().filter(f => f._route.length === this._route.length + 1 && f._route.slice(0, -1).every((s, i) => s === this._route[i])); }
    parentFrame() { return this._route.length ? guard(new Frame(this._page, this._route.slice(0, -1)), 'Frame', 'frame') : null; }
    async goto(url, options) { if (this._route.length) throw apiError('not_supported', 'frame.goto() on a child frame is not supported.', 'Navigate the page, or evaluate location.assign(url) in the frame.'); return this._page.goto(url, options); }
    async waitForTimeout(timeout) { return this._page.waitForTimeout(timeout); }
    locator(selector, options) { return locatorFor(this._page, this._route, selectorOf(selector, 'frame.locator'), options); }
    // Playwright's older element shortcuts, which models still write: the same as the locator forms.
    async $eval(selector, fn, arg) { return this.locator(selector).first().evaluate(fn, arg); }
    async $$eval(selector, fn, arg) { return this.locator(selector).evaluateAll(fn, arg); }
    getByRole(role, options = {}) { return this.locator(getByRoleSelector(role, options)); }
    getByText(text, options = {}) { return this.locator(getByTextSelector(text, options)); }
    getByLabel(text, options = {}) { return this.locator(getByLabelSelector(text, options)); }
    getByPlaceholder(text, options = {}) { return this.locator(getByPlaceholderSelector(text, options)); }
    getByAltText(text, options = {}) { return this.locator(getByAltTextSelector(text, options)); }
    getByTitle(text, options = {}) { return this.locator(getByTitleSelector(text, options)); }
    getByTestId(testId) { return this.locator(getByTestIdSelector('data-testid', testId)); }
    getByRef(ref) { return this.locator(refSelector(ref)); }
    frameLocator(selector) { return guard(new FrameLocator(this._page, this._route, selectorOf(selector, 'frame.frameLocator')), 'FrameLocator', 'frameLocator'); }
    toString() { return `Frame(${this.url()})`; }
    [INSPECT]() { return this.toString(); }
  }

  // ── Locator ──────────────────────────────────────────────────────────────────────────────────────────────────────
  function selectorOf(selector, api) {
    if (selector && typeof selector === 'object' && typeof selector._selector === 'string') return selector._selector;
    if (typeof selector !== 'string' || !selector.trim()) throw apiError('invalid_args', `${api}: selector must be a non-empty string or a Locator.`);
    const s = selector.trim();
    // A snapshot ref copied as it is printed: [ref=e12], e12, f2e5.
    const ref = /^\[?ref=((?:f\d+)?e\d+)\]?$/.exec(s)?.[1] ?? (/^(?:f\d+)?e\d+$/.test(s) ? s : undefined);
    return ref ? `aria-ref=${ref}` : s;
  }
  function refSelector(ref) {
    const s = String(ref ?? '').trim().replace(/^\[?(?:aria-)?ref=/, '').replace(/\]$/, '');
    if (!/^(?:f\d+)?e\d+$/.test(s)) throw apiError('invalid_args', `getByRef: "${ref}" is not a snapshot ref.`, 'Pass the ref exactly as the snapshot prints it, e.g. "e12" or "f2e5".');
    return `aria-ref=${s}`;
  }
  function withOptions(selector, options = {}) {
    let s = selector;
    if (options.hasText !== undefined) s += ` >> internal:has-text=${escapeForTextSelector(options.hasText, false)}`;
    if (options.hasNotText !== undefined) s += ` >> internal:has-not-text=${escapeForTextSelector(options.hasNotText, false)}`;
    if (options.has) s += ` >> internal:has=${JSON.stringify(sameFrame(options.has, 'has')._selector)}`;
    if (options.hasNot) s += ` >> internal:has-not=${JSON.stringify(sameFrame(options.hasNot, 'hasNot')._selector)}`;
    if (options.visible !== undefined) s += ` >> visible=${options.visible ? 'true' : 'false'}`;
    return s;
  }
  function sameFrame(locator, option) {
    if (!locator || typeof locator._selector !== 'string') throw apiError('invalid_args', `${option} must be a Locator.`);
    return locator;
  }
  function locatorFor(page, route, selector, options) { return guard(new Locator(page, route, withOptions(selector, options)), 'Locator', 'locator', LOCATOR_ALTERNATIVES); }
  const LOCATOR_ALTERNATIVES = {
    elementHandle: 'Element handles are not available; act and read through the locator itself.',
    elementHandles: 'Use await locator.all() for one locator per match.',
    evaluateHandle: 'Use locator.evaluate(fn, arg).',
  };

  class Locator {
    constructor(page, route, selector) { this._page = page; this._route = route; this._selector = selector; }
    toString() { try { return asLocator('javascript', this._selector); } catch { return `locator(${JSON.stringify(this._selector)})`; } }
    [INSPECT]() { return this.toString(); }
    toJSON() { return { type: 'Locator', locator: this.toString() }; }
    page() { return this._page; }
    _target() { return { selector: this._selector, frame: this._route }; }
    async _act(action, options = {}, extra = {}) {
      checkTimeout(options.timeout);
      // explicit: the agent chose this timeout (or the default), so a missing target is waited for the whole time.
      return this._page._op('act', { target: this._target(), action, options: { ...options, timeout: options.timeout ?? actionTimeout }, explicit: options.timeout !== undefined || actionTimeout !== DEFAULT_TIMEOUT, locator: this.toString(), ...extra }, `locator.${action}`, this.toString());
    }
    async _query(op, extra = {}, options = {}) {
      checkTimeout(options.timeout);
      return this._page._op('query', { target: this._target(), op, timeout: options.timeout ?? actionTimeout, explicit: options.timeout !== undefined || actionTimeout !== DEFAULT_TIMEOUT, ...extra }, `locator.${op}`, this.toString());
    }

    // composition
    locator(selectorOrLocator, options) {
      const inner = selectorOrLocator && typeof selectorOrLocator === 'object' ? selectorOrLocator._selector : selectorOf(selectorOrLocator, 'locator.locator');
      if (selectorOrLocator && typeof selectorOrLocator === 'object' && typeof inner !== 'string') throw apiError('invalid_args', 'locator.locator: pass a selector string or a Locator.');
      return locatorFor(this._page, this._route, `${this._selector} >> ${typeof selectorOrLocator === 'object' ? `internal:chain=${JSON.stringify(inner)}` : inner}`, options);
    }
    getByRole(role, options = {}) { return this.locator(getByRoleSelector(role, options)); }
    getByText(text, options = {}) { return this.locator(getByTextSelector(text, options)); }
    getByLabel(text, options = {}) { return this.locator(getByLabelSelector(text, options)); }
    getByPlaceholder(text, options = {}) { return this.locator(getByPlaceholderSelector(text, options)); }
    getByAltText(text, options = {}) { return this.locator(getByAltTextSelector(text, options)); }
    getByTitle(text, options = {}) { return this.locator(getByTitleSelector(text, options)); }
    getByTestId(testId) { return this.locator(getByTestIdSelector('data-testid', testId)); }
    getByRef(ref) { return this.locator(refSelector(ref)); }
    frameLocator(selector) { return guard(new FrameLocator(this._page, this._route, `${this._selector} >> ${selectorOf(selector, 'locator.frameLocator')}`), 'FrameLocator', 'frameLocator'); }
    contentFrame() { return guard(new FrameLocator(this._page, this._route, this._selector), 'FrameLocator', 'frameLocator'); }
    filter(options = {}) { return locatorFor(this._page, this._route, this._selector, options); }
    first() { return locatorFor(this._page, this._route, `${this._selector} >> nth=0`); }
    last() { return locatorFor(this._page, this._route, `${this._selector} >> nth=-1`); }
    nth(index) {
      if (!Number.isInteger(index)) throw apiError('invalid_args', 'locator.nth: index must be an integer.');
      return locatorFor(this._page, this._route, `${this._selector} >> nth=${index}`);
    }
    and(locator) { return locatorFor(this._page, this._route, `${this._selector} >> internal:and=${JSON.stringify(sameFrame(locator, 'and')._selector)}`); }
    or(locator) { return locatorFor(this._page, this._route, `${this._selector} >> internal:or=${JSON.stringify(sameFrame(locator, 'or')._selector)}`); }
    describe(description) { return locatorFor(this._page, this._route, `${this._selector} >> internal:describe=${JSON.stringify(String(description))}`); }
    async all() {
      const n = await this._query('count', {}, { timeout: 0 });
      return Array.from({ length: n }, (_, i) => this.nth(i));
    }

    // actions
    async click(options = {}) { await this._act('click', options); }
    async dblclick(options = {}) { await this._act('dblclick', options); }
    async tap(options = {}) { await this._act('click', options); }
    async hover(options = {}) { await this._act('hover', options); }
    async focus(options = {}) { await this._act('focus', options); }
    async blur(options = {}) { await this._act('blur', options); }
    async fill(value, options = {}) {
      if (typeof value !== 'string') throw apiError('invalid_args', 'locator.fill: value must be a string.', 'Convert numbers with String(value).');
      await this._act('fill', options, { value });
    }
    async clear(options = {}) { await this._act('fill', options, { value: '' }); }
    async press(key, options = {}) {
      if (typeof key !== 'string' || !key) throw apiError('invalid_args', 'locator.press: key must be a non-empty string such as "Enter" or "Control+A".');
      await this._act('press', options, { value: key });
    }
    async pressSequentially(text, options = {}) {
      if (typeof text !== 'string') throw apiError('invalid_args', 'locator.pressSequentially: text must be a string.');
      await this._act('type', options, { value: text });
    }
    async type(text, options = {}) { return this.pressSequentially(text, options); }
    async check(options = {}) { await this._act('check', options); }
    async uncheck(options = {}) { await this._act('uncheck', options); }
    async setChecked(checked, options = {}) { await this._act(checked ? 'check' : 'uncheck', options); }
    async selectOption(values, options = {}) {
      const list = (Array.isArray(values) ? values : [values]).map(v => {
        if (typeof v === 'string') return v;
        if (v && typeof v === 'object' && (v.value !== undefined || v.label !== undefined || v.index !== undefined)) return { value: v.value, label: v.label, index: v.index };
        throw apiError('invalid_args', 'locator.selectOption: pass option values or labels (strings), or {value}|{label}|{index}.');
      });
      return this._act('select', options, { values: list });
    }
    async setInputFiles(files, options = {}) {
      const list = (Array.isArray(files) ? files : [files]).map(f => {
        if (typeof f === 'string') return f;
        throw apiError('not_supported', 'locator.setInputFiles: in-memory file payloads are not supported.', 'Write the file to disk first and pass its absolute path.');
      });
      await this._act('upload', options, { files: list });
    }
    async dragTo(target, options = {}) { await this._act('drag', options, { to: sameFrame(target, 'dragTo')._target() }); }
    async scrollIntoViewIfNeeded(options = {}) { await this._act('scrollIntoView', options); }
    async dispatchEvent(type, eventInit, options = {}) { await this._act('dispatchEvent', options, { event: type, eventInit }); }
    async selectText(options = {}) { await this._act('selectText', options); }
    async highlight() { await this._act('highlight', {}); }

    // reads
    async count() { return this._query('count', {}, { timeout: 0 }); }
    async innerText(options) { return this._query('innerText', {}, options); }
    async textContent(options) { return this._query('textContent', {}, options); }
    async innerHTML(options) { return this._query('innerHTML', {}, options); }
    async inputValue(options) { return this._query('inputValue', {}, options); }
    async getAttribute(name, options) { return this._query('getAttribute', { name }, options); }
    async allInnerTexts() { return this._query('allInnerTexts', {}, { timeout: 0 }); }
    async allTextContents() { return this._query('allTextContents', {}, { timeout: 0 }); }
    async isVisible() { return this._query('isVisible', {}, { timeout: 0 }); }
    async isHidden() { return this._query('isHidden', {}, { timeout: 0 }); }
    async isEnabled(options) { return this._query('isEnabled', {}, options); }
    async isDisabled(options) { return this._query('isDisabled', {}, options); }
    async isEditable(options) { return this._query('isEditable', {}, options); }
    async isChecked(options) { return this._query('isChecked', {}, options); }
    async boundingBox(options) { return this._query('boundingBox', {}, options); }
    async ariaSnapshot(options = {}) { return this._query('ariaSnapshot', { depth: options.depth, boxes: options.boxes, mode: options.mode }, options); }
    async waitFor(options = {}) {
      const state = options.state ?? 'visible';
      if (!['attached', 'detached', 'visible', 'hidden'].includes(state)) throw apiError('invalid_args', 'locator.waitFor: state must be attached, detached, visible or hidden.');
      await this._query('waitFor', { state }, options);
    }
    async evaluate(fn, arg, options) { return this._query('evaluate', { ...pageFunction(fn, 'locator.evaluate'), arg }, options); }
    async evaluateAll(fn, arg) { return this._query('evaluateAll', { ...pageFunction(fn, 'locator.evaluateAll'), arg }, { timeout: 0 }); }
    async screenshot(options = {}) {
      const shot = await this._query('screenshot', { type: options.type, quality: options.quality, path: options.path }, options);
      emitImage(shot);
      return toBytes(shot.base64);
    }
  }

  class FrameLocator {
    constructor(page, route, selector) { this._page = page; this._route = route; this._frameSelector = selector; }
    _enter(selector) { return `${this._frameSelector} >> internal:control=enter-frame >> ${selector}`; }
    locator(selector, options) {
      const inner = selector && typeof selector === 'object' ? `internal:chain=${JSON.stringify(sameFrame(selector, 'locator')._selector)}` : selectorOf(selector, 'frameLocator.locator');
      return locatorFor(this._page, this._route, this._enter(inner), options);
    }
    getByRole(role, options = {}) { return this.locator(getByRoleSelector(role, options)); }
    getByText(text, options = {}) { return this.locator(getByTextSelector(text, options)); }
    getByLabel(text, options = {}) { return this.locator(getByLabelSelector(text, options)); }
    getByPlaceholder(text, options = {}) { return this.locator(getByPlaceholderSelector(text, options)); }
    getByAltText(text, options = {}) { return this.locator(getByAltTextSelector(text, options)); }
    getByTitle(text, options = {}) { return this.locator(getByTitleSelector(text, options)); }
    getByTestId(testId) { return this.locator(getByTestIdSelector('data-testid', testId)); }
    getByRef(ref) { return this.locator(refSelector(ref)); }
    frameLocator(selector) { return guard(new FrameLocator(this._page, this._route, this._enter(selectorOf(selector, 'frameLocator.frameLocator'))), 'FrameLocator', 'frameLocator'); }
    owner() { return locatorFor(this._page, this._route, this._frameSelector); }
    first() { return guard(new FrameLocator(this._page, this._route, `${this._frameSelector} >> nth=0`), 'FrameLocator', 'frameLocator'); }
    last() { return guard(new FrameLocator(this._page, this._route, `${this._frameSelector} >> nth=-1`), 'FrameLocator', 'frameLocator'); }
    nth(index) { return guard(new FrameLocator(this._page, this._route, `${this._frameSelector} >> nth=${index}`), 'FrameLocator', 'frameLocator'); }
    toString() { try { return asLocator('javascript', `${this._frameSelector} >> internal:control=enter-frame`); } catch { return `frameLocator(${JSON.stringify(this._frameSelector)})`; } }
    [INSPECT]() { return this.toString(); }
  }

  // ── Keyboard / Mouse ─────────────────────────────────────────────────────────────────────────────────────────────
  class Keyboard {
    constructor(page) { this._page = page; }
    async press(key, options = {}) { await this._page._op('keyboard', { action: 'press', key, delay: options.delay }, 'keyboard.press'); }
    async type(text, options = {}) { await this._page._op('keyboard', { action: 'type', text, delay: options.delay }, 'keyboard.type'); }
    async insertText(text) { await this._page._op('keyboard', { action: 'insertText', text }, 'keyboard.insertText'); }
    async down(key) { await this._page._op('keyboard', { action: 'down', key }, 'keyboard.down'); }
    async up(key) { await this._page._op('keyboard', { action: 'up', key }, 'keyboard.up'); }
  }
  class Mouse {
    constructor(page) { this._page = page; }
    async click(x, y, options = {}) { await this._page._op('mouse', { action: 'click', x, y, button: options.button, clickCount: options.clickCount, delay: options.delay }, 'mouse.click'); }
    async dblclick(x, y, options = {}) { await this._page._op('mouse', { action: 'click', x, y, button: options.button, clickCount: 2, delay: options.delay }, 'mouse.dblclick'); }
    async move(x, y, options = {}) { await this._page._op('mouse', { action: 'move', x, y, steps: options.steps }, 'mouse.move'); }
    async down(options = {}) { await this._page._op('mouse', { action: 'down', button: options.button, clickCount: options.clickCount }, 'mouse.down'); }
    async up(options = {}) { await this._page._op('mouse', { action: 'up', button: options.button, clickCount: options.clickCount }, 'mouse.up'); }
    async wheel(deltaX, deltaY) { await this._page._op('mouse', { action: 'wheel', deltaX, deltaY }, 'mouse.wheel'); }
  }

  // ── Network ──────────────────────────────────────────────────────────────────────────────────────────────────────
  function response(page, info) { return guard(new Response(page, info), 'Response', 'response'); }
  class Response {
    constructor(page, info) { this._page = page; this._info = info; }
    url() { return this._info.url; }
    status() { return this._info.status ?? 0; }
    statusText() { return this._info.statusText ?? ''; }
    ok() { const s = this.status(); return s === 0 || (s >= 200 && s <= 299); }
    headers() { return this._info.headers ?? {}; }
    async allHeaders() { return this.headers(); }
    async headerValue(name) { return this.headers()[name.toLowerCase()] ?? null; }
    request() { return guard(new Request(this._page, this._info), 'Request', 'request'); }
    frame() { return this._page.mainFrame(); }
    async body() { return toBytes(await this._bodyBase64()); }
    async text() { return this._page._op('responseBody', { seq: this._info.seq, url: this._info.url }, 'response.text'); }
    async json() { return JSON.parse(await this.text()); }
    async finished() { return null; }
    async _bodyBase64() { return this._page._op('responseBody', { seq: this._info.seq, url: this._info.url, base64: true }, 'response.body'); }
    toString() { return `Response(${this.status()} ${this.url()})`; }
    [INSPECT]() { return this.toString(); }
  }
  class Request {
    constructor(page, info) { this._page = page; this._info = info; }
    url() { return this._info.url; }
    method() { return this._info.method ?? 'GET'; }
    resourceType() { return (this._info.resourceType ?? 'other').toLowerCase(); }
    headers() { return this._info.requestHeaders ?? {}; }
    async allHeaders() { return this.headers(); }
    postData() { return this._info.postData ?? null; }
    postDataJSON() { const d = this.postData(); if (d === null) return null; try { return JSON.parse(d); } catch { return Object.fromEntries(new URLSearchParams(d)); } }
    frame() { return this._page.mainFrame(); }
    isNavigationRequest() { return this.resourceType() === 'document'; }
    failure() { return this._info.failure ? { errorText: this._info.failure } : null; }
    async response() { return this._info.status === undefined ? null : response(this._page, this._info); }
    toString() { return `Request(${this.method()} ${this.url()})`; }
    [INSPECT]() { return this.toString(); }
  }
  /** page.request: requests sent from the page itself, so they carry its cookies — and its same-origin rules. */
  class APIRequestContext {
    constructor(page) { this._page = page; }
    async fetch(urlOrRequest, options = {}) {
      const url = typeof urlOrRequest === 'string' ? urlOrRequest : urlOrRequest?.url?.();
      if (typeof url !== 'string') throw apiError('invalid_args', 'page.request.fetch: url must be a string.');
      let target = url;
      if (options.params) {
        const u = new URL(url, this._page.url());
        for (const [k, v] of Object.entries(options.params)) u.searchParams.set(k, String(v));
        target = u.toString();
      }
      let body, headers = { ...(options.headers ?? {}) };
      if (options.data !== undefined) {
        if (typeof options.data === 'string') body = options.data;
        else { body = JSON.stringify(options.data); headers['content-type'] ??= 'application/json'; }
      } else if (options.form !== undefined) {
        body = new URLSearchParams(Object.entries(options.form).map(([k, v]) => [k, String(v)])).toString();
        headers['content-type'] ??= 'application/x-www-form-urlencoded';
      } else if (options.multipart !== undefined) throw apiError('not_supported', 'page.request: multipart bodies are not supported.', 'Send form or data instead.');
      const info = await this._page._op('fetch', { url: target, method: options.method ?? (body === undefined ? 'GET' : 'POST'), headers, body, timeout: options.timeout ?? navigationTimeout }, 'page.request.fetch');
      return guard(new APIResponse(info), 'APIResponse', 'apiResponse');
    }
    async get(url, options = {}) { return this.fetch(url, { ...options, method: 'GET' }); }
    async head(url, options = {}) { return this.fetch(url, { ...options, method: 'HEAD' }); }
    async post(url, options = {}) { return this.fetch(url, { ...options, method: 'POST' }); }
    async put(url, options = {}) { return this.fetch(url, { ...options, method: 'PUT' }); }
    async patch(url, options = {}) { return this.fetch(url, { ...options, method: 'PATCH' }); }
    async delete(url, options = {}) { return this.fetch(url, { ...options, method: 'DELETE' }); }
  }
  class APIResponse {
    constructor(info) { this._info = info; }
    url() { return this._info.url; }
    status() { return this._info.status; }
    statusText() { return this._info.statusText ?? ''; }
    ok() { return this._info.status >= 200 && this._info.status <= 299; }
    headers() { return this._info.headers ?? {}; }
    headersArray() { return Object.entries(this.headers()).map(([name, value]) => ({ name, value })); }
    async text() { return this._info.body; }
    async json() {
      try { return JSON.parse(this._info.body); }
      catch { throw apiError('invalid_json', `apiResponse.json: the response from ${this._info.url} is not JSON (status ${this._info.status}).`, `It starts with: ${String(this._info.body).slice(0, 120)}`); }
    }
    async body() { return toBytes(btoaUtf8(this._info.body)); }
    async dispose() {}
    toString() { return `APIResponse(${this.status()} ${this.url()})`; }
    [INSPECT]() { return this.toString(); }
  }
  function btoaUtf8(text) {
    const bytes = new TextEncoder().encode(text ?? '');
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  // ── Events ───────────────────────────────────────────────────────────────────────────────────────────────────────
  class Dialog {
    constructor(page, info) { this._page = page; this._info = info; this._handled = false; }
    type() { return this._info.type; }
    message() { return this._info.message ?? ''; }
    defaultValue() { return this._info.defaultPrompt ?? ''; }
    page() { return this._page; }
    async accept(promptText) { this._handled = true; await this._page._op('dialog', { action: 'accept', promptText }, 'dialog.accept'); }
    async dismiss() { this._handled = true; await this._page._op('dialog', { action: 'dismiss' }, 'dialog.dismiss'); }
  }
  class Download {
    constructor(page, info) { this._page = page; this._info = info; }
    url() { return this._info.url; }
    suggestedFilename() { return this._info.suggestedFilename; }
    page() { return this._page; }
    async path() { return (await this._finish()).path ?? null; }
    async failure() { const r = await this._finish(); return r.state === 'complete' ? null : (r.error ?? r.state ?? 'unknown'); }
    async saveAs(path) { await this._page._op('download', { download: this._info, saveAs: path }, 'download.saveAs'); }
    async _finish() { return this._done ??= this._page._op('download', { download: this._info }, 'download.path'); }
  }
  class FileChooser {
    constructor(page, info) { this._page = page; this._info = info; }
    page() { return this._page; }
    isMultiple() { return Boolean(this._info.multiple); }
    async setFiles(files) {
      const list = Array.isArray(files) ? files : [files];
      if (list.some(f => typeof f !== 'string')) throw apiError('not_supported', 'fileChooser.setFiles: pass absolute file paths.');
      await this._page._op('fileChooser', { id: this._info.id, files: list }, 'fileChooser.setFiles');
    }
  }
  class ConsoleMessage {
    constructor(page, info) { this._page = page; this._info = info; }
    type() { return this._info.type; }
    text() { return this._info.text; }
    location() { return this._info.location ?? { url: '', lineNumber: 0, columnNumber: 0 }; }
    page() { return this._page; }
    args() { return []; }
    toString() { return this.text(); }
    [INSPECT]() { return `[${this.type()}] ${this.text()}`; }
  }

  /**
   * page.waitForEvent / context.waitForEvent. Start it before the action that causes the event, as in Playwright:
   *   const popupPromise = page.waitForEvent('popup'); await link.click(); const popup = await popupPromise;
   */
  async function waitForEvent(page, event, optionsOrPredicate) {
    const options = typeof optionsOrPredicate === 'function' ? { predicate: optionsOrPredicate } : optionsOrPredicate ?? {};
    const timeout = options.timeout ?? (event === 'download' ? navigationTimeout * 2 : navigationTimeout);
    checkTimeout(timeout);
    const kinds = { popup: 'page', page: 'page', download: 'download', dialog: 'dialog', filechooser: 'filechooser', close: 'close', load: 'load', domcontentloaded: 'load', console: 'console' };
    const kind = kinds[event];
    if (!kind) throw apiError('not_supported', `waitForEvent('${event}') is not supported in BrowserMCP.`, `Supported events: ${Object.keys(kinds).join(', ')}.`);
    if (kind === 'load') { await page.waitForLoadState(event === 'domcontentloaded' ? 'domcontentloaded' : 'load', { timeout }); return page; }
    const cursor = await call('eventCursor', { page: page?._id ?? null });
    const deadline = Date.now() + timeout;
    for (;;) {
      const found = await call('events', { page: event === 'page' ? null : page._id, kind, cursor });
      for (const item of found.events) {
        let value;
        if (kind === 'page') value = pageFor(item.page);
        else if (kind === 'download') value = guard(new Download(page, item.download), 'Download', 'download');
        else if (kind === 'dialog') value = guard(new Dialog(page, item.dialog), 'Dialog', 'dialog');
        else if (kind === 'filechooser') value = guard(new FileChooser(page, item.chooser), 'FileChooser', 'fileChooser');
        else if (kind === 'console') value = guard(new ConsoleMessage(page, item.message), 'ConsoleMessage', 'message');
        else if (kind === 'close') { page._closed = true; value = page; }
        if (!options.predicate || await options.predicate(value)) return value;
      }
      if (Date.now() >= deadline) throw apiError('timeout', `${event === 'page' ? 'context' : 'page'}.waitForEvent: Timeout ${timeout}ms exceeded while waiting for event "${event}".`, `Start waitForEvent before the action that triggers "${event}", then await it after the action.`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  // ── BrowserContext ───────────────────────────────────────────────────────────────────────────────────────────────
  class BrowserContext {
    /** This session's open pages: as of the start of this call, plus pages opened through this API since. */
    pages() { return [...pages.values()].filter(p => p._id !== null && !p._closed); }
    async newPage() { const info = await call('newPage', {}); const page = pageFor(info.page); current = page; return page; }
    async cookies(urls) { return call('cookies', { urls: urls === undefined ? undefined : Array.isArray(urls) ? urls : [urls], page: current?._id ?? null }); }
    async addCookies(cookies) { await call('addCookies', { cookies, page: current?._id ?? null }); }
    async clearCookies(options = {}) { await call('clearCookies', { name: options.name, domain: options.domain, path: options.path, page: current?._id ?? null }); }
    async newCDPSession(page) {
      if (!page || page._id === undefined) throw apiError('invalid_args', 'context.newCDPSession: pass a Page.');
      return guard(new CDPSession(page), 'CDPSession', 'cdpSession');
    }
    async waitForEvent(event, optionsOrPredicate) {
      if (event !== 'page') throw apiError('not_supported', `context.waitForEvent('${event}') is not supported.`, "Use context.waitForEvent('page'), or page.waitForEvent(event).");
      return waitForEvent(current, 'page', optionsOrPredicate);
    }
    setDefaultTimeout(timeout) { checkTimeout(timeout); actionTimeout = timeout; }
    setDefaultNavigationTimeout(timeout) { checkTimeout(timeout); navigationTimeout = timeout; }
    toString() { return 'BrowserContext'; }
    [INSPECT]() { return this.toString(); }
  }
  class CDPSession {
    constructor(page) { this._page = page; }
    async send(method, params) { return this._page._op('cdp', { method, params }, 'cdpSession.send'); }
    async detach() {}
  }
  const context = guard(new BrowserContext(), 'BrowserContext', 'context', {
    route: 'Request interception is not available on the user\'s live browser.',
    grantPermissions: 'Site permissions are the user\'s; a permission prompt appears in pending (pending.list()).',
    storageState: 'Use context.cookies().',
    close: 'That would close the user\'s browser. Close your own pages with page.close(), or end the task with session.finish().',
    browser: 'The browser is the user\'s; work through context and page.',
  });

  // ── expect ───────────────────────────────────────────────────────────────────────────────────────────────────────
  const normalize = s => String(s ?? '').replace(/[​­]/g, '').replace(/\s+/g, ' ').trim();
  function textMatches(expected, received, { contains = false, ignoreCase = false } = {}) {
    if (expected instanceof RegExp) return expected.test(received);
    const e = ignoreCase ? normalize(expected).toLowerCase() : normalize(expected);
    const r = ignoreCase ? normalize(received).toLowerCase() : normalize(received);
    return contains ? r.includes(e) : r === e;
  }
  const show = v => v instanceof RegExp ? String(v) : JSON.stringify(v);
  function assertionError(matcher, subject, expected, received, timeout, not) {
    const lines = [`expect(${subject})${not ? '.not' : ''}.${matcher}(${expected === undefined ? '' : show(expected)}) failed`, ''];
    if (expected !== undefined) lines.push(`Expected${not ? ' not' : ''}: ${show(expected)}`);
    lines.push(`Received: ${typeof received === 'string' ? JSON.stringify(received) : JSON.stringify(received)}`);
    if (timeout !== undefined) lines.push(`Timeout: ${timeout}ms`);
    return apiError('expectation_failed', lines.join('\n'), 'Inspect the page (page.ariaSnapshot()) before acting again; an expectation that times out means the page did not reach that state.');
  }

  async function poll(timeout, probe) {
    const deadline = Date.now() + timeout;
    let last;
    for (;;) {
      last = await probe();
      if (last.pass || Date.now() >= deadline) return last;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  function locatorMatchers(locator, not, timeoutDefault) {
    const subject = locator.toString();
    const q = (op, extra = {}) => locator._page._op('query', { target: locator._target(), op, timeout: 0, soft: true, ...extra }, `expect.${op}`, subject);
    const check = async (matcher, expected, options, probe) => {
      const timeout = options?.timeout ?? timeoutDefault;
      const result = await poll(timeout, async () => { const r = await probe(); return { ...r, pass: r.pass !== not }; });
      if (!result.pass) throw assertionError(matcher, subject, expected, result.received, timeout, not);
    };
    const state = (matcher, op, want = true) => async (options = {}) => check(matcher, undefined, options, async () => {
      const value = await q(op);
      return { pass: value === want, received: value === null ? '<element(s) not found>' : value ? op.replace(/^is/, '').toLowerCase() : `not ${op.replace(/^is/, '').toLowerCase()}` };
    });
    const texts = async (useInner) => q(useInner ? 'allInnerTexts' : 'allTextContents');
    return {
      toBeVisible: async (options = {}) => state('toBeVisible', 'isVisible', options.visible ?? true)(options),
      toBeHidden: state('toBeHidden', 'isHidden'),
      toBeEnabled: async (options = {}) => state('toBeEnabled', 'isEnabled', options.enabled ?? true)(options),
      toBeDisabled: state('toBeDisabled', 'isDisabled'),
      toBeEditable: async (options = {}) => state('toBeEditable', 'isEditable', options.editable ?? true)(options),
      toBeChecked: async (options = {}) => state('toBeChecked', 'isChecked', options.checked ?? true)(options),
      toBeAttached: async (options = {}) => check('toBeAttached', undefined, options, async () => { const n = await q('count'); return { pass: (n > 0) === (options.attached ?? true), received: `${n} element(s)` }; }),
      toBeEmpty: async (options = {}) => check('toBeEmpty', undefined, options, async () => { const t = await texts(false); const v = await q('inputValue').catch(() => null); const empty = t.length === 1 && !normalize(t[0]) && !v; return { pass: empty, received: t[0] ?? '<element(s) not found>' }; }),
      toBeFocused: async (options = {}) => check('toBeFocused', undefined, options, async () => { const f = await q('isFocused'); return { pass: f === true, received: f ? 'focused' : 'not focused' }; }),
      toHaveCount: async (count, options = {}) => check('toHaveCount', count, options, async () => { const n = await q('count'); return { pass: n === count, received: n }; }),
      toHaveText: async (expected, options = {}) => check('toHaveText', expected, options, async () => {
        const list = await texts(options.useInnerText);
        if (Array.isArray(expected)) return { pass: list.length === expected.length && expected.every((e, i) => textMatches(e, list[i], options)), received: list };
        return { pass: list.length === 1 && textMatches(expected, list[0], options), received: list.length === 1 ? list[0] : list };
      }),
      toContainText: async (expected, options = {}) => check('toContainText', expected, options, async () => {
        const list = await texts(options.useInnerText);
        if (Array.isArray(expected)) { let from = 0; const pass = expected.every(e => { const i = list.findIndex((t, k) => k >= from && textMatches(e, t, { ...options, contains: true })); if (i < 0) return false; from = i + 1; return true; }); return { pass, received: list }; }
        return { pass: list.length === 1 && textMatches(expected, list[0], { ...options, contains: true }), received: list.length === 1 ? list[0] : list };
      }),
      toHaveValue: async (expected, options = {}) => check('toHaveValue', expected, options, async () => { const v = await q('inputValue'); return { pass: v !== null && (expected instanceof RegExp ? expected.test(v) : v === expected), received: v }; }),
      toHaveValues: async (expected, options = {}) => check('toHaveValues', expected, options, async () => { const v = await q('selectedValues'); return { pass: Array.isArray(v) && v.length === expected.length && expected.every((e, i) => e instanceof RegExp ? e.test(v[i]) : e === v[i]), received: v }; }),
      toHaveAttribute: async (name, expected, options = {}) => {
        if (expected && typeof expected === 'object' && !(expected instanceof RegExp)) { options = expected; expected = undefined; }
        return check('toHaveAttribute', expected === undefined ? name : [name, expected], options, async () => { const v = await q('getAttribute', { name }); return { pass: expected === undefined ? v !== null : v !== null && (expected instanceof RegExp ? expected.test(v) : v === expected), received: v }; });
      },
      toHaveClass: async (expected, options = {}) => check('toHaveClass', expected, options, async () => { const v = await q('getAttribute', { name: 'class' }); return { pass: v !== null && (expected instanceof RegExp ? expected.test(v) : normalize(v) === normalize(expected)), received: v }; }),
      toContainClass: async (expected, options = {}) => check('toContainClass', expected, options, async () => { const v = await q('getAttribute', { name: 'class' }); const have = String(v ?? '').split(/\s+/); return { pass: String(expected).split(/\s+/).every(c => have.includes(c)), received: v }; }),
      toHaveId: async (expected, options = {}) => check('toHaveId', expected, options, async () => { const v = await q('getAttribute', { name: 'id' }); return { pass: expected instanceof RegExp ? expected.test(v ?? '') : v === expected, received: v }; }),
      toHaveAccessibleName: async (expected, options = {}) => check('toHaveAccessibleName', expected, options, async () => { const v = await q('accessibleName'); return { pass: v !== null && textMatches(expected, v, options), received: v }; }),
      toHaveRole: async (expected, options = {}) => check('toHaveRole', expected, options, async () => { const v = await q('role'); return { pass: v === expected, received: v }; }),
    };
  }
  function pageMatchers(page, not, timeoutDefault) {
    const check = async (matcher, expected, options, probe) => {
      const timeout = options?.timeout ?? timeoutDefault;
      const result = await poll(timeout, async () => { const r = await probe(); return { ...r, pass: r.pass !== not }; });
      if (!result.pass) throw assertionError(matcher, 'page', expected, result.received, timeout, not);
    };
    return {
      toHaveURL: async (expected, options = {}) => check('toHaveURL', expected, options, async () => { const u = await page._op('url', {}, 'expect.toHaveURL'); return { pass: typeof expected === 'function' ? Boolean(expected(new URL(u))) : expected instanceof RegExp ? expected.test(u) : u === expected || urlMatches(expected, u), received: u }; }),
      toHaveTitle: async (expected, options = {}) => check('toHaveTitle', expected, options, async () => { const t = await page._op('title', {}, 'expect.toHaveTitle'); return { pass: textMatches(expected, t, options), received: t }; }),
    };
  }
  function valueMatchers(actual, not) {
    const assert = (pass, matcher, expected) => { if (pass === not) throw assertionError(matcher, show(actual), expected, actual, undefined, not); };
    const equal = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return a === b; } };
    return {
      toBe: e => assert(Object.is(actual, e), 'toBe', e),
      toEqual: e => assert(equal(actual, e), 'toEqual', e),
      toStrictEqual: e => assert(equal(actual, e), 'toStrictEqual', e),
      toBeTruthy: () => assert(Boolean(actual), 'toBeTruthy'),
      toBeFalsy: () => assert(!actual, 'toBeFalsy'),
      toBeDefined: () => assert(actual !== undefined, 'toBeDefined'),
      toBeUndefined: () => assert(actual === undefined, 'toBeUndefined'),
      toBeNull: () => assert(actual === null, 'toBeNull'),
      toBeNaN: () => assert(Number.isNaN(actual), 'toBeNaN'),
      toContain: e => assert(typeof actual === 'string' ? actual.includes(e) : Array.isArray(actual) && actual.includes(e), 'toContain', e),
      toContainEqual: e => assert(Array.isArray(actual) && actual.some(a => equal(a, e)), 'toContainEqual', e),
      toHaveLength: e => assert(actual?.length === e, 'toHaveLength', e),
      toHaveProperty: (path, value) => { let v = actual; for (const k of String(path).split('.')) v = v?.[k]; assert(value === undefined ? v !== undefined : equal(v, value), 'toHaveProperty', path); },
      toMatch: e => assert(typeof actual === 'string' && (e instanceof RegExp ? e.test(actual) : actual.includes(e)), 'toMatch', e),
      toMatchObject: e => assert(actual && typeof actual === 'object' && Object.entries(e).every(([k, v]) => equal(actual[k], v)), 'toMatchObject', e),
      toBeGreaterThan: e => assert(actual > e, 'toBeGreaterThan', e),
      toBeGreaterThanOrEqual: e => assert(actual >= e, 'toBeGreaterThanOrEqual', e),
      toBeLessThan: e => assert(actual < e, 'toBeLessThan', e),
      toBeLessThanOrEqual: e => assert(actual <= e, 'toBeLessThanOrEqual', e),
      toBeCloseTo: (e, digits = 2) => assert(Math.abs(actual - e) < 10 ** -digits / 2, 'toBeCloseTo', e),
      toBeInstanceOf: e => assert(actual instanceof e, 'toBeInstanceOf', e?.name),
      toThrow: () => { throw apiError('not_supported', 'expect(fn).toThrow() is not supported here.', 'Use try/catch.'); },
    };
  }
  function matchersFor(actual, not, timeout) {
    if (actual instanceof Locator || actual?._selector !== undefined && actual?._page) return locatorMatchers(actual, not, timeout);
    if (actual instanceof Page || (actual && actual._listeners && 'url' in actual && actual.keyboard)) return pageMatchers(actual, not, timeout);
    return valueMatchers(actual, not);
  }
  function makeExpect(timeoutDefault) {
    const expect = (actual, message) => {
      const build = not => {
        const matchers = matchersFor(actual, not, timeoutDefault);
        const wrapped = Object.fromEntries(Object.entries(matchers).map(([name, fn]) => [name, async (...args) => {
          try { return await fn(...args); }
          catch (error) { if (message && error?.message) { try { error.message = `${message}\n\n${error.message}`; } catch { /* frozen */ } } throw error; }
        }]));
        return wrapped;
      };
      const positive = build(false);
      return guardMatchers(Object.assign(positive, { not: guardMatchers(build(true)) }));
    };
    expect.soft = expect;
    expect.configure = ({ timeout } = {}) => makeExpect(timeout ?? timeoutDefault);
    expect.poll = (fn, options = {}) => {
      const timeout = options.timeout ?? timeoutDefault;
      const build = not => new Proxy({}, { get: (_t, name) => async (...args) => {
        const deadline = Date.now() + timeout;
        let lastError;
        for (;;) {
          try { const m = valueMatchers(await fn(), not); if (typeof m[name] !== 'function') throw apiError('unknown_method', `expect.poll(...).${String(name)} is not a matcher.`); m[name](...args); return; }
          catch (error) { if (error?.code === 'unknown_method') throw error; lastError = error; }
          if (Date.now() >= deadline) throw lastError;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      } });
      return Object.assign(build(false), { not: build(true) });
    };
    return expect;
  }
  function guardMatchers(matchers) {
    return new Proxy(matchers, {
      get(target, key) {
        if (typeof key !== 'string' || key in target || key === 'then') return Reflect.get(target, key);
        const names = Object.keys(target).filter(n => n !== 'not');
        return () => { const near = closest(key, names); throw apiError('not_supported', `expect(...).${key}() is not supported for this value in BrowserMCP.`, near ? `Did you mean ${near}()? Supported: ${names.join(', ')}.` : `Supported: ${names.join(', ')}.`); };
      },
    });
  }
  const expect = makeExpect(DEFAULT_EXPECT_TIMEOUT);

  // ── user / session ───────────────────────────────────────────────────────────────────────────────────────────────
  const withAwaitHints = (object, label) => Object.fromEntries(Object.entries(object).map(([key, fn]) => [key, (...args) => awaitable(fn(...args), `${label}.${key}`)]));
  const user = withAwaitHints({
    /** The user's own open tabs this session may borrow: [{tabId, url, title, active, …}]. */
    tabs: async (options = {}) => call('userTabs', options),
    /** Borrow one: {tabId} from user.tabs(), or {active:true} for the tab in front, or a unique {url} / {title}. It becomes `page`. */
    claim: async (selector) => { const info = await call('claim', selector ?? {}); const page = pageFor(info); current = page; return page; },
    /** Close without borrowing: tab ids, or {tabId, expect} to close only if url / active / visible / pinned / origin still match. */
    close: async (tabs) => call('closeUserTabs', { tabs }),
  }, 'user');
  const idOf = (page, api) => {
    if (page && typeof page === 'object' && typeof page._id === 'string') return page._id;
    if (typeof page === 'string') return page;
    throw apiError('invalid_args', `${api}: pass a Page.`);
  };
  const session = withAwaitHints({
    /** End the task: pages you opened close, borrowed tabs go back to the user, kept pages stay. */
    finish: async (options = {}) => call('finish', { keep: (options.keep ?? []).map(k => ({ page: idOf(k.page ?? k, 'session.finish keep'), as: k.as ?? 'deliverable' })) }),
    /** Keep a page open for the user ('deliverable') or for your next turn ('handoff') when the session finishes. */
    keep: async (page, as = 'deliverable') => call('keep', { page: idOf(page, 'session.keep'), as }),
    /** Give a page back to the user now (it stays open). */
    release: async (page) => { const id = idOf(page, 'session.release'); await call('release', { page: id }); const p = pages.get(id); if (p) p._closed = true; if (current?._id === id) current = null; },
    /** Tell the user this page needs them: 'auth_required' (login wall, captcha), 'blocked', or 'error_page'. */
    reportIssue: async (page, code, options = {}) => call('reportIssue', { page: idOf(page, 'session.reportIssue'), code, note: options.note }),
    name: async (name) => call('nameSession', { name }),
  }, 'session');

  return {
    /** Bind the per-call globals: `page` is the session's current page at the start of every call. */
    enter(prelude) {
      if (prelude?.timeouts) { actionTimeout = prelude.timeouts.action ?? actionTimeout; navigationTimeout = prelude.timeouts.navigation ?? navigationTimeout; }
      if (prelude?.pages) {
        const open = new Set(prelude.pages.map(p => p.id));
        for (const [id, p] of pages) if (!open.has(id)) { p._closed = true; pages.delete(id); }
        for (const info of prelude.pages) pageFor(info);
      }
      current = prelude?.current ? pageFor(prelude.current) : null;
      return current ?? guard(new Page(null), 'Page', 'page', PAGE_ALTERNATIVES);
    },
    /** After a call, the page that became current (goto on an empty session, newPage, claim, bringToFront). */
    currentId() { return current?._id ?? null; },
    pageFor,
    context, expect, user, session,
    isPage: value => value instanceof Page,
    /** Any object of this API: printed by its toString/toJSON when a call returns it. */
    isApiObject: value => [Page, Frame, Locator, FrameLocator, Keyboard, Mouse, Response, Request, APIRequestContext, APIResponse, Dialog, Download, FileChooser, ConsoleMessage, BrowserContext, CDPSession].some(C => value instanceof C),
    isLocator: value => value instanceof Locator,
  };
}
