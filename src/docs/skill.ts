/**
 * The same docs as an Agent Skill, served through the MCP Skills extension (SEP-2640, `io.modelcontextprotocol/skills`).
 * Clients that support it list the skill by name and description and load SKILL.md (the guide) when the
 * model or user picks it; topics are files under references/. Clients without it keep using server
 * instructions and browser_docs, which read the same files, so the two never disagree.
 */
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from '@modelcontextprotocol/server/ext/skills';
import { guide, readDocForContext, topics as docTopics, type DocContext } from './manifest.js';

export const SKILL_NAME = 'browser';
const BASE = 'skill://';
const SKILL_MD = `${BASE}${SKILL_NAME}/SKILL.md`;
const DESCRIPTION = 'Guide to BrowserMCP, which drives the user\'s real, logged-in browser with Playwright code in browser_run_code: borrowing the user\'s tabs, finishing, the Changes after each call, dialogs, popups, long lists and errors. Use it before the first BrowserMCP call, and when a call fails in a way Playwright would not.';

const topicFile = (name: string): string => `references/${name}.md`;

/** The skill's files for one context, keyed by path under the skill folder. Only docs that apply are included. */
export function skillFiles(ctx: DocContext): Record<string, string> {
  const topics = docTopics(ctx);
  const files: Record<string, string> = {};
  for (const d of topics) {
    const body = readDocForContext(d.name, ctx);
    if (body) files[topicFile(d.name)] = body;
  }
  const refs = topics.filter((d) => files[topicFile(d.name)]).map((d) => `- [${d.name === 'api-reference' ? 'API reference' : d.name}](${topicFile(d.name)})${d.description ? `: ${d.description}` : ''}`);
  files['SKILL.md'] = `---\nname: ${SKILL_NAME}\ndescription: ${JSON.stringify(DESCRIPTION)}\n---\n\n${guide(ctx)}\n\n## References\n\nRead one when the task needs it:\n\n${refs.join('\n')}\n`;
  return files;
}

const contextKey = (ctx: DocContext): string => `${ctx.backend}|${ctx.caller ?? 'local'}|${[...ctx.capabilities].sort().join(',')}`;
const entries = new Map<string, { files: Record<string, string>; entry: Promise<Skill> }>();
function current(ctx: DocContext): { files: Record<string, string>; entry: Promise<Skill> } {
  const key = contextKey(ctx);
  let hit = entries.get(key);
  if (!hit) {
    const files = skillFiles(ctx);
    hit = { files, entry: skillEntry(SKILL_NAME, files, { baseUri: BASE }) };
    entries.set(key, hit);
  }
  return hit;
}

/** The skill's source: files follow the session's context (backend, capabilities, local or remote caller) at each request. */
export function browserSkillSource(ctx: () => DocContext): SkillSource {
  return {
    list: async () => ({ skills: [await current(ctx()).entry] }),
    get: async (uri) => (uri === SKILL_MD ? current(ctx()).entry : undefined),
    read: async (uri) => {
      if (!uri.startsWith(`${BASE}${SKILL_NAME}/`)) return undefined;
      const text = current(ctx()).files[uri.slice(`${BASE}${SKILL_NAME}/`.length)];
      return text === undefined ? undefined : { text, mimeType: 'text/markdown' };
    },
  };
}

/** The MCP Skills extension over a source. The files change only with a new version or the session's context: clients may reuse them for a few minutes. */
export function skillsExtension(source: SkillSource): SkillsExtension {
  return new SkillsExtension({ source, baseUri: BASE, cacheHint: { ttlMs: 300_000, cacheScope: 'private' } });
}

export const browserSkills = (ctx: () => DocContext): SkillsExtension => skillsExtension(browserSkillSource(ctx));
