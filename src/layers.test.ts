import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// ── What a folder may import ─────────────────────────────────────────────────
// The services and an analysis's own code (session/, but for session/ui) do
// not know the screens, so that either can change without the other; and no
// file ends up importing itself, which leaves one of the two half loaded.
// Only what is loaded with the file counts: a type is gone from the build, and
// an `import()` waits until it is called.

const SRC = path.dirname(fileURLToPath(import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(SRC, dir), { withFileTypes: true }).flatMap(e => {
    const p = path.posix.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.tsx?$/.test(p) && !/\.(test|d)\.tsx?$/.test(p) ? [p] : [];
  });
}

const files = new Set(sourceFiles(''));

/** Each file's imports, the types left out. */
const imports = new Map([...files].map(file => {
  const text = readFileSync(path.join(SRC, file), 'utf8');
  const found = [...text.matchAll(/^(?:import|export)\s+(?!type\b)(?:([^;'"]*?)\sfrom\s+)?'(\.[^']+)'/gm)]
    // `import { type A, type B }` is one too, whatever the build does of it.
    .filter(m => !/^\{(?:\s*type\s[^,}]+,?)+\s*\}$/.test((m[1] ?? '').trim()))
    .map(m => path.posix.join(path.posix.dirname(file), m[2]!));
  return [file, found.flatMap(p => [`${p}.ts`, `${p}.tsx`, `${p}/index.ts`].filter(c => files.has(c)))];
}));

const isScreen = (f: string) => /^(components|views|session\/ui)\//.test(f);
const crossings = (from: (f: string) => boolean, to: (f: string) => boolean) =>
  [...imports].filter(([f]) => from(f)).flatMap(([f, list]) => list.filter(to).map(t => `${f} → ${t}`));

describe('the layers of src/', () => {
  it('has found the sources and their imports', () => {
    expect(imports.get('store.ts')!.length).toBeGreaterThan(5);
  });

  it('keeps the screens out of the services', () => {
    expect(crossings(f => f.startsWith('services/'), isScreen)).toEqual([]);
  });

  it('keeps the screens out of an analysis\'s own code', () => {
    expect(crossings(f => f.startsWith('session/') && !isScreen(f), isScreen)).toEqual([]);
  });

  it('has no circle of imports', () => {
    const circles: string[] = [];
    const done = new Set<string>();
    const visit = (file: string, trail: string[]) => {
      if (trail.includes(file)) { circles.push([...trail.slice(trail.indexOf(file)), file].join(' → ')); return; }
      if (done.has(file)) return;
      for (const next of imports.get(file) ?? []) visit(next, [...trail, file]);
      done.add(file);
    };
    for (const file of files) visit(file, []);
    expect(circles).toEqual([]);
  });
});
