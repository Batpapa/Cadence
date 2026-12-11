// The tempo bench run one session per process (tempo-unified.mjs, DUMP=...): its headline
// figures over the merged dumps, current against unified.
//   node experiments/score-follow/tempo-merge-unified.mjs
import fs from 'node:fs';
const O = new URL('./output/', import.meta.url);
const S = ['Anglade', 'tabac', 'auberge', 'tocane', 'Korea', 'One_of', '13th_Moon'];
const share = (xs, f) => (xs.length ? (100 * xs.filter(f).length) / xs.length : NaN).toFixed(1) + '%';
const pct = (xs, p) => { const s = xs.slice().sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
for (const v of ['current', 'unified']) {
  const d = S.map((s) => new URL(`tempo-dump-${v}-${s}.json`, O)).filter((u) => fs.existsSync(u)).map((u) => JSON.parse(fs.readFileSync(u, 'utf8')));
  const tuneRows = d.flatMap((x) => x.tuneRows), gapRows = d.flatMap((x) => x.gapRows), tunes = d.flatMap((x) => x.tunes);
  const judged = tuneRows.filter((x) => x.truth);
  const err = (x) => Math.abs(x.rate / x.truth - 1);
  const shown = judged.filter((x) => x.reading.state === 'pulse');
  const withEst = tunes.filter((x) => x.est);
  const solid = withEst.filter((x) => x.aligned && Math.abs(x.aligned / x.truth - 1) < 0.02);
  console.log(`${v} (${d.length} sessions): every estimate within 2/4 % ${share(judged, (x) => err(x) < 0.02)} / ${share(judged, (x) => err(x) < 0.04)}; pulse shown ${share(judged, (x) => x.reading.state === 'pulse')}, shown within 4 % ${share(shown, (x) => Math.abs(x.reading.rate / x.truth - 1) < 0.04)}; between tunes pulse ${share(gapRows, (x) => x.reading.state === 'pulse')} of ${gapRows.length}; per tune within 4 % ${share(withEst, (x) => Math.abs(x.est / x.truth - 1) < 0.04)} of ${withEst.length}, where truths agree ${share(solid, (x) => Math.abs(x.est / x.truth - 1) < 0.04)} of ${solid.length}; strength in tunes p50 ${pct(tuneRows.map((x) => x.strength), 0.5).toFixed(3)}, between ${pct(gapRows.map((x) => x.strength), 0.5).toFixed(3)}`);
}
