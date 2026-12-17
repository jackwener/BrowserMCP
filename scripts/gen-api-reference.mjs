// Generate the model-facing API reference from code, never by hand (hand-written copies drift):
// - which Playwright members exist: the classes in src/mcp/js-playwright.mjs;
// - their signatures and descriptions: Playwright's own types (playwright-core/types/types.d.ts);
// - BrowserMCP's own objects: src/mcp/agent-objects.d.ts.
// Output: docs/api-reference.md (the overview) and docs/api-members.json (one entry per member, for browser_docs).
import ts from 'typescript';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const typesFile = resolve(dirname(require.resolve('playwright-core/package.json')), 'types/types.d.ts');
const { version } = require('playwright-core/package.json');

// ── what the facade implements, per class ──
const facade = readFileSync(resolve(root, 'src/mcp/js-playwright.mjs'), 'utf8');
const implemented = new Map();
for (const match of facade.matchAll(/\n {2}class (\w+) \{\n([\s\S]*?)\n {2}\}(?=\n)/g)) {
  const names = new Set();
  for (const m of match[2].matchAll(/^ {4}(?:async |get |static )?([a-zA-Z$][\w$]*)\s*\(/gm)) if (!['constructor', 'toString', 'toJSON'].includes(m[1])) names.add(m[1]);
  for (const m of match[2].matchAll(/^ {6}this\.(keyboard|mouse|request) = /gm)) names.add(m[1]);
  implemented.set(match[1], names);
}
const PLAYWRIGHT_CLASSES = ['Page', 'Frame', 'Locator', 'FrameLocator', 'BrowserContext', 'Keyboard', 'Mouse', 'Response', 'Request', 'APIRequestContext', 'APIResponse', 'Dialog', 'Download', 'FileChooser', 'ConsoleMessage'];
for (const cls of PLAYWRIGHT_CLASSES) if (!implemented.has(cls)) throw new Error(`js-playwright.mjs has no class ${cls}`);

// ── Playwright's declarations ──
const program = ts.createProgram([typesFile], { target: ts.ScriptTarget.ES2022, skipLibCheck: true, noEmit: true, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'] });
const checker = program.getTypeChecker();
const source = program.getSourceFile(typesFile);
const interfaces = new Map();
ts.forEachChild(source, function visit(node) {
  if (ts.isInterfaceDeclaration(node) && PLAYWRIGHT_CLASSES.includes(node.name.text)) interfaces.set(node.name.text, node);
  if (ts.isModuleDeclaration(node) && node.body) ts.forEachChild(node.body, visit);
});
const FLAGS = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;
const firstSentences = (text, max = 260) => {
  const flat = text.replace(/\*\*NOTE\*\*[^\n]*\n?/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/```[\s\S]*?```/g, '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const end = cut.lastIndexOf('. ');
  return (end > 80 ? cut.slice(0, end + 1) : `${cut}…`);
};
const members = {};
const overview = [];
const skipped = {};
for (const cls of PLAYWRIGHT_CLASSES) {
  const node = interfaces.get(cls);
  if (!node) throw new Error(`Playwright type ${cls} not found`);
  const type = checker.getTypeAtLocation(node);
  const have = implemented.get(cls);
  const listed = [];
  for (const name of [...have].sort()) {
    const symbol = type.getProperty(name);
    if (!symbol) { // ours, not Playwright's (getByRef)
      listed.push(`${name}*`);
      continue;
    }
    const decl = symbol.valueDeclaration ?? symbol.declarations?.[0];
    const t = checker.getTypeOfSymbolAtLocation(symbol, decl ?? node);
    const sigs = t.getCallSignatures();
    const lines = sigs.length
      ? sigs.map(s => `${name}${checker.signatureToString(s, undefined, FLAGS)}`)
      : [`${name}: ${checker.typeToString(t, undefined, FLAGS)}`];
    const doc = firstSentences(ts.displayPartsToString(symbol.getDocumentationComment(checker)));
    members[`${cls}.${name}`] = `${lines.join('\n')}${doc ? `\n// ${doc}` : ''}`;
    listed.push(name);
  }
  skipped[cls] = (type.getProperties().map(p => p.getName()).filter(n => !have.has(n) && !/^(on|once|off|addListener|removeListener|prependListener)$/.test(n)));
  overview.push(`- **${cls}**: ${listed.join(', ')}`);
}

// ── BrowserMCP's own objects ──
const ours = readFileSync(resolve(root, 'src/mcp/agent-objects.d.ts'), 'utf8').replace(/^\/\*\*[\s\S]*?\*\/\n\n/, '');
const oursProgram = ts.createSourceFile('agent-objects.d.ts', ours, ts.ScriptTarget.ES2022, true);
ts.forEachChild(oursProgram, node => {
  if (!ts.isInterfaceDeclaration(node)) return;
  const owner = { User: 'user', Session: 'session', Pending: 'pending', Chrome: 'chrome', WebMCP: 'webmcp' }[node.name.text] ?? node.name.text;
  members[owner] = node.getFullText(oursProgram).trim();
  for (const member of node.members) if (member.name) members[`${owner}.${member.name.getText(oursProgram)}`] = member.getFullText(oursProgram).trim().replace(/^\s+/gm, '');
});

const md = `## API reference (generated from code — do not edit)

\`browser_run_code\` binds Playwright's \`page\`, \`context\` and \`expect\`, with the members below (names, parameters, defaults and results as in Playwright ${version}; \`*\` marks a BrowserMCP addition). A Playwright member that is not listed fails with \`not_supported\`. For one member's signature: browser_docs {topic:"api", member:"Locator.click"}; for a class: member:"Locator".

${overview.join('\n')}

Differences from Playwright:
- \`page\` is the session's current page at the start of each call; \`await page.goto(url)\` opens a tab when the session has none. \`context.pages()\` lists this session's pages.
- Element handles (\`$\`, \`elementHandle\`, \`evaluateHandle\`) and request interception (\`route\`) do not exist; use locators and \`page.requests()\`.
- \`page.request\` sends requests from inside the page: it carries the page's cookies and follows its same-origin rules.
- Page listeners (\`page.on\`) run for 'dialog' and 'filechooser'; for other events use \`page.waitForEvent(event)\` started before the action.
- \`page.screenshot()\` returns the bytes and also shows the image in the result.
- Action timeout defaults to 5000 ms, navigation to 15000 ms (\`page.setDefaultTimeout\`). A locator that matches nothing on a page that has stopped changing fails after about 2 s, unless you pass a timeout.
- \`page.getByRef('e12')\` (or \`page.locator('aria-ref=e12')\`) targets the element a snapshot line \`[ref=e12]\` names.

BrowserMCP objects:

\`\`\`ts
${ours.replace(/\ndeclare const[\s\S]*$/, '').trim()}

declare const user: User;        // the user's own tabs
declare const session: Session;  // this agent session
declare const pending: Pending;  // embedded browser only
declare const chrome: Chrome;
declare const webmcp: WebMCP;
\`\`\`
`;
writeFileSync(resolve(root, 'docs/api-reference.md'), md);
writeFileSync(resolve(root, 'docs/api-members.json'), `${JSON.stringify(members, null, 0)}\n`);
console.log(`api reference → docs/api-reference.md (${md.length} chars), docs/api-members.json (${Object.keys(members).length} members)`);
