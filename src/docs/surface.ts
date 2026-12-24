/** Runtime capability catalog shared by browser discovery and model-facing API projection. */
import type { BrowserFeature } from '../protocol.js';

export const BROWSER_CAPABILITIES: Array<{ id: BrowserFeature; description: string; doc?: string }> = [
  { id: 'pending', description: 'What the browser waits on a decision for: pending.list() / pending.resolve(id, answer).', doc: 'capabilities/pending' },
  { id: 'chrome-api', description: 'chrome.* extension APIs: tabs, groups, windows, bookmarks, history, downloads, cookies.', doc: 'capabilities/chrome' },
  { id: 'cdp', description: 'Chrome DevTools Protocol for one page: context.newCDPSession(page).', doc: 'capabilities/cdp' },
  { id: 'webmcp', description: 'Tools a page registers itself: webmcp.list(page) / webmcp.call(page, name, input).', doc: 'capabilities/webmcp' },
];
