import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Names of the API before 0.1.0 (and of tools that no longer exist). A hint that tells the model to call one of them
// sends it to something that fails; error text is read by models, so it must use the API they have.
const RETIRED = [/\btabs_list\b/, /\btab\.(observe|act|read|expect)\b/, /\bdialog (get|accept)\b/, /\btab_act\b/, /\bsession_finish\b/, /\bbrowser\.tabs\.\w+\(/, /(?<!browsermcp )\bdoctor\b(?! to )/];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|mjs)$/.test(name) ? [path] : [];
  });
}

/** Prose string literals (with a space) outside comments. */
function prose(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return [...code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map(m => m[1] ?? m[2] ?? m[3]).filter(s => / \w/.test(s));
}

describe('error text names the current API', () => {
  it('no hint or message points at a retired API', () => {
    const hits: string[] = [];
    for (const file of [...files('src'), ...files('extension/src')]) {
      if (file.endsWith('main.ts')) continue; // the CLI, where `doctor` is a command
      if (file.endsWith('.d.ts') || file.includes('chrome-reference')) continue;
      for (const s of prose(readFileSync(file, 'utf8')))
        for (const re of RETIRED) if (re.test(s)) hits.push(`${file}: ${re} in ${JSON.stringify(s.slice(0, 120))}`);
    }
    expect(hits).toEqual([]);
  });
});
