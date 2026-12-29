import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Every text field says NO_AUTOFILL, or Chrome may offer the user's bank card
// in it (components/noAutofill.ts). Only `type="text"`, written or by default:
// the other types are not taken for one.

const SRC = path.dirname(fileURLToPath(import.meta.url));

function components(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) return components(p);
    return entry.name.endsWith('.tsx') && !entry.name.endsWith('.test.tsx') ? [p] : [];
  });
}

/** The attributes of each `<input>`, up to the `/>` that closes it. One named
 *  in a comment has none, and must not swallow the real one that follows. */
function inputs(source: string): { line: number; attrs: string }[] {
  return [...source.matchAll(/<input\s((?:(?!<input\s)[\s\S])*?)\/>/g)]
    .filter((m) => !/^\s*(\/\/|\/?\*)/.test(source.slice(source.lastIndexOf('\n', m.index) + 1, m.index + 1)))
    .map((m) => ({ line: source.slice(0, m.index).split('\n').length, attrs: m[1] }));
}

describe('text fields', () => {
  it('all refuse the browser\'s bank card', () => {
    let seen = 0;
    const bare: string[] = [];
    for (const file of components(SRC)) {
      for (const { line, attrs } of inputs(readFileSync(file, 'utf8'))) {
        const type = /\btype=("[^"]*"|\{[^}]*\})/.exec(attrs)?.[1];
        if (type && type !== '"text"') continue;
        seen++;
        if (!/\sautocomplete=\{NO_AUTOFILL\}/.test(attrs)) bare.push(`${path.relative(SRC, file)}:${line}`);
      }
    }
    expect(seen).toBeGreaterThan(20);
    expect(bare).toEqual([]);
  });
});
