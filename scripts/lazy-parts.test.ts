import { afterAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const webpack = require('webpack');
const { lazyParts } = require('./lazy-parts.js');

const dir = mkdtempSync(path.join(tmpdir(), 'lazy-parts-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Builds the sources, and gives what each lazy module takes: its files, by
 *  their kind. */
function build(sources: Record<string, string>): Promise<Record<string, string[]>> {
  for (const [name, text] of Object.entries(sources)) writeFileSync(path.join(dir, name), text);
  let parts: Record<string, string[]> = {};
  const plugin = { apply: (compiler: any) => compiler.hooks.thisCompilation.tap('t', (compilation: any) =>
    compilation.hooks.processAssets.tap({ name: 't', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT }, () => {
      const files = Object.keys(compilation.assets);
      parts = Object.fromEntries(lazyParts(compilation, 'main', files).map(([name, ...at]: [string, ...number[]]) => [name, at.map(i => files[i]!)]));
    })) };
  return new Promise((resolve, reject) => webpack({
    context: dir, mode: 'production', entry: { main: './main.js', other: './other.js' },
    output: { path: path.join(dir, 'out'), filename: '[name].[contenthash].js', chunkFilename: 'bundle.[contenthash].js' },
    plugins: [plugin],
  }, (err: Error | null, stats: any) => (err || stats.hasErrors() ? reject(err ?? new Error(stats.toString())) : resolve(parts))));
}

it('names each lazy import and worker of the app, with its files, the same from one build to the next', async () => {
  const sources = {
    'main.js': `document.onclick = () => import('./player.js'); new Worker(new URL('./listen.js', import.meta.url));`,
    'other.js': `import('./elsewhere.js');`,
    'elsewhere.js': `export default 1;`,
    'player.js': `export const play = () => import('./loop.js');`,
    'loop.js': `export default 'loop';`,
    'listen.js': `fetch(new URL('./engine.wasm', import.meta.url));`,
    'engine.wasm': 'one',
  };
  const before = await build(sources);
  expect(Object.keys(before).sort()).toEqual(['listen.js', 'loop.js', 'player.js']);
  expect(before['listen.js']!.some(f => f.endsWith('.wasm'))).toBe(true);

  const after = await build({ ...sources, 'loop.js': `export default 'another loop';`, 'engine.wasm': 'two' });
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  expect(after['loop.js']).not.toEqual(before['loop.js']);
  expect(after['listen.js']).not.toEqual(before['listen.js']);
}, 30_000);
