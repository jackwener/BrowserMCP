/**
 * Built-in adapters are web code: a remote session runs them in a browser sandbox with no Node. Any module they
 * import from Node, or a Node global they use, would make the adapter fail there.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
// @ts-expect-error adapters are untyped JavaScript
import { md5Hex } from '../adapters/bilibili/_shared.js';

const root = path.resolve(import.meta.dirname, '../adapters');
const files = fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.js')).map(f => path.join(root, f));

describe('built-in adapters use web APIs only', () => {
  it.each(files.map(f => [path.relative(root, f), f]))('%s', (_name, file) => {
    const source = fs.readFileSync(file, 'utf8')
      // Page code passed to tab.evaluate runs in the site, where require is the site's own loader.
      .replace(/`(?:\\.|[^`\\])*`/g, '``');
    expect(source).not.toMatch(/from\s+['"](node:|fs|path|os|https?|crypto|child_process)['"]/);
    expect(source).not.toMatch(/\bimport\(\s*['"]node:/);
    expect(source).not.toMatch(/\b(Buffer|process|__dirname|__filename)\s*\./);
    expect(source).not.toMatch(/(^|[^.\w])require\(/m);
  });

  it('bilibili WBI md5 matches node:crypto', () => {
    for (const text of ['', 'abc', 'keyword=测试&wts=1700000000', 'x'.repeat(1000)]) {
      expect(md5Hex(text)).toBe(createHash('md5').update(text).digest('hex'));
    }
  });
});
