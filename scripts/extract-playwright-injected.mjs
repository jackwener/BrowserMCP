// Vendor Playwright's injected script (Apache-2.0) from playwright-core's bundle.
// The page-side engine browsermcp relies on: selector engines (role/text/label/testid/css/xpath),
// element states, fill/select helpers, hit-target checks, selector generation and aria snapshots.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const pkg = require('playwright-core/package.json');
const bundle = readFileSync(resolve(dirname(require.resolve('playwright-core/package.json')), 'lib/coreBundle.js'), 'utf8');
const marker = "packages/playwright-core/src/generated/injectedScriptSource.ts";
const at = bundle.indexOf(marker);
if (at < 0) throw new Error('injectedScriptSource marker not found');
const assign = bundle.indexOf("source4 = '", at);
const start = assign + 'source4 = '.length;
let i = start + 1;
while (i < bundle.length) { if (bundle[i] === '\\') { i += 2; continue; } if (bundle[i] === "'") break; i++; }
const literal = bundle.slice(start, i + 1);
const vendored = new Function('return ' + literal)();

// Agent snapshots (mode:"ai") describe what a person can see. Playwright counts opacity:0 as visible, so a
// pre-rendered "Payment successful" banner shows up as page content and agents report success that never happened.
// Content under a fully transparent element is left out; a transparent control stays, because a click still lands
// on it (styled checkboxes, file pickers and selects keep a transparent native control on top).
function patch(text, anchor, replacement) {
  if (text.split(anchor).length !== 2) throw new Error(`Playwright injected source changed; patch anchor not found exactly once:\n${anchor}`);
  return text.replace(anchor, () => replacement);
}
let source = patch(vendored,
  'function generateAriaTree(rootElement, publicOptions) {\n  const options = toInternalOptions(publicOptions);\n',
  `var browsermcpTransparent;
function browsermcpIsTransparent(element) {
  let known = browsermcpTransparent.get(element);
  if (known === undefined) {
    const style = getElementComputedStyle(element);
    const parent = parentElementOrShadowHost(element);
    known = (style != null && style.opacity === "0") || (parent ? browsermcpIsTransparent(parent) : false);
    browsermcpTransparent.set(element, known);
  }
  return known;
}
// A closed <details> shows only its <summary>; the rest has no box on screen but stays in the DOM and AX tree.
function browsermcpInClosedDetails(node) {
  let child = node;
  for (let parent = node.parentNode; parent; child = parent, parent = parent.parentNode || parent.host || null) {
    if (parent.nodeName === "DETAILS" && !parent.open && child.nodeName !== "SUMMARY") return true;
  }
  return false;
}
function browsermcpIsControl(element) {
  const tag = element.nodeName;
  if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || (tag === "INPUT" && element.type !== "hidden")) return true;
  if (tag === "A" && element.hasAttribute("href")) return true;
  if (element.isContentEditable) return true;
  return ["button", "link", "checkbox", "radio", "switch", "textbox", "searchbox", "combobox", "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "slider", "spinbutton", "tab", "treeitem"].includes(element.getAttribute("role") || "");
}
function generateAriaTree(rootElement, publicOptions) {
  const options = toInternalOptions(publicOptions);
  browsermcpTransparent = new Map();
`);
source = patch(source,
  '    if (options.visibility === "ariaAndVisible")\n      visible = isElementVisibleForAria && isElementVisible(element);\n',
  '    if (options.visibility === "ariaAndVisible")\n      visible = isElementVisibleForAria && isElementVisible(element);\n' +
  '    if (visible && options.visibility === "ariaOrVisible" && ((browsermcpIsTransparent(element) && !browsermcpIsControl(element)) || browsermcpInClosedDetails(element)))\n      visible = false;\n');
source = patch(source,
  '    if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {\n      if (!parentElementVisible)\n        return;\n',
  '    if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {\n      if (!parentElementVisible || (options.visibility === "ariaOrVisible" && browsermcpInClosedDetails(node)))\n        return;\n');

// An empty field in a record (a salary slot left blank for logged-out viewers, a "--" placeholder cleared by script)
// has no text, so ai mode drops it, and "this page has no such field" becomes indistinguishable from "the value is
// withheld". An empty text-level leaf that collapsed to no box (a painted icon or rule is decoration), carries an id or
// class and sits beside text keeps a node and a ref; browsermcp's page module labels it [empty] with the identifier that names it.
source = patch(source,
  'function generateAriaTree(rootElement, publicOptions) {\n',
  `var browsermcpSlotTags = new Set(["P", "SPAN", "DIV", "DD", "TD", "EM", "STRONG", "B", "SMALL", "LABEL", "TIME", "DATA", "OUTPUT"]);
function browsermcpIsEmptySlot(element, ariaNode) {
  if (ariaNode.name || !browsermcpSlotTags.has(element.nodeName) || element.children.length) return false;
  if (!(element.id || (element.getAttribute("class") || "").trim())) return false;
  if (!ariaNode.children.every((child) => typeof child === "string" && !child.trim())) return false;
  // An empty element that still paints a box is a decoration (an icon, a separator), not a missing value.
  const box = element.getBoundingClientRect();
  if (box.width > 0 && box.height > 0) return false;
  const parent = element.parentElement;
  return !!parent && [...parent.children].some((sibling) => sibling !== element && !!(sibling.textContent || "").trim());
}
function generateAriaTree(rootElement, publicOptions) {
`);
source = patch(source,
  '    processElement(childAriaNode || ariaNode, element, ariaChildren, visible);\n',
  `    processElement(childAriaNode || ariaNode, element, ariaChildren, visible);
    if (childAriaNode && visible && options.refs === "interactable" && browsermcpIsEmptySlot(element, childAriaNode)) {
      if (!childAriaNode.ref) {
        computeAriaRef(childAriaNode, { ...options, refs: "all" });
        snapshot.info.set(childAriaNode.ref, { element, nameFromContentRefs: [] });
        snapshot.refs.set(element, childAriaNode.ref);
      }
      childAriaNode.browsermcpEmptySlot = true;
    }
`);
source = patch(source,
  '    if (!node.children.length && isClickTargetRoot(node, ctx))\n      return;\n',
  '    if (node.browsermcpEmptySlot)\n      return;\n    if (!node.children.length && isClickTargetRoot(node, ctx))\n      return;\n');
// Also emit the source as a module both the host (tsc) and the extension (esbuild) import.
writeFileSync('src/shared/injected-source.ts', `// GENERATED by scripts/extract-playwright-injected.mjs — do not edit.\n// Playwright injected script, Apache-2.0 (https://github.com/microsoft/playwright), from playwright-core ${pkg.version}; patched there for agent snapshots (transparent content, closed <details>, empty fields).\nexport const INJECTED_SOURCE: string = ${JSON.stringify(source)};\nexport const INJECTED_VERSION = ${JSON.stringify(pkg.version)};\n`);
console.log('wrote src/shared/injected-source.ts');

// The agent-facing `page`/`locator` API builds selectors exactly as Playwright's client does: vendor its isomorphic
// locator modules (selector builders, parser, locator printer) from the same, unpatched injected bundle.
const ISOMORPHIC = ['stringUtils', 'cssTokenizer', 'cssParser', 'selectorParser', 'locatorGenerators', 'locatorUtils'];
const sections = vendored.split(/\n(?=\/\/ packages\/)/);
const picked = ISOMORPHIC.map(name => {
  const found = sections.filter(s => s.startsWith(`// packages/isomorphic/${name}.ts`));
  if (found.length !== 1) throw new Error(`Playwright isomorphic module ${name} not found exactly once`);
  return found[0];
});
const LOCATOR_EXPORTS = ['getByRoleSelector', 'getByTextSelector', 'getByLabelSelector', 'getByPlaceholderSelector', 'getByAltTextSelector', 'getByTitleSelector', 'getByTestIdSelector', 'asLocator', 'escapeForTextSelector', 'escapeForAttributeSelector', 'parseSelector', 'stringifySelector'];
writeFileSync('src/mcp/js-locators.mjs', `// GENERATED by scripts/extract-playwright-injected.mjs — do not edit.\n// Playwright's isomorphic locator utilities, Apache-2.0 (https://github.com/microsoft/playwright), from playwright-core ${pkg.version}.\n${picked.join('\n')}\nexport { ${LOCATOR_EXPORTS.join(', ')} };\n`);
console.log('wrote src/mcp/js-locators.mjs');

// Public member names of Playwright's classes, so a call to a member this runtime does not implement says so
// (instead of "is not a function") and a misspelt name gets the closest real one.
const types = readFileSync(resolve(dirname(require.resolve('playwright-core/package.json')), 'types/types.d.ts'), 'utf8');
const members = {};
for (const cls of ['Page', 'Frame', 'Locator', 'FrameLocator', 'BrowserContext', 'Keyboard', 'Mouse', 'Dialog', 'Download', 'FileChooser', 'Request', 'Response', 'APIRequestContext', 'APIResponse', 'ConsoleMessage']) {
  const head = new RegExp(`\\nexport interface ${cls}\\b[^{]*\\{`).exec(types);
  if (!head) throw new Error(`Playwright type ${cls} not found`);
  let depth = 0, end = head.index + head[0].length - 1;
  for (let k = end; k < types.length; k++) { if (types[k] === '{') depth++; else if (types[k] === '}' && !--depth) { end = k; break; } }
  const body = types.slice(head.index + head[0].length, end);
  members[cls] = [...new Set([...body.matchAll(/\n  (?:readonly )?([a-zA-Z$_][\w$]*)\??[(<:]/g)].map(m => m[1]))].sort();
}
writeFileSync('src/mcp/js-playwright-members.mjs', `// GENERATED by scripts/extract-playwright-injected.mjs — do not edit. Public members per class, playwright-core ${pkg.version}.\nexport const PLAYWRIGHT_MEMBERS = ${JSON.stringify(members)};\n`);
console.log('wrote src/mcp/js-playwright-members.mjs');
