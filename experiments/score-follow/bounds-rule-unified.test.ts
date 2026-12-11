// Bounds bench, step two, for the unified front-end bench (2026-12-06): a reduced copy of
// recognition-research/bounds/rule.test.ts — the production rule (P_MISSTAIL 0.2, P_OVERSHOOT
// 0.15, BOUND_MATCH) on each variant of bounds-align-unified.test.ts, then the trust line swept
// (the match share under which an alignment is not trusted moves with the features).
//   npx vitest run --config experiments/score-follow/vitest-unified.config.mjs bounds-rule
import { it } from 'vitest';
import * as fs from 'node:fs';
import { IncrementalViterbiSegmenter } from '../../src/session/recognition/viterbiSegmenter';
import { DetectionTracker } from '../../src/session/detectionState';
import { SESSIONS, loadWindows } from '../ranking-study/pipeline';
import { suggestionsIn, withinReach, EDGE_S, MAX_MOVE_S, BOUND_MATCH, P_MISSTAIL, P_OVERSHOOT, type PassGeometry } from '../../src/session/boundSuggest';
import type { Detection } from '../../src/session/model';

const CAD = 'C:/Perso/IrishMusicExperiments/Cadence';
const OUT = `${CAD}/experiments/score-follow/output`;
const secs = (s: string) => s.split(':').reduce((a, b) => a * 60 + Number(b), 0);
interface Span { from: number; to: number; lo: number | null; hi: number | null }

function suggest(g: PassGeometry | null, span: Span, start: number, end: number, trust: number | 'prod'): { start: number | null; end: number | null } | null {
  if (!g) return null;
  if (trust === 'prod') {
    const s = suggestionsIn(g, span.lo, span.hi);
    return { start: withinReach(s.start, start), end: withinReach(s.end, end) };
  }
  const trusted = g.match >= trust;
  const atStart = span.lo !== null && g.first < span.lo + EDGE_S;
  const atEnd = span.hi !== null && g.last > span.hi - EDGE_S;
  let s: number | null = null, e: number | null = null;
  if (atStart) s = trusted ? span.lo : null;
  else if (trusted) {
    if (g.headFrac <= P_MISSTAIL) s = g.first - g.headFrac * g.pass;
    else if (g.headFrac >= 1 - P_OVERSHOOT) s = g.first + (1 - g.headFrac) * g.pass;
  }
  if (atEnd) e = trusted ? span.hi : null;
  else if (trusted) {
    if (g.tailFrac >= 1 - P_MISSTAIL) e = g.last + (1 - g.tailFrac) * g.pass;
    else if (g.tailFrac <= P_OVERSHOOT) e = g.last - g.tailFrac * g.pass;
  }
  if (s !== null) s = Math.max(span.lo ?? 0, s);
  if (e !== null && span.hi !== null) e = Math.min(span.hi, e);
  const reach = (v: number | null, b: number) => (v !== null && Math.abs(v - b) <= MAX_MOVE_S ? v : null);
  return { start: reach(s, start), end: reach(e, end) };
}

const pct = (xs: number[], p: number) => { const s = xs.slice().sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))]! : NaN; };
const f = (x: number) => (isNaN(x) ? '  -  ' : x.toFixed(1).padStart(5));
interface Errs { sB: number[]; sA: number[]; eB: number[]; eA: number[]; set: [number, number]; sep: [number, number]; worst: string[] }

function score(before: Detection[], after: Detection[], truth: { k: number; start: number; end: number; id: string }[], label: string): Errs {
  const out: Errs = { sB: [], sA: [], eB: [], eA: [], set: [0, 0], sep: [0, 0], worst: [] };
  const afterById = new Map(after.map(d => [d.id, d]));
  const hits = new Map<number, number>();
  const rows = before.map((d) => {
    let g: (typeof truth)[number] | null = null, ov = 0;
    for (const t of truth) {
      if (t.id !== d.tuneId) continue;
      const o = Math.min(t.end, d.end!) - Math.max(t.start, d.start);
      if (o > ov) { ov = o; g = t; }
    }
    if (g) hits.set(g.k, (hits.get(g.k) || 0) + 1);
    return { d, a: afterById.get(d.id) ?? d, g, one: false };
  });
  for (const r of rows) r.one = !!r.g && hits.get(r.g.k) === 1;
  for (const r of rows) {
    if (!r.one) continue;
    const g = r.g!;
    const sb = Math.abs(r.d.start - g.start), sa = Math.abs(r.a.start - g.start);
    const eb = Math.abs(r.d.end! - g.end), ea = Math.abs(r.a.end! - g.end);
    out.sB.push(sb); out.sA.push(sa); out.eB.push(eb); out.eA.push(ea);
    if (ea > eb + 5 || sa > sb + 5) out.worst.push(`${label.slice(0, 14)} ${r.d.title} @${Math.round(r.d.start)}: start ${sb.toFixed(1)}->${sa.toFixed(1)} end ${eb.toFixed(1)}->${ea.toFixed(1)}`);
  }
  for (let k = 0; k + 1 < rows.length; k++) {
    const A = rows[k]!, B = rows[k + 1]!;
    if (!A.one || !B.one || A.g === B.g) continue;
    const tg = B.g!.start - A.g!.end;
    if (Math.abs(tg) <= 2) out.set[B.a.start - A.a.end! < 8 ? 0 : 1]++;
    else if (tg >= 8) out.sep[B.a.start - A.a.end! < 8 ? 0 : 1]++;
  }
  return out;
}
const merge = (xs: Errs[]): Errs => xs.reduce((a, b) => ({
  sB: a.sB.concat(b.sB), sA: a.sA.concat(b.sA), eB: a.eB.concat(b.eB), eA: a.eA.concat(b.eA),
  set: [a.set[0] + b.set[0], a.set[1] + b.set[1]], sep: [a.sep[0] + b.sep[0], a.sep[1] + b.sep[1]], worst: a.worst.concat(b.worst),
}));
const cost = (e: Errs) => { const xs = e.sA.concat(e.eA); return xs.reduce((a, x) => a + Math.min(30, x), 0) / xs.length; };
const betterWorse = (e: Errs) => {
  let b = 0, w = 0;
  for (const [B, A] of [[e.sB, e.sA], [e.eB, e.eA]] as const) A.forEach((a, k) => { if (a < B[k]! - 1) b++; if (a > B[k]! + 1) w++; });
  return [b, w];
};
function line(name: string, e: Errs): string {
  const [b, w] = betterWorse(e);
  return `${name.padEnd(22)} start ${f(pct(e.sA, .5))} ${f(pct(e.sA, .75))} ${f(pct(e.sA, .9))} ${String(e.sA.filter(x => x > 5).length).padStart(4)} | end ${f(pct(e.eA, .5))} ${f(pct(e.eA, .75))} ${f(pct(e.eA, .9))} ${String(e.eA.filter(x => x > 5).length).padStart(4)} | +${b} -${w} | cost ${cost(e).toFixed(2)} | sets ${e.set[0]}/${e.set[0] + e.set[1]} wrong ${e.sep[0]}/${e.sep[0] + e.sep[1]}`;
}

it('bounds-rule', () => {
  const aligned = JSON.parse(fs.readFileSync(`${OUT}/bounds-aligned-unified.json`, 'utf8'));
  const sessions = SESSIONS.filter(s => aligned[s]?.done);
  const ctx = sessions.map((s) => {
    const seg = new IncrementalViterbiSegmenter(5);
    const tr = new DetectionTracker();
    tr.apply(seg.feedAll(loadWindows(s)));
    tr.finish(seg.finalize());
    const before = tr.list().map(d => ({ ...d }));
    const truth = fs.readFileSync(`${CAD}/test-fixtures/sessions/${s}-timings.csv`, 'utf8').trim().split(/\r?\n/).slice(1)
      .map(l => l.split(',')).map(([a, b, id], k) => ({ k, start: secs(a!), end: secs(b!), id: id! }));
    return { s, tr, before, truth, jobs: aligned[s].jobs as any[] };
  });
  const run = (variant: string, trust: number | 'prod'): Errs[] => ctx.map(({ s, tr, before, truth, jobs }) => {
    for (const j of jobs) tr.setSuggestion(j.key, suggest(j.by[variant].g, j.span, j.start, j.end, trust));
    if (tr.toAlign().length) throw new Error(`${s}: detections not aligned`);
    return score(before, tr.list(), truth, s);
  });
  const lines: string[] = [];
  const log = (x: string) => { lines.push(x); console.log(x); };
  const variants = Object.keys(ctx[0]!.jobs[0]!.by);
  const base = merge(run('cur', 'prod'));
  log(`${sessions.length} sessions, ${base.sB.length} detections matched one to one, ${ctx.reduce((a, c) => a + c.jobs.length, 0)} aligned; BOUND_MATCH ${BOUND_MATCH}`);
  log(`${''.padEnd(22)}        p50   p75   p90  >5s |       p50   p75   p90  >5s`);
  log(line('detector', { ...base, sA: base.sB, eA: base.eB }));
  for (const v of variants) {
    log(line(`${v} production`, merge(run(v, 'prod'))));
    // the match shares of the trusted alignments, to place the line
    const ms = ctx.flatMap(c => c.jobs.map(j => j.by[v].g?.match).filter((x: number | undefined) => x !== undefined)) as number[];
    log(`   match share p10/p25/p50: ${pct(ms, 0.1).toFixed(2)} / ${pct(ms, 0.25).toFixed(2)} / ${pct(ms, 0.5).toFixed(2)}`);
    for (const t of [0.5, 0.6, 0.66, 0.7, 0.75, 0.8, 0.85]) log(line(`${v} trust ${t}`, merge(run(v, t))));
  }
  const best = variants.filter(v => v !== 'cur').flatMap(v => [0.5, 0.6, 0.66, 0.7, 0.75, 0.8, 0.85].map(t => ({ v, t, e: merge(run(v, t)) })))
    .sort((a, b) => cost(a.e) - cost(b.e))[0]!;
  log(`\n-- best unified: ${best.v} trust ${best.t}; made worse by more than 5 s:`);
  for (const w of best.e.worst) log('  ' + w);
  log(`\n-- current production; made worse by more than 5 s:`);
  for (const w of merge(run('cur', 'prod')).worst) log('  ' + w);
  fs.writeFileSync(`${OUT}/bounds-rule-unified.txt`, lines.join('\n'));
});
