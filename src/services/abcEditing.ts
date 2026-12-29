import { maxVersionNumber, parseAbcBlock } from './abcService';
import { readAbcFile, type AbcFile } from './abcVersions';

// ── A score's versions while they are written ───────────────────────────────
// What the file holds, the edit typed over one of its versions and not saved
// yet, and what each save writes. The screen is the viewer's (abcViewer.ts).

/** What a save did: 'refused', the user backed out of a question it asked. */
type SaveOutcome = 'saved' | 'refused' | 'failed';
type Save = (text: string) => Promise<SaveOutcome>;

// The "X:n" header line is the tune's identity within the file (what
// splitAbcTunes keys the version split on) — never shown/editable, so the
// user can't desync it from its position and corrupt the file structure.
//
// Matched on `X:` alone, without requiring the number splitAbcTunes wants:
// a hand-made file whose block opens on a bare `X:` has an identity line all
// the same, and leaving it in the editable body would put it back in reach.
function splitXLine(tune: string): { xLine: string; body: string } {
  const nl = tune.indexOf('\n');
  const firstLine = nl === -1 ? tune : tune.slice(0, nl);
  if (/^X:/.test(firstLine)) return { xLine: firstLine, body: nl === -1 ? '' : tune.slice(nl + 1) };
  return { xLine: '', body: tune };
}

/** A fresh, empty version: the header of the one at `from`, no music.
 *
 *  Carrying `T:/R:/M:/L:/Q:/K:` over rather than starting from a bare
 *  `X:` is what makes the new block usable straight away — another
 *  setting of the same tune is in the same key and the same metre far
 *  more often than not, and either is one line to change. What is NOT
 *  carried is everything identifying: a `S:` line above all, which is how
 *  settingIndexInScore recognises a TheSession setting and which would
 *  then match two blocks at once.
 *
 *  The `X:` number is the file's highest plus one, so it collides with
 *  nothing even after deletions have left gaps in the numbering. */
function newVersionBlock(blocks: string[], from: number): string {
  const src = parseAbcBlock(blocks[from] ?? '');
  return [
    `X: ${maxVersionNumber(blocks) + 1}`,
    ...(src.title ? [`T: ${src.title}`] : []),
    ...(src.rhythm ? [`R: ${src.rhythm}`] : []),
    ...(src.meter ? [`M: ${src.meter}`] : []),
    `L: ${src.unitLength || '1/8'}`,
    ...(src.tempo ? [`Q: ${src.tempo}`] : []),
    // K: closes the ABC header — everything after it is music, so it goes
    // last, and the empty line after it IS the (empty) body.
    `K: ${src.key || 'D'}`,
    '',
  ].join('\n');
}

export class EditedAbc {
  private file: AbcFile;
  /** The last text typed in the box, for the version it was typed in — an
   *  edit only as long as it is not what the file holds, which a save under
   *  way may be changing. It outlives the box: the stave draws it, and
   *  leaving the version or the dialog asks what to do with it. */
  private typed: { index: number; body: string } | null = null;

  constructor(text: string) { this.file = readAbcFile(text); }

  get text(): string { return this.file.text; }
  get count(): number { return this.file.tunes.length; }
  /** Where the first version sits among the file's blocks (abcVersions.ts). */
  get offset(): number { return this.file.offset; }

  /** The file rebuilt from outside. */
  reload(text: string): void {
    if (!this.pending) this.drop();
    this.file = readAbcFile(text);
  }

  /** A version as the file holds it. */
  stored(index: number): string { return this.file.tunes[index] ?? ''; }
  xLine(index: number): string { return splitXLine(this.stored(index)).xLine; }
  body(index: number): string { return splitXLine(this.stored(index)).body; }

  /** A version's unsaved edit: the text of the box, or null. */
  edit(index: number): string | null {
    return this.typed?.index === index && this.typed.body !== this.body(index) ? this.typed.body : null;
  }
  get pending(): boolean { return !!this.typed && this.edit(this.typed.index) !== null; }

  /** What a version reads as right now — its edit when it has one. Every
   *  reader of the TUNE goes through this (the stave, its sound, the swing
   *  chip, abcTools); only what WRITES the file reads what is stored. */
  shown(index: number): string {
    const edit = this.edit(index);
    return edit === null ? this.stored(index) : this.withXLine(index, edit);
  }

  type(index: number, body: string): void { this.typed = { index, body }; }
  drop(): void { this.typed = null; }

  /** The whole file with the edit in it; null when nothing is pending. */
  pendingText(): string | null { return this.pending ? this.file.write(this.tunesShown()) : null; }

  /** The edit written, if there is one. */
  async save(save: Save): Promise<SaveOutcome> {
    return this.pending ? this.write(save, this.tunesShown()) : 'saved';
  }

  /** A version added at the end, on the header of the one at `from` — the
   *  one its reader sees, changed and not yet saved. The edit is written with
   *  it: adding moves away from it. */
  async add(save: Save, from: number): Promise<SaveOutcome> {
    const tunes = this.tunesShown();
    return this.write(save, [...tunes, newVersionBlock(tunes, from)]);
  }

  async remove(save: Save, index: number): Promise<SaveOutcome> {
    const outcome = await this.write(save, this.file.tunes.filter((_, i) => i !== index));
    // Its edit goes with it, one typed during the write included.
    if (outcome === 'saved') this.drop();
    return outcome;
  }

  /** The body put back under the `X:` line its version already had —
   *  and stripped of any OTHER `X:` line it may have gained.
   *
   *  An `X:` line anywhere in a block opens a new tune: that is what
   *  splitAbcTunes cuts on, and what abcjs cuts on too. Pasting a whole tune
   *  into the box (TheSession and abcTools both hand out blocks starting with
   *  `X: 1`) would otherwise split this version in two behind the user's back:
   *  every later version shifts by one, and every position stored into this
   *  file — the ★ `preferredIndex`, the block a set fuses, the setting a
   *  detection opens on — would then designate its neighbour. The block itself
   *  would be broken too, parseAbcBlock reading everything after the FIRST
   *  `K:` as music.
   *
   *  Dropped rather than refused: the line carries nothing the pasted music
   *  needs — it is a position in a file, and this block already has one. The
   *  cut is visible the moment it is made, the box being refilled from what
   *  was written.
   *
   *  `^X:` is deliberately wider than the splitter's own `^X:\s*\d+`: an `X:`
   *  with no number splits for abcjs alone, which is worse still — two tunes
   *  drawn inside one "version", of which only the first is playable, and
   *  nothing in the nav to say so. */
  private withXLine(index: number, body: string): string {
    const xLine = this.xLine(index);
    const clean = body.split('\n').filter(l => !/^X:/.test(l)).join('\n');
    return xLine ? `${xLine}\n${clean}` : clean;
  }

  private tunesShown(): string[] { return this.file.tunes.map((_, i) => this.shown(i)); }

  /** Awaited, and only then applied: a save may ask first (a TheSession score
   *  is saved as a copy) and the answer may be no — then nothing moves. */
  private async write(save: Save, tunes: string[]): Promise<SaveOutcome> {
    const text = this.file.write(tunes);
    const sent = this.typed;
    const outcome = await save(text);
    if (outcome !== 'saved') return outcome;
    this.file = { ...this.file, text, tunes };
    // Typed on meanwhile: what is in the box is newer than what was written,
    // and stays pending.
    if (this.typed?.index === sent?.index && this.typed?.body === sent?.body) this.drop();
    return outcome;
  }
}
