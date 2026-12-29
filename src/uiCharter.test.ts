import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// scripts/uiCheck.mjs guards the charter written at the top of styles.css, and
// nobody runs a script by hand: five gaps had come in by 2026-12-28.
describe('UI charter', () => {
  it('has no gap that is not declared (`ui-ok` and its reason, on the line)', () => {
    const run = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/uiCheck.mjs', import.meta.url)), '--strict'], { encoding: 'utf8' });
    expect(run.stdout.trim()).toBe('UI charter: nothing to report.');
    expect(run.status).toBe(0);
  });
});
