/**
 * What a remote session (an agent on another computer) may ask the browser to do: work in web pages, nothing that
 * reaches this computer. Every browser effect is a backend command, so this is checked once, at the command
 * boundary, whatever API or tool the call came through. Allow-list: a command added later is refused until it is
 * listed here.
 */
import { ActionError } from '../api/errors.js';
import type { Command } from '../protocol.js';
import type { PendingKind } from './pending.js';
import type { TargetKind } from '../shared/api-contract.js';

const ALLOWED: ReadonlySet<Command['action']> = new Set<Command['action']>([
  // page work
  'exec', 'act', 'screenshot', 'frames', 'dialog', 'history', 'navigate', 'network-capture-start', 'network-capture-read', 'cdp', 'secrets',
  // tabs of this session's scope
  'tabs', 'user-tabs', 'claim', 'close-user-tabs', 'mark', 'session-name', 'session-finalize',
  // what the browser waits on (filtered by kind below)
  'pending-list', 'pending-resolve',
  // the session's own subscriptions (none can be created: stream-watch is refused)
  'stream-read', 'stream-close', 'streams-reset',
  'cursor', 'visibility', 'ping',
]);

/** Decisions a remote agent may take for the user: page dialogs and HTTP logins. Devices, permissions, installs, files, certificates and external apps stay with the user. */
export const REMOTE_PENDING_KINDS: ReadonlySet<PendingKind> = new Set<PendingKind>(['js_dialog', 'http_auth']);

/**
 * Page-level CDP a remote session may send: input, emulation, page reads and the page's own script world.
 * Not: files into inputs, cookies, downloads, navigation outside the URL check, request interception, or other targets.
 */
const CDP_DOMAINS = new Set(['Input', 'Emulation', 'Accessibility', 'CSS', 'DOMSnapshot', 'Runtime', 'Overlay', 'Animation', 'LayerTree', 'Performance', 'Log', 'DOMDebugger', 'Debugger', 'HeapProfiler', 'Profiler']);
const CDP_METHODS = new Set([
  'DOM.getDocument', 'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.describeNode', 'DOM.getBoxModel', 'DOM.getOuterHTML', 'DOM.resolveNode', 'DOM.requestNode', 'DOM.getNodeForLocation', 'DOM.scrollIntoViewIfNeeded', 'DOM.focus', 'DOM.enable', 'DOM.disable', 'DOM.getContentQuads', 'DOM.getAttributes', 'DOM.setAttributeValue', 'DOM.removeAttribute', 'DOM.setOuterHTML', 'DOM.getFlattenedDocument', 'DOM.pushNodesByBackendIdsToFrontend', 'DOM.getFrameOwner',
  'Page.getLayoutMetrics', 'Page.captureScreenshot', 'Page.getFrameTree', 'Page.getNavigationHistory', 'Page.printToPDF', 'Page.getResourceTree', 'Page.getResourceContent', 'Page.bringToFront', 'Page.enable', 'Page.disable', 'Page.reload', 'Page.stopLoading', 'Page.handleJavaScriptDialog',
  'Network.getResponseBody', 'Network.getRequestPostData', 'Network.enable', 'Network.disable',
]);

export function isWebUrl(url: string | undefined): boolean {
  if (!url) return false;
  if (url === 'about:blank') return true;
  return /^(https?:\/\/|data:text\/html)/i.test(url);
}

const refuse = (what: string, hint = 'A remote session works in web pages only; ask the user to do this on their computer.'): never => {
  throw new ActionError('not_available_remotely', `${what} is not available to a remote session.`, hint);
};

/** Throws for a command a remote session may not send; returns for one it may (targets are checked separately). */
export function checkRemoteCommand(action: Command['action'], params: Partial<Command>): void {
  if (!ALLOWED.has(action)) refuse(remoteLabel(action));
  if (action === 'navigate' && !isWebUrl(params.url)) refuse(`Opening ${JSON.stringify(params.url ?? '')}`, 'Only http(s) addresses (and about:blank) can be opened.');
  if (action === 'tabs' && params.op === 'new' && params.url !== undefined && !isWebUrl(params.url)) refuse(`Opening ${JSON.stringify(params.url)}`, 'Only http(s) addresses (and about:blank) can be opened.');
  if (action === 'act' && (params.act?.kind === 'upload' || params.act?.files !== undefined)) refuse('Uploading files from this computer');
  if (action === 'cdp') {
    const method = params.cdpMethod ?? '';
    if (!CDP_METHODS.has(method) && !CDP_DOMAINS.has(method.split('.')[0])) refuse(`CDP ${method || '(no method)'}`, 'Page CDP is limited to input, emulation, page reads and the page script world.');
  }
}

function remoteLabel(action: Command['action']): string {
  switch (action) {
    case 'cookies': return 'Reading cookies';
    case 'chrome-call': case 'chrome-describe': return 'browser.chrome (browser-level APIs)';
    case 'stream-watch': return 'Subscribing to browser events';
    case 'extension-logs': return 'Extension logs';
    case 'wait-download': return 'Downloads';
    default: return `The ${action} command`;
  }
}

/** A target a remote session may use: a web page, not an extension surface or an internal or local page. */
export function isRemoteTarget(page: { kind: TargetKind; url?: string; contents?: { isDestroyed(): boolean; getURL(): string } }): boolean {
  if (page.kind.startsWith('extension_')) return false;
  const url = page.contents && !page.contents.isDestroyed() ? page.contents.getURL() || page.url : page.url;
  return !url || isWebUrl(url);
}

export function checkRemoteTarget(page: Parameters<typeof isRemoteTarget>[0]): void {
  if (!isRemoteTarget(page)) refuse('This tab (an extension, internal or local page)', 'Use a tab showing an http(s) page.');
}
