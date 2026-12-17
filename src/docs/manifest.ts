import { EMBEDDED_DOCS, EMBEDDED_CALLER, EMBEDDED_NOTES } from './embedded.js';
/**
 * Docs-as-interface. A documents manifest (Codex documents.json style) decides which markdown
 * is delivered as server `instructions` and which is attached to tool results on demand.
 * Docs are static files bundled with the server, so disk reads are memoized.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_CAPABILITIES } from './surface.js';

export type DocMode = 'included' | 'model' | 'lookup';
export interface DocEntry {
  name: string;
  mode: DocMode;
  description?: string;
  when?: { backends?: Array<'extension' | 'electron' | 'none'>; capabilities?: string[] };
}
/** `caller: 'remote'`: the session is an agent on another computer (embedded hosts only); its instructions say what that excludes. */
export interface DocContext { backend: 'extension' | 'electron' | 'none'; capabilities: string[]; caller?: 'local' | 'remote' }

export const DOCS_MANIFEST: DocEntry[] = [
  { name: 'instructions', mode: 'included' },
  { name: 'safety', mode: 'included' },
  { name: 'api-reference', mode: 'model', description: 'every supported Playwright member and the BrowserMCP objects (user, session, pending, chrome, webmcp)' },
  { name: 'tabs', mode: 'lookup', description: 'the current page, the user\'s tabs, popups, and finishing' },
  { name: 'errors', mode: 'lookup', description: 'error codes and what to do for each' },
  ...BROWSER_CAPABILITIES.filter((entry) => entry.doc).map((entry): DocEntry => ({ name: entry.doc!, mode: 'model', when: { capabilities: [entry.id] } })),
  { name: 'troubleshooting', mode: 'lookup', description: 'read when the browser connection fails' },
];

let docsDirCache: string | undefined;
function docsDir(): string {
  if (docsDirCache) return docsDirCache;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const c of [path.resolve(here, '../../docs'), path.resolve(here, '../../../docs'), path.resolve(here, '../docs')]) {
    if (fs.existsSync(path.join(c, 'instructions.md'))) { docsDirCache = c; return c; }
  }
  docsDirCache = path.resolve(here, '../../docs');
  return docsDirCache;
}

const docCache = new Map<string, string | null>();
export function readDoc(name: string): string | null {
  if (!DOCS_MANIFEST.some((doc) => doc.name === name)) return null;
  const hit = docCache.get(name);
  if (hit !== undefined) return hit;
  const file = path.join(docsDir(), `${name}.md`);
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  docCache.set(name, text);
  return text;
}

export function readDocForContext(name: string, ctx: DocContext, member?: string): string | null {
  if (!listDocs(ctx).some((entry) => entry.name === name && entry.available)) return null;
  const embedded = ctx.backend === 'electron' && name !== 'instructions' && EMBEDDED_DOCS[name];
  let source = embedded || readDoc(name);
  if (source && ctx.backend === 'electron' && name === 'instructions') source = `${source.trim()}\n\n${EMBEDDED_NOTES.replace('{{caller}}', EMBEDDED_CALLER[ctx.caller ?? 'local'])}`;
  if (!source || name !== 'api-reference' || !member) return source;
  return apiMember(member);
}

let membersCache: Record<string, string> | undefined;
/** One member ("Locator.click", "user.claim") or a whole class ("Locator") of the generated reference (docs/api-members.json). */
function apiMember(member: string): string | null {
  membersCache ??= JSON.parse(fs.readFileSync(path.join(docsDir(), 'api-members.json'), 'utf8')) as Record<string, string>;
  const all = membersCache;
  const key = Object.keys(all).find(k => k.toLowerCase() === member.trim().toLowerCase());
  if (key) return all[key];
  const prefix = `${member.trim()}.`.toLowerCase();
  const inClass = Object.keys(all).filter(k => k.toLowerCase().startsWith(prefix));
  if (inClass.length) return inClass.map(k => all[k]).join('\n\n');
  const name = member.split('.').pop()!.toLowerCase();
  const near = Object.keys(all).filter(k => k.toLowerCase().endsWith(`.${name}`));
  return near.length ? `No member "${member}". Did you mean: ${near.join(', ')}?` : null;
}

export function listDocs(ctx: DocContext): Array<DocEntry & { available: boolean }> {
  return DOCS_MANIFEST.map((d) => ({ ...d, available: applies(d, ctx) }));
}

export function applies(d: DocEntry, ctx: DocContext): boolean {
  if (d.when?.backends && !d.when.backends.includes(ctx.backend)) return false;
  if (d.when?.capabilities && !d.when.capabilities.every((c) => ctx.capabilities.includes(c))) return false;
  return true;
}

/** The `included` docs that apply: what every session needs first. Server instructions start with it, and browser_docs without a topic returns it for clients that do not show server instructions to the model. */
export function quickstart(ctx: DocContext): string {
  return DOCS_MANIFEST.filter((d) => d.mode === 'included' && applies(d, ctx)).map((d) => readDocForContext(d.name, ctx)?.trim()).filter(Boolean).join('\n\n');
}

const instructionsCache = new Map<string, string>();
/** Concatenate all `included` docs that apply → MCP server instructions (memoized per context). */
export function buildInstructions(ctx: DocContext): string {
  const key = `${ctx.backend}|${ctx.caller ?? 'local'}|${[...ctx.capabilities].sort().join(',')}`;
  const cached = instructionsCache.get(key);
  if (cached !== undefined) return cached;
  const parts = [quickstart(ctx)];
  const lookups = DOCS_MANIFEST.filter((d) => d.mode === 'lookup' && applies(d, ctx)).map((d) => `- \`${d.name}\`: ${d.description ?? ''}`);
  if (lookups.length) parts.push(`## More (browser_docs {topic})\n${lookups.join('\n')}\n- \`api\`: every supported member and its signature`);
  const out = parts.join('\n\n');
  instructionsCache.set(key, out);
  return out;
}
