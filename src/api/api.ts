/**
 * The object model's entry for one MCP session: the browser it works in. The agent-facing API is built on it
 * (src/api/pw-host.ts and src/mcp/js-playwright.mjs).
 */
import type { Runtime } from '../runtime/runtime.js';
import { Browser } from './browser.js';
import type { SessionContext } from './context.js';

export interface AgentApi {
  browser: Browser;
  session: { id: string };
}

export function createAgentApi(rt: Runtime, sessionId: string): AgentApi {
  const ctx: SessionContext = { rt, sessionId, state: rt.session(sessionId) };
  // One user, one browser. Operations throw browser_unavailable at call time when it isn't connected.
  const browser = new Browser(rt.backend() === 'electron' ? 'embedded' : 'chrome', rt.backend() === 'electron' ? 'electron' : 'extension', ctx);
  return { browser, session: { id: sessionId } };
}
