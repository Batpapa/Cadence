import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The two scripts that put TheSession's data next to the site run before the
// deploy: TheSession-data out of reach must not keep a fix of Cadence's back.

const dir = mkdtempSync(path.join(tmpdir(), 'published-data-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// GitHub lists two new weeks; the files of the second are refused by its LFS
// storage. What is published is there.
const stub = path.join(dir, 'fetch.mjs');
writeFileSync(stub, `
  const commit = (sha, date) => ({ sha, commit: { committer: { date } } });
  const answer = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes('api.github.com')) return answer([commit('second', '2026-12-27'), commit('first', '2026-12-20')]);
    if (url.includes('/first/')) return answer([{ name: 'The Kesh', tune_id: '1', tunebooks: '5' }]);
    if (url.includes('githubusercontent.com')) return answer('over quota', 429);
    if (url.endsWith('/meta.json')) return answer({ files: { database: { sha: 'old', date: '2026-12-13', rows: 1 } } });
    if (url.endsWith('/database.json')) return answer({ format: 1, tunes: [1] });
    if (url.endsWith('/popularity.json')) return answer({ snapshots: ['2026-12-13'], tunes: { 1: [4] }, names: { 1: 'The Kesh' } });
    return answer('', 404);
  };
`);
const run = (script: string, ...args: string[]) =>
  execFileSync(process.execPath, ['--import', pathToFileURL(stub).href, path.resolve('scripts', script), ...args], { encoding: 'utf8', stdio: 'pipe' });

describe('TheSession-data refusing its files', () => {
  it('keeps the published database, under its own sha', () => {
    const out = path.join(dir, 'data');
    expect(run('publish-thesession-data.mjs', '--out', out)).toContain('::warning::');
    expect(JSON.parse(readFileSync(path.join(out, 'meta.json'), 'utf8')).files.database.sha).toBe('old');
    expect(JSON.parse(readFileSync(path.join(out, 'database.json'), 'utf8')).tunes).toEqual([1]);
  });

  it('adds the weeks read before the one refused', () => {
    const out = path.join(dir, 'popularity.json');
    expect(run('build-popularity.mjs', '--out', out)).toContain('::warning::');
    const history = JSON.parse(readFileSync(out, 'utf8'));
    expect(history.snapshots).toEqual(['2026-12-13', '2026-12-20']);
    expect(history.tunes['1']).toEqual([4, 5]);
  });

  it('fails when there is nothing published either', () => {
    expect(() => run('publish-thesession-data.mjs', '--out', path.join(dir, 'none'), '--from', 'none')).toThrow();
    expect(() => run('build-popularity.mjs', '--out', path.join(dir, 'none.json'), '--from', 'none')).toThrow();
  });
});
