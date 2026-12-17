import type { Session, WebContents } from 'electron';
import { targetMetadata, type PageRegistry, type PageScope, type ReadyPage, type RegisteredPage } from './registry.js';
import { ActionError } from '../api/errors.js';

/** What a host method can do for the calling session besides reading its scope. */
export interface HostMethodContext {
  /** Public createSession() id of the calling session. */
  sessionId: string;
  /** Move the calling session to another workspace/profile (see createSession().setScope): its tabs are released. */
  setScope(scope: PageScope): { changed: boolean; released: string[] };
}
/**
 * A browser capability the host implements, called by the model as browser.chrome.call(name, args).
 * Use Chrome's own name and argument order when Chrome has the API (management.getAll, downloads.search,
 * bookmarks.create); otherwise a host prefix (kaze.spaces.list). Return `{ page: handle }` (plus any
 * other fields) for a target the call opened: it is claimed into the session and reported as { tab, tabId, ... }.
 */
export interface HostMethod {
  /** Positional argument names; a trailing `?` marks an optional one. */
  args: string[];
  description: string;
  call(scope: PageScope, args: unknown[], ctx: HostMethodContext): Promise<unknown> | unknown;
}

export interface ChromeHost {
  registry: PageRegistry;
  methods?: Record<string, HostMethod>;
  context?(session: string): HostMethodContext;
  create(session: string, url?: string): Promise<RegisteredPage>;
  close(session: string, page: string): Promise<void>;
  /** Cookie store of a page's own session, or the host default for this session when page is omitted. */
  profile(session: string, page?: RegisteredPage): Session['cookies'];
  activate?(page: RegisteredPage): Promise<void>;
  /** Navigate a page with its debugger attached first, so what the navigation loads shows in page.requests(). */
  navigate(page: ReadyPage, run: (contents: WebContents) => unknown): Promise<void>;
}

const methods: Record<string, { args: string[]; description: string }> = {
  'tabs.query': { args: ['queryInfo?'], description: 'Registered tabs visible to this workspace/profile/session only. Supports active, pinned, title, and URL patterns.' },
  'tabs.get': { args: ['tabId'], description: 'Get a registered visible tab.' },
  'tabs.create': { args: ['createProperties'], description: 'Ask the host to create an agent-owned tab in this profile.' },
  'tabs.update': { args: ['tabId', 'updateProperties'], description: 'Navigate or activate a registered tab; claims it for this session.' },
  'tabs.remove': { args: ['tabIdOrIds'], description: 'Close registered tabs after checking access for every target.' },
  'tabs.reload': { args: ['tabId'], description: 'Reload a registered tab owned or claimed by this session.' },
  'cookies.getAll': { args: ['details?'], description: 'Read cookies. details.tabId reads that tab\'s profile; without it, the host\'s default profile for this session.' },
  'cookies.get': { args: ['details'], description: 'Read a named cookie for a URL. details.tabId picks that tab\'s profile.' },
  'cookies.set': { args: ['details'], description: 'Write a cookie using Electron cookies semantics. details.tabId picks that tab\'s profile.' },
  'cookies.remove': { args: ['details'], description: 'Remove a named cookie for a URL. details.tabId picks that tab\'s profile.' },
};

function object(value: unknown): Record<string, any> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ActionError('invalid_args', 'Expected an argument object');
  return value as Record<string, any>;
}
function only(value: Record<string, any>, keys: string[]): void {
  const unsupported = Object.keys(value).filter(key => !keys.includes(key));
  if (unsupported.length) throw new ActionError('capability_unavailable', `Unsupported Electron Chrome API options: ${unsupported.join(', ')}`);
}
function urlPattern(pattern: string, url: string): boolean {
  if (pattern === '<all_urls>') return /^(https?|file|ftp):/.test(url);
  return new RegExp('^' + pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(url);
}

/** Chrome-shaped API with explicit Electron semantics; unsupported methods never fake success. */
export class ElectronChrome {
  private readonly hostMethods: Record<string, HostMethod>;
  constructor(private readonly host: ChromeHost) {
    this.hostMethods = { ...(host.methods ?? {}) };
    for (const [name, method] of Object.entries(this.hostMethods)) {
      if (Object.hasOwn(methods, name)) throw new ActionError('host_contract_violation', `Host method ${name} would replace a built-in Chrome API method`);
      if (!/^[A-Za-z]\w*(?:\.[A-Za-z]\w*)+$/.test(name)) throw new ActionError('host_contract_violation', `Host method name ${JSON.stringify(name)} must be dotted, e.g. management.getAll`);
      if (!method || typeof method.call !== 'function' || !Array.isArray(method.args) || method.args.some(arg => typeof arg !== 'string') || typeof method.description !== 'string') {
        throw new ActionError('host_contract_violation', `Host method ${name} needs { args: string[], description: string, call() }`);
      }
    }
  }
  /** Every method this browser implements, so a model can see what exists before calling. */
  members(): Array<{ member: string; args: string[]; description: string }> {
    return [...Object.entries(methods), ...Object.entries(this.hostMethods)].map(([member, { args, description }]) => ({ member, args, description })).sort((a, b) => a.member.localeCompare(b.member));
  }
  describe(member: string) {
    if (member === '*') return { backend: 'electron', members: this.members() };
    const found = methods[member] ?? this.hostMethods[member];
    if (!found) {
      const namespace = member.split('.')[0];
      const related = this.members().filter(item => item.member.startsWith(`${namespace}.`)).map(item => item.member);
      return { member, available: false, backend: 'electron', description: 'Not implemented by this browser.', ...(related.length ? { related } : { implemented: this.members().map(item => item.member) }) };
    }
    return { member, available: true, backend: 'electron', args: found.args, description: found.description };
  }
  private async callHost(session: string, method: string, args: unknown[]): Promise<unknown> {
    const spec = this.hostMethods[method];
    const required = spec.args.filter(arg => !arg.endsWith('?')).length;
    if (args.length < required || args.length > spec.args.length) throw new ActionError('invalid_args', `${method}(${spec.args.join(', ')}) takes ${required === spec.args.length ? required : `${required}–${spec.args.length}`} arguments; received ${args.length}`, 'Pass positional arguments as an array: browser.chrome.call(method, [arg1, arg2]).');
    const scope = { ...this.host.registry.scope(session) };
    const ctx = this.host.context?.(session) ?? { sessionId: session.replace(/^mcp:/, ''), setScope: () => { throw new ActionError('capability_unavailable', 'This host cannot move sessions'); } };
    let result: unknown;
    try { result = await spec.call(scope, args, ctx); }
    catch (error) {
      if (error instanceof ActionError) throw error;
      throw new ActionError('chrome_api_error', `${method}: ${error instanceof Error ? error.message : String(error)}`, undefined, { method });
    }
    return this.claimOpened(session, result);
  }
  /** `{ page: handle }` from a host method becomes a target already in this session. */
  private claimOpened(session: string, result: unknown): unknown {
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof (result as { page?: unknown }).page !== 'string') return result;
    const { page: handle, ...rest } = result as { page: string } & Record<string, unknown>;
    const page = this.host.registry.claim(session, handle);
    return { ...rest, tab: page.id, tabId: page.tabId, url: page.url, title: page.title, ...targetMetadata(page) };
  }
  private tab(session: string, id: unknown): RegisteredPage {
    if (!Number.isSafeInteger(id)) throw new ActionError('invalid_args', 'A numeric tabId is required');
    const page = this.host.registry.visible(session).find(page => page.tabId === id);
    if (!page) throw new ActionError('page_unavailable', 'Tab is not registered or accessible to this session');
    return page;
  }
  private snapshot(page: RegisteredPage) {
    return { id: page.tabId, url: page.url, title: page.title, active: page.active, pinned: page.pinned, status: page.lifecycle !== 'ready' || page.contents?.isLoading() ? 'loading' : 'complete', windowId: -1 };
  }
  async call(session: string, method: string, args: unknown[] = []): Promise<unknown> {
    this.host.registry.scope(session);
    if (Object.hasOwn(this.hostMethods, method)) {
      if (!Array.isArray(args)) throw new ActionError('invalid_args', 'Chrome args must be an array of positional arguments');
      return this.callHost(session, method, args);
    }
    if (!Object.hasOwn(methods, method)) {
      const namespace = method.split('.')[0];
      const related = this.members().filter(item => item.member.startsWith(`${namespace}.`)).map(item => item.member);
      throw new ActionError('capability_unavailable', `Chrome API ${method} is not implemented by this browser`, related.length ? `Implemented in ${namespace}: ${related.join(', ')}.` : 'browser.chrome.describe("*") lists every implemented method.', { method });
    }
    if (!Array.isArray(args) || args.length > methods[method].args.length) throw new ActionError('invalid_args', 'Invalid positional arguments');
    if (method === 'tabs.query') {
      const query = object(args[0]); only(query, ['active', 'pinned', 'title', 'url']);
      const urls = query.url === undefined ? [] : Array.isArray(query.url) ? query.url : [query.url];
      if (urls.some((url: unknown) => typeof url !== 'string')) throw new ActionError('invalid_args', 'URL patterns must be strings');
      return this.host.registry.visible(session).map(page => this.snapshot(page)).filter(tab =>
        (query.active === undefined || tab.active === query.active) &&
        (query.pinned === undefined || tab.pinned === query.pinned) &&
        (query.title === undefined || urlPattern(query.title, tab.title)) &&
        (!urls.length || urls.some((url: string) => urlPattern(url, tab.url))));
    }
    if (method === 'tabs.create') {
      const props = object(args[0]); only(props, ['url', 'active']);
      if (props.active && !this.host.activate) throw new ActionError('capability_unavailable', 'The host does not provide tab activation');
      const page = await this.host.create(session, props.url);
      if (props.active) await this.host.activate!(page);
      return this.snapshot(page);
    }
    if (method === 'tabs.remove') {
      const ids = Array.isArray(args[0]) ? args[0] : [args[0]];
      const pages = ids.map(id => this.tab(session, id));
      for (const page of pages) await this.host.close(session, page.id);
      return undefined;
    }
    if (method.startsWith('tabs.')) {
      const page = this.tab(session, args[0]);
      if (method === 'tabs.get') return this.snapshot(page);
      const props = object(args[1]); only(props, ['url', 'active']);
      if (props.active && !this.host.activate) throw new ActionError('capability_unavailable', 'The host does not provide tab activation');
      if (props.url !== undefined && (typeof props.url !== 'string' || !/^https?:\/\//i.test(props.url))) throw new ActionError('invalid_url', 'Only HTTP(S) navigation is supported');
      const ready = await this.host.registry.acquire(session, page.id);
      if (method === 'tabs.reload') { await this.host.navigate(ready, contents => contents.reload()); return undefined; }
      if (props.url !== undefined) await this.host.navigate(ready, contents => contents.loadURL(props.url as string));
      if (props.active) await this.host.activate!(page);
      return this.snapshot(page);
    }
    const { tabId, ...details } = object(args[0]);
    const cookies = this.host.profile(session, tabId === undefined ? undefined : this.tab(session, tabId));
    if (method === 'cookies.getAll') {
      only(details, ['url', 'name', 'domain', 'path', 'secure', 'session']);
      return cookies.get(details);
    }
    if (method === 'cookies.set') {
      only(details, ['url', 'name', 'value', 'domain', 'path', 'secure', 'httpOnly', 'expirationDate', 'sameSite']);
      if (typeof details.url !== 'string') throw new ActionError('invalid_args', 'cookies.set requires url');
      const sameSite = { no_restriction: 'no_restriction', lax: 'lax', strict: 'strict', unspecified: 'unspecified' }[details.sameSite as string];
      if (details.sameSite !== undefined && !sameSite) throw new ActionError('invalid_args', 'Unsupported sameSite value');
      await cookies.set(details as Electron.CookiesSetDetails);
      return (await cookies.get({ url: details.url, name: details.name }))[0] ?? null;
    }
    only(details, ['url', 'name']);
    if (typeof details.url !== 'string' || typeof details.name !== 'string') throw new ActionError('invalid_args', 'Cookie URL and name are required');
    const cookie = (await cookies.get(details))[0];
    if (method === 'cookies.get') return cookie ?? null;
    if (!cookie) return null;
    await cookies.remove(details.url, details.name);
    return { url: details.url, name: details.name };
  }
}
