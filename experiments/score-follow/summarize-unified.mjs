// real-unified.mjs's results: current against unified at each penalty, and the match lines
// moved to the values equally rare among the right scores (as on 2026-11-07).
//   node experiments/score-follow/summarize-unified.mjs
import fs from 'node:fs';
const rows = JSON.parse(fs.readFileSync(new URL('./output/real-unified.json', import.meta.url), 'utf8'));
const pct = (xs, p) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const rank = (xs, v) => xs.filter((x) => x < v).length / xs.length;
const f = (x, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : '-');
const variants = [['current', (r) => r.current], ...Object.keys(rows[0].unified).map((p) => [`unified ${p}`, (r) => r.unified[p]])];
console.log(`${rows.length} tunes`);
console.log('variant | beats decoys | match med | covered p10/med | <80 % | start/end off p90 | decoy claims med/p90 | decoy match p90');
for (const [name, get] of variants) {
  const m = rows.map(get).filter(Boolean);
  console.log([name, `${m.filter((x) => x.beats).length}/${m.length}`, `${f(100 * pct(m.map((x) => x.match), 0.5))} %`,
    `${f(100 * pct(m.map((x) => x.covered), 0.1))} / ${f(100 * pct(m.map((x) => x.covered), 0.5))} %`, m.filter((x) => x.covered < 0.8).length,
    `${f(pct(m.map((x) => Math.abs(x.startErr)), 0.9), 1)} / ${f(pct(m.map((x) => Math.abs(x.endErr)), 0.9), 1)} s`,
    `${f(100 * pct(m.map((x) => x.decoyClaimed), 0.5))} / ${f(100 * pct(m.map((x) => x.decoyClaimed), 0.9))} %`,
    `${f(100 * pct(m.flatMap((x) => x.decoyMatches), 0.9))} %`].join(' | '));
}
const cur = rows.map((r) => r.current?.match).filter(Number.isFinite);
for (const p of Object.keys(rows[0].unified)) {
  const uni = rows.map((r) => r.unified[p]?.match).filter(Number.isFinite);
  const dec = rows.flatMap((r) => r.unified[p]?.decoyMatches ?? []);
  const curDec = rows.flatMap((r) => r.current?.decoyMatches ?? []);
  const moved = (v) => pct(uni, rank(cur, v));
  console.log(`penalty ${p}: MATCH_USABLE 0.66 (rank ${f(100 * rank(cur, 0.66), 1)} % of right scores) -> ${f(moved(0.66), 3)}; MATCH_GOOD 0.735 (rank ${f(100 * rank(cur, 0.735), 1)} %) -> ${f(moved(0.735), 3)}; BOUND_MATCH 0.6 -> ${f(moved(0.6), 3)}`
    + `; decoys above the moved USABLE: ${f(100 * dec.filter((x) => x >= moved(0.66)).length / dec.length, 1)} % (current: ${f(100 * curDec.filter((x) => x >= 0.66).length / curDec.length, 1)} % above 0.66)`);
}
