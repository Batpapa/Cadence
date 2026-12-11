'use strict';
// The octave bench's real.js runs side by side, on the tunes common to all.
//   node experiments/score-follow/summarize-octave.js oct-base oct-A ...   (TAGs)
const fs = require('node:fs'), path = require('node:path');
const tags = process.argv.slice(2);
const runs = tags.map((t) => JSON.parse(fs.readFileSync(path.join(__dirname, 'output', `real-${t}.json`), 'utf8')));
const key = (r) => `${r.fixture}|${r.tuneId}|${r.span}`;
const common = runs.map((rs) => new Set(rs.map(key))).reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
const pct = (xs, p) => { const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const f = (x, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : '-');
console.log(`${common.size} tunes common to ${tags.join(', ')}`);
console.log('variant | beats decoys | match med | covered p10/p25/med | <80 % | start off p90 | end off p90 | pass CV med/p90 | decoy claims med/p90 | ms/tune');
runs.forEach((rs, i) => {
  const r = rs.filter((x) => common.has(key(x)));
  console.log([tags[i],
    `${r.filter((x) => x.perFrame > x.decoyBest).length}/${r.length}`,
    `${f(100 * pct(r.map((x) => x.match), 0.5))} %`,
    `${f(100 * pct(r.map((x) => x.covered), 0.1))} / ${f(100 * pct(r.map((x) => x.covered), 0.25))} / ${f(100 * pct(r.map((x) => x.covered), 0.5))} %`,
    r.filter((x) => x.covered < 0.8).length,
    `${f(pct(r.map((x) => Math.abs(x.startErr)), 0.9), 1)} s`,
    `${f(pct(r.map((x) => Math.abs(x.endErr)), 0.9), 1)} s`,
    `${f(100 * pct(r.map((x) => x.passCv), 0.5), 2)} / ${f(100 * pct(r.map((x) => x.passCv), 0.9), 2)} %`,
    `${f(100 * pct(r.map((x) => x.decoyClaimed), 0.5))} / ${f(100 * pct(r.map((x) => x.decoyClaimed), 0.9))} %`,
    f(r.reduce((a, x) => a + x.ms, 0) / r.length),
  ].join(' | '));
});
