import { defineConfig, configDefaults } from 'vitest/config';

// Node 25+ puts its own `localStorage` on globalThis, and without
// --localstorage-file it reads `undefined`. Vitest's jsdom environment copies
// the window onto the global but skips any name the global already has (bar a
// fixed list that does not include localStorage), so jsdom's storage never
// lands and the code under test reads Node's empty one. Measured 2026-09-17 on
// Node 26.8.2 with vitest 4.1.10: the three jsdom files that import the store —
// driveService reads localStorage at module evaluation — failed before a single
// test ran.
//
// Turning Node's Web Storage off in the workers leaves the name free for jsdom.
// Only when this Node actually defines it: the flag does not exist before Node
// 22.4, where passing it would stop every worker from starting.
const nodeDefinesLocalStorage = 'localStorage' in globalThis;

// The other reason this file exists: keep experiments/ out of the normal test
// run. experiments/threshold-sweep is a real vitest file (it drives the actual
// detector against the annotated fixtures) but it decodes 7 sessions at 16
// thresholds and takes ~20 minutes — a measurement, not a test. Run it on
// demand with `npm run sweep`.
export default defineConfig({
  // webpack's DefinePlugin supplies this in the app; without it any test that
  // imports a module reading the version would die on a ReferenceError.
  define: {
    __APP_VERSION__: JSON.stringify({ version: '0000.00.00', commit: 'test', dirty: false, build: 'test' }),
  },
  test: {
    // transcriptor/: its tests run (src/), not its bench, its Rust build or its bench caches
    // (thousands of files, not walked).
    exclude: [...configDefaults.exclude, 'experiments/**', 'transcriptor/bench/**', 'transcriptor/rust/**', 'transcriptor/out/**'],
    // Six times vitest's own limits. They only end a test that hangs, and on a
    // loaded machine they were ending slow ones: a deployment waits for these.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // GitHub's machine only (it sets CI): a test that fails there is run once
    // more, a slow moment being no reason to hold a deployment back.
    retry: process.env.CI ? 1 : 0,
    execArgv: nodeDefinesLocalStorage ? ['--no-experimental-webstorage'] : [],
  },
});
