// ── What the app loads on demand, by a name that survives a build ────────────
// Every file of a build is named after its content: bundle.<hash>.js says
// nothing of what it is. So after an update, a device could not tell which of
// the new files stand for those it had — and what a user had opened before (a
// recording's player, the recognition) was missing offline until opened again
// online. version.json therefore says, for each lazy import or worker the app
// can reach, the module it is for and the files it takes
// (services/updateService.ts, carryParts).
//
// Rows of [module, ...indexes in `files`], one per place it is imported from:
// the files differ with what is already loaded there.

const path = require('path');

/** What `group` was made to load: the module its import() or Worker names. */
function targetOf(compilation, group) {
  for (const block of group.blocksIterable) {
    const module = block.dependencies[0] && compilation.moduleGraph.getModule(block.dependencies[0]);
    const file = module?.nameForCondition();
    if (file) return path.relative(compilation.compiler.context, file).replace(/\\/g, '/');
  }
  return null;
}

/** @param entry the entry point's name  @param files the build's files, as version.json lists them */
function lazyParts(compilation, entry, files) {
  const start = compilation.entrypoints.get(entry);
  const boot = new Set(start.getFiles());
  const at = new Map(files.map((f, i) => [f, i]));
  const rows = new Set();
  const seen = new Set([start]);
  // A Set also visits what is added to it on the way.
  for (const group of seen) {
    for (const next of [...group.childrenIterable, ...group.asyncEntrypointsIterable]) seen.add(next);
    const target = group === start ? null : targetOf(compilation, group);
    if (!target) continue;
    const taken = new Set(group.chunks.flatMap(c => [...c.files, ...c.auxiliaryFiles]).filter(f => at.has(f) && !boot.has(f)));
    if (taken.size) rows.add(JSON.stringify([target, ...[...taken].map(f => at.get(f)).sort((a, b) => a - b)]));
  }
  return [...rows].map(r => JSON.parse(r));
}

module.exports = { lazyParts };
