import type { AbcOpenMode, AbcPaper, Attachment, Card, CardRef, FileEntry } from '../types';
import { resolveCardRef } from './cardRefService';
import { isTuneset, hasTunesetScore } from './cardTypeService';
import { sanitizeFileBase } from './attachmentNames';
import { getTheme } from './themeService';
import { arrayBufferToBase64 } from './fileTransfer';
import { isFileEmbed, linkFileType } from './embedService';
import { FIELD_LINE } from './abcFields';

// ── Primitives ────────────────────────────────────────────────────────────────
// Shared with abcViewer.ts, which used to own private copies. Splitting and
// reading ABC is domain logic, not presentation: the tuneset generator below
// needs exactly the same primitives the viewer does, and two copies of "where
// does a tune end" would eventually disagree.

/** Default tempos by tune type, used when a setting carries no `Q:` of its own
 *  — which is the normal case for TheSession's ABC. */
export const TUNE_TEMPOS: Record<string, string> = {
  jig:          '3/8=120',
  reel:         '1/4=190',
  'slip jig':   '3/8=120',
  hornpipe:     '1/4=190',
  polka:        '1/4=150',
  slide:        '3/8=135',
  waltz:        '1/4=180',
  barndance:    '1/4=190',
  strathspey:   '1/4=190',
  'three-two':  '1/4=105',
  mazurka:      '1/4=180',
  march:        '1/4=190',
};

/** Gives a tune a `Q:` when it has none, from what its `R:` says it is — which
 *  is the normal case for TheSession's ABC.
 *
 *  It was taken OUT for a few hours on 2026-09-21, to buy back the 27 px a
 *  tempo mark reserves above the first staff, with the speed handed to the
 *  synth as `audioParams.qpm` instead. That was wrong, and measured wrong:
 *  the `Q:` is what the MIDI flattener stamps `currentTrackMilliseconds` from,
 *  and those stamps are what clicking a note seeks to. Without it they came
 *  out at 111 ms per quaver instead of 167 — while the audio kept the right
 *  speed, because SynthController takes that from `millisecondsPerMeasure()`
 *  by a different route. Two clocks, one score: every click on a note landed
 *  somewhere else.
 *
 *  `qpm` does not rescue it — passing it changed nothing in the stamps
 *  (measured both ways). So the `Q:` stays, and the 27 px are taken back by
 *  hiding the tempo MARK in CSS: `cropToInk` measures ink, and an element with
 *  `display:none` has none.
 *
 *  Here rather than in the viewer (2026-10-15): the ABC face's player builds
 *  the same source from the text being typed, and maps its notes back into it
 *  (abcTextPlayback.ts) — two copies of these would drift. */
export function injectDefaultTempo(abc: string): string {
  if (/^Q:/m.test(abc)) return abc;
  const rMatch = abc.match(/^R:\s*(.+)/m);
  const tempo = rMatch ? TUNE_TEMPOS[rMatch[1]!.trim().toLowerCase()] : undefined;
  if (!tempo) return abc;
  return abc.replace(/^(K:[^\n]*)/m, `$1\nQ: ${tempo}`);
}

/** The header fields dropped before a score is ENGRAVED. The file on disk keeps
 *  every one of them; this is only what the reader is shown.
 *
 *  `S:` is a URL back to TheSession and `Z:` is who transcribed it: both are
 *  facts about where the setting came from, not things to read while playing,
 *  and the card's own source pin already says the first. `settingIndexInScore`
 *  reads `S:` off the FILE, which is untouched.
 *
 *  The fields that stay (`T:`, `R:`, `C:`) are silenced with zero-sized fonts
 *  in engraveOptions instead — that works for them because they sit in a block
 *  whose height collapses with their text. */
const STRIPPED_FOR_RENDER = /^[SZ]:/;

export function stripForRender(abc: string): string {
  return abc.split('\n').filter(l => !STRIPPED_FOR_RENDER.test(l)).join('\n');
}

export function isAbcFile(entry: { name: string; mimeType: string }): boolean {
  return entry.name.endsWith('.abc') || entry.mimeType === 'text/vnd.abc';
}

/** A link to an ABC file that Cadence reads itself (remoteFile.ts) — a card's
 *  score as much as an attached one (2026-11-04, the user), but read-only:
 *  nothing of it is stored, so no favourite version and nothing to save to.
 *  Told by the URL alone: what the server says is only known once asked, and
 *  a card is not to send a request to learn whether it has a score. Its bytes
 *  come through abcLink.ts. */
export function isAbcLink(a: Attachment): a is Extract<Attachment, { type: 'embed' }> {
  return a.type === 'embed' && isFileEmbed(a) && linkFileType(a) === 'text/vnd.abc';
}

/** Where a card's score sits among its attachments: its first ABC, attached
 *  or linked, in list order — what the score button opens, what the incipit
 *  draws, what a set takes of the tune. -1 when it has none. */
export function cardScoreIndex(attachments: Attachment[]): number {
  return attachments.findIndex(a => (a.type === 'file' && isAbcFile(a)) || isAbcLink(a));
}

export function decodeAbc(entry: FileEntry): string {
  const bytes = atob(entry.data);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  return new TextDecoder().decode(arr);
}

export function encodeAbc(text: string): string {
  return arrayBufferToBase64(new TextEncoder().encode(text).buffer);
}

/** One entry per `X:` header — a multi-tune file's blocks, in file order. */
export function splitAbcTunes(abc: string): string[] {
  const lines = abc.split('\n');
  const tunes: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^X:\s*\d+/.test(line) && current.length > 0) {
      tunes.push(current.join('\n'));
      current = [];
    }
    current.push(line);
  }
  if (current.length > 0) tunes.push(current.join('\n'));
  return tunes.filter(t => t.trim());
}

/** Where a file's tunes start among its blocks: 1 when the first block is not
 *  one but what the file opens with, `%abc-2.1` and its directives (ABC 2.1
 *  §2.2.2, the file header) — no `X:`, no key, and tunes after it. */
export function firstTuneBlock(blocks: readonly string[]): number {
  return blocks.length > 1 && !/^[XK]:/m.test(blocks[0]!) ? 1 : 0;
}

/** The block a file opens on: the ★ `preferredIndex`, else its first tune. */
export function openingBlock(blocks: readonly string[], preferredIndex: number | undefined): number {
  const first = firstTuneBlock(blocks);
  return Math.max(first, Math.min(blocks.length - 1, preferredIndex ?? first));
}

/** A version's `X:` number — what designates it in its file — or null for a
 *  block without one (a hand-made file's only tune, typically). Read where
 *  splitAbcTunes cuts: the block's first `X:` line with a number. */
export function abcVersionNumber(block: string): number | null {
  const m = /^X:\s*(\d+)/m.exec(block);
  return m ? parseInt(m[1]!, 10) : null;
}

/** The highest `X:` number among `blocks`, 0 for none: a new version takes
 *  the next, which collides with nothing even after deletions. */
export function maxVersionNumber(blocks: readonly string[]): number {
  let max = 0;
  for (const b of blocks) max = Math.max(max, abcVersionNumber(b) ?? 0);
  return max;
}

/** The header fields a fused block needs to carry over, plus the music itself.
 *  Deliberately lenient: our own generated blocks have a known shape, but a
 *  user's hand-made .abc attachment does not, and a missing field is simply
 *  one less thing to restate inline. */
interface AbcBlock {
  title: string;
  rhythm: string;
  meter: string;
  unitLength: string;
  key: string;
  tempo: string;
  music: string;
}

export function parseAbcBlock(block: string): AbcBlock {
  const field = (letter: string) => {
    const m = new RegExp(`^${letter}:\\s*(.*)$`, 'm').exec(block);
    return m ? m[1]!.trim() : '';
  };
  // `K:` closes the header: everything after that line is music, whatever it
  // looks like. That is the one structural rule of the ABC tune body.
  const lines = block.split('\n');
  const keyIndex = lines.findIndex(l => /^K:/.test(l));
  return {
    title: field('T'),
    rhythm: field('R'),
    meter: field('M'),
    unitLength: field('L'),
    key: field('K'),
    tempo: field('Q'),
    music: keyIndex === -1 ? '' : lines.slice(keyIndex + 1).join('\n').trim(),
  };
}

function tempoOf(block: AbcBlock): string {
  if (block.tempo) return block.tempo;
  return TUNE_TEMPOS[block.rhythm.trim().toLowerCase()] ?? '';
}

// ── Tuneset fusion ────────────────────────────────────────────────────────────

/** The ABC block a member tune contributes: its first ABC attachment, opened at
 *  the version the card itself is set to. Exactly the rule the viewer applies
 *  when you open that card's score, so the set can never show a different
 *  version from the tune. A linked score counts only once its caller has put
 *  its bytes in its place (attachmentList's resolvedMemberCards). */
function blockForTune(tune: Card): AbcBlock | null {
  const attachments = tune.content?.attachments ?? [];
  const attachment = attachments[cardScoreIndex(attachments)];
  if (!attachment || attachment.type !== 'file') return null;
  let blocks: string[];
  try { blocks = splitAbcTunes(decodeAbc(attachment)); } catch { return null; }
  if (blocks.length === 0) return null;
  return parseAbcBlock(blocks[openingBlock(blocks, attachment.preferredIndex)]!);
}

/** How many passes a set plays a tune. Absent means once. The ceiling dates
 *  from when the notation was written out in full for each pass (until
 *  2026-12-22, see fuseBlocks); it stays because nobody plays a tune more
 *  than that in a set, and a stored count above it is read as it. */
export const MAX_REPEAT = 8;

export function clampRepeat(repeat: number | undefined): number {
  if (typeof repeat !== 'number' || !Number.isFinite(repeat)) return 1;
  return Math.max(1, Math.min(MAX_REPEAT, Math.trunc(repeat)));
}

/** How many times a tune goes round in a set when the user has said nothing —
 *  three, by convention in Irish music. Sits here beside TUNE_TEMPOS rather
 *  than in the TheSession importer: it is how the music is played, not
 *  something that source says (TheSession records no repeats at all). */
export const DEFAULT_TUNE_REPEAT = 3;

/** The repeat count to stamp on a tune JOINING a set, for this user.
 *
 *  Every insertion path goes through this — adding a tune by hand, importing a
 *  set, and a refresh picking up a tune the set has gained — so the three
 *  cannot drift apart. It is a stamping value, never a display fallback: an
 *  entry already in a set keeps the number it was given, whatever this becomes
 *  later. */
export function defaultTuneRepeat(user: { defaultTuneRepeat?: number }): number {
  return clampRepeat(user.defaultTuneRepeat ?? DEFAULT_TUNE_REPEAT);
}

/** Escapes the two characters that would end an inline field or an annotation
 *  early. Tune names really do contain brackets ("The Kesh (jig)" is fine, but
 *  a stray `]` would truncate the part label). */
function safeLabel(text: string): string {
  return text.replace(/[[\]"]/g, '');
}

/** The whole set as ONE ABC tune: a single `X:` block whose tunes follow each
 *  other, separated by inline fields rather than by new headers.
 *
 *  Why one block rather than one per tune: abcjs applies an inline `[Q:]` to
 *  playback, not merely to the display (abc_midi_sequencer's tempoChanges are
 *  propagated to every voice, and the flattener rescales note durations from
 *  them), so a fused set plays each tune at its own tempo, continuously, under
 *  a single cursor. `[K:]` and `[M:]` are honoured the same way.
 *
 *  Each tune is a PART of that tune, and how many times it goes round is said
 *  by the header's play order, not by writing it out (2026-12-22, the user:
 *  the generated ABC has to stay readable outside Cadence). See fuseBlocks.
 *
 *  Returns null when the set has nothing at all to show. */
export function buildTunesetAbc(set: Card, cards: Record<string, Card>): string | null {
  const refs: CardRef[] = set.tunes ?? [];
  if (refs.length === 0) return null;

  // Resolve everything first: the header states the FIRST playable tune's
  // signature, so the emitting pass has to know it before it starts — otherwise
  // that tune restates inline what the header just said.
  const members = refs.map(ref => {
    const tune = resolveCardRef(ref, cards);
    const block = tune ? blockForTune(tune) : null;
    return {
      label: safeLabel(tune?.name || ref.title || '?'),
      block: block && block.music ? block : null,
      repeat: clampRepeat(ref.repeat),
    };
  });
  return fuseBlocks(set.name, members);
}

/** A set heard in an analysis, fused from the versions that were PLAYED: each
 *  tune's own ABC (a whole tune, header included), or null where none was
 *  recognised — that tune then keeps its place as a labelled bar of silence,
 *  exactly as in a set card's score. One pass each: a detection says nothing
 *  of repeats (2026-10-19). */
export function buildHeardSetAbc(title: string, tunes: Array<{ label: string; abc: string | null }>): string | null {
  if (tunes.length === 0) return null;
  return fuseBlocks(title, tunes.map(({ label, abc }) => {
    const block = abc ? parseAbcBlock(abc) : null;
    return { label: safeLabel(label || '?'), block: block && block.music ? block : null, repeat: 1 };
  }));
}

/** The names a part can have in a play order: ABC 2.1 §3.1.9 writes them as
 *  capital letters, and abc2midi reads nothing else (the first character of a
 *  body `P:`, A to Z). So a set says how its tunes go round for at most 26. */
const PART_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** A set's tunes as the parts of one tune, played in the header's order:
 *
 *    P: A3B3C        each tune a part, each part as many times as it goes round
 *    ...
 *    K: Edor
 *    P:A             where the first tune starts
 *    T:Cooley's      its name (§3.1.2: "the T: field can also be used within a
 *    <music>          tune to name parts of a tune")
 *    P:B
 *    T:The Wise Maid
 *    [K:D]           a signature that changes, restated where it changes
 *    <music>
 *
 *  Standard ABC: abc2midi plays it as written, and another program prints the
 *  order, each part's letter and its name. Cadence's abcjs plays it too (its
 *  patch, data/play-order.js), and prints it as it is read: each tune under its
 *  name, "×3" at the end of a tune played three times, no letters, no order.
 *
 *  Each part goes round its own repeats, and starts in the key, metre and tempo
 *  written where it starts, so a tune played again after itself needs nothing
 *  restated. Past 26 tunes there are no more letters: each tune is then played
 *  once, labelled by its name as a `[P:]` with no order. */
function fuseBlocks(
  title: string,
  members: Array<{ label: string; block: AbcBlock | null; repeat: number }>,
): string | null {
  const first = members.find(m => m.block)?.block;
  if (!first) return null;
  const ordered = members.length <= PART_LETTERS.length;

  // What the staff is already carrying, seeded from the header below so only
  // genuine changes are restated — a redundant signature on every tune would
  // clutter the score for nothing. After each tune, what its MUSIC left there:
  // one tune in twenty-odd of TheSession's ends in another key, metre or unit
  // than its header's, and the next tune took it (2026-12-28).
  const unitOf = (b: AbcBlock) => b.unitLength || defaultUnitLength(b.meter);
  const keyOf = (b: AbcBlock) => b.key || 'C';
  let curMeter = first.meter, curKey = keyOf(first), curTempo = tempoOf(first), curUnit = unitOf(first);
  // The tempo the last tune was given, for one that says none of its own.
  let lastTempo = curTempo;

  const order: string[] = [];
  const parts: string[] = [];
  members.forEach(({ label, block, repeat }, i) => {
    const letter = PART_LETTERS[i]!;
    const lines: string[] = ordered ? [`P:${letter}`, `T:${label}`] : [];
    const inline: string[] = ordered ? [] : [`[P:${label}]`];
    if (!block) {
      // A tune with no score keeps its PLACE: a labelled bar of silence, said
      // in words above the staff. Dropping it would silently shorten the set,
      // and a reader would have no way to know a tune was missing. Once: the
      // same silence again says nothing more.
      lines.push(`${inline.map(f => f + ' ').join('')}"^${safeLabel(NO_SCORE_LABEL)}" Z4 |`);
      order.push(letter);
      parts.push(lines.join('\n'));
      return;
    }
    // A tune with no metre of its own is free (`M:none`), not in the last one's.
    if (block.meter !== curMeter) inline.push(`[M:${block.meter || 'none'}]`);
    if (unitOf(block) !== curUnit) inline.push(`[L:${unitOf(block)}]`);
    if (keyOf(block) !== curKey) inline.push(`[K:${keyOf(block)}]`);
    const tempo = tempoOf(block) || lastTempo;
    if (tempo && tempo !== curTempo) inline.push(`[Q:${tempo}]`);
    lastTempo = tempo;
    const left = lastFields(block.music);
    curMeter = left.get('M') ?? block.meter;
    curUnit = left.get('L') ?? unitOf(block);
    curKey = left.get('K') ?? keyOf(block);
    curTempo = left.get('Q') ?? tempo;
    if (inline.length > 0) lines.push(inline.join(' '));
    lines.push(partFieldsAsText(block.music));
    order.push(repeat > 1 ? `${letter}${repeat}` : letter);
    parts.push(lines.join('\n'));
  });

  const header = [
    'X: 1',
    `T: ${title}`,
    ordered ? `P: ${order.join('')}` : null,
    first.meter ? `M: ${first.meter}` : null,
    `L: ${unitOf(first)}`,
    tempoOf(first) ? `Q: ${tempoOf(first)}` : null,
    `K: ${first.key || 'C'}`,
  ].filter(Boolean).join('\n');

  return `${header}\n${parts.join('\n')}\n`;
}

/** The unit a tune that writes no `L:` is in, by ABC 2.1 §3.1.7: a sixteenth
 *  under 3/4, else an eighth. */
function defaultUnitLength(meter: string): string {
  const m = /^\s*(\d+)\s*\/\s*(\d+)/.exec(meter);
  return m && Number(m[1]) / Number(m[2]) < 0.75 ? '1/16' : '1/8';
}

/** The last value each field is given inside a tune's music, on a line of its
 *  own or inline: what the staff is carrying once the tune has been played. */
function lastFields(music: string): Map<string, string> {
  const last = new Map<string, string>();
  for (const raw of fieldAwareLines(music)) {
    const line = withoutComment(raw).trim();
    const field = FIELD_LINE.exec(line);
    if (field) { last.set(field[1]!, field[2]!.trim()); continue; }
    for (const f of line.matchAll(INLINE_FIELD)) last.set(f[0][1]!, f[0].slice(3, -1).trim());
  }
  return last;
}

/** A line of music without the comment that ends it. A `%` is one unless it is
 *  escaped, or written inside quotes: an annotation may say "50%". */
function withoutComment(line: string): string {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (c === '%' && !quoted) return line.slice(0, i);
  }
  return line;
}

/** A tune's own `P:` fields, turned into text above the staff where they were.
 *
 *  In a set, each tune is a part of the play order: a `P:` left inside one
 *  would be one more part to it — abc2midi stops the tune there and goes on to
 *  the next part of the order, and Cadence's abcjs does the same. 76 of
 *  TheSession's 56 009 settings have one ("P: Part A", "P: take 1", "[P:B]").
 *  As text, its name still shows.
 *
 *  An annotation has to come before a note or a bar line: written before an
 *  inline field (`"^A" [K:D]`) abcjs fails to read the line. So it goes after
 *  the inline fields that follow the `P:`, and a `P:` on its own line is held
 *  until the next line of music. Lines are read as the incipit reads them
 *  (fieldAwareLines, FIELD_LINE): a `|:P:A` is a field too. */
function partFieldsAsText(music: string): string {
  const annotation = (text: string) => {
    const clean = safeLabel(text.trim());
    return clean ? `"^${clean}" ` : '';
  };
  const out: string[] = [];
  let pending = '';
  for (const raw of fieldAwareLines(music)) {
    // Without its \r (TheSession's lines end in \r\n), which `.` does not match.
    const field = FIELD_LINE.exec(raw.replace(/\r$/, ''));
    if (field && field[1] === 'P') {
      pending += annotation(field[2]!);
      continue;
    }
    let line = raw.replace(/\[P:([^\]]*)\]((?:\s*\[[A-Za-z]:[^\]]*\])*)\s*/g,
      (_m, text: string, fields: string) => `${fields.trim()}${fields.trim() ? ' ' : ''}${annotation(text)}`);
    if (pending && line.trim() && !field && !/^\s*%/.test(line)) {
      const lead = /^(?:\s*\[[A-Za-z]:[^\]]*\])*\s*/.exec(line)![0];
      line = `${lead}${lead && !/\s$/.test(lead) ? ' ' : ''}${pending}${line.slice(lead.length)}`;
      pending = '';
    }
    out.push(line);
  }
  return out.join('\n');
}

// ── Incipits ─────────────────────────────────────────────────────────────────
// The first couple of bars of a tune, and nothing else: what a player needs in
// a session to remember how the next one starts, without opening anything.
// Asked for from the field (2026-09-10) — "je veux juste un rappel de comment
// les morceaux commencent" — and a standard object, not a niche one: an incipit
// is how tunes have been catalogued and recognised for as long as they have
// been written down.
//
// Two bars because that is both the convention and, here, the right length:
// the request was "the first twelve notes", which at L:1/8 is 1.5 bars of a
// reel and exactly 2 of a jig.

export const INCIPIT_BARS = 2;

/** Every bar line ABC can write, including the repeat forms.
 *
 *  LONGEST FIRST, because JavaScript alternation takes the first branch that
 *  matches, not the longest: with `\|\|` before `\|\|:`, a `||:` was eaten as
 *  `||` and left a bare `:` glued to the next note. Caught by running this
 *  over TheSession's 55 288 settings, not by reading it. */
const BAR_LINE = /(\|\|:|:\|\||\|\]|\[\||::|\|:|:\||\|\||\|)/;

/** Duration of a stretch of music, counted in units of `L:`.
 *
 *  Deliberately lenient: anything it cannot read contributes nothing, which
 *  can only make a stretch look SHORTER than it is. That bias is the safe one
 *  — the single thing this feeds is "is the opening stretch a pickup?", and
 *  the fallback for a wrong answer is showing one extra half-bar, never a
 *  broken score.
 *
 *  Measured against TheSession's whole corpus (55 285 settings): reads 91.5%
 *  of them cleanly, which is what makes the pickup rule below worth having. */
export function abcDurationUnits(music: string): number {
  const stripped = music
    .replace(/"[^"]*"/g, '')        // chord symbols and annotations
    .replace(/![^!]*!/g, '')        // decorations
    .replace(/\{[^}]*\}/g, '')      // grace notes: ornament, no duration
    .replace(/\[[A-Za-z]:[^\]]*\]/g, '')  // inline fields
    .replace(/[()\-~.]/g, '');      // slurs, ties, staccato
  let total = 0;
  const token = /(\[[^\]]+\]|[A-Ga-gxzZ][,']*)(\d*)(\/+)?(\d*)/g;
  let m: RegExpExecArray | null;
  while ((m = token.exec(stripped)) !== null) {
    const num = m[2] ? parseInt(m[2], 10) : 1;
    let den = 1;
    if (m[3]) den = m[4] ? parseInt(m[4], 10) : Math.pow(2, m[3].length);
    total += num / den;
  }
  return total;
}

/** How many `L:` units fill one bar of `meter`, or null when unreadable. */
function barUnits(meter: string, unitLength: string): number | null {
  // The two meters ABC writes as symbols: common time and cut time.
  const m = meter.trim();
  if (m === 'C') return barUnits('4/4', unitLength);
  if (m === 'C|') return barUnits('2/2', unitLength);
  const [mn, md] = meter.split('/').map(n => parseInt(n, 10));
  const [un, ud] = (unitLength || '1/8').split('/').map(n => parseInt(n, 10));
  if (!mn || !md || !un || !ud) return null;
  return (mn / md) / (un / ud);
}

/** The opening of a piece of music: its pickup, if it has one, plus `bars`
 *  full bars.
 *
 *  The pickup is KEPT, not counted. 37.4% of TheSession's settings start with
 *  one (59.9% of the 3/4s) — measured, not guessed — and it is the half-bar a
 *  player actually needs to come in on. Cutting "at the second bar line"
 *  would have been wrong on more than a third of the corpus, and wrong in the
 *  way that matters most.
 *
 *  Repeat marks are dropped: an incipit ends mid-tune, so a `|:` kept here
 *  would open a repeat nothing ever closes. */
export function musicIncipit(music: string, meter: string, unitLength: string, bars = INCIPIT_BARS): string {
  // Inline fields are set aside while the bars are split, then put back:
  // `[M:C|]` holds a bar line of its own, and `[K:D]` would otherwise be
  // half-eaten by the `[|` branch.
  const fields: string[] = [];
  const masked = inlineFieldLines(music).replace(INLINE_FIELD, f => `\u0000${fields.push(f) - 1}\u0000`);
  const unmask = (s: string) => s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => fields[Number(i)]!);
  const pieces = masked.split(BAR_LINE).map(s => s.trim()).filter(s => s.length > 0);
  // Odd indices are the separators the split kept; even ones are music.
  const segments: string[] = [];
  for (const piece of pieces) {
    if (BAR_LINE.test(piece) && /^[|:\][]+$/.test(piece)) continue;
    // One line: a line break inside a bar — left there by a field line made
    // inline, or a source that breaks lines mid-bar — is a second staff to
    // abcjs, and an incipit is one short staff.
    if (piece) segments.push(unmask(piece).replace(/\s*\n\s*/g, ' '));
  }
  if (segments.length === 0) return music.trim();

  const out: string[] = [];
  let taken = 0;
  let meterNow = meter;
  let unitNow = unitLength;
  // Fields with no music after them before the next bar line: they ride with
  // the next stretch rather than standing as a bar of their own.
  let carried = '';
  for (const segment of segments) {
    for (const f of segment.matchAll(INLINE_FIELD)) {
      const [letter, value] = [f[0][1], f[0].slice(3, -1).trim()];
      if (letter === 'M') meterNow = value;
      if (letter === 'L') unitNow = value;
    }
    if (segment.replace(INLINE_FIELD, '').trim() === '') { carried = `${carried} ${segment}`.trim(); continue; }
    const full = barUnits(meterNow, unitNow);
    // A short OPENING stretch is a pickup: it comes along for free, and the
    // count of real bars starts after it. Anywhere else, a short stretch is
    // just a bar this parser could not read, and it counts.
    const isPickup = out.length === 0 && full !== null && abcDurationUnits(segment) < full * 0.9;
    out.push(carried ? `${carried} ${segment}` : segment);
    carried = '';
    if (!isPickup) taken++;
    if (taken >= bars) break;
  }
  return `${out.join(' | ')} |`;
}

/** An inline field: `[M:6/8]`, `[K:Ador]`. Not a chord — `[CEG]` has no colon
 *  after its first letter. */
const INLINE_FIELD = /\[[A-Za-z]:[^\]]*\]/g;

/** The fields that change how the following notes READ, and so survive into an
 *  incipit; the rest (voices, parts, words, notes) are dropped from it. `U:`
 *  because it defines what a letter in the music means (`U:w=!wedge!`). */
const READING_FIELDS = new Set(['M', 'L', 'K', 'U']);

/** A field written straight after a bar or repeat mark, on the same line —
 *  `|:P:A`, `|:S:`. Not ABC strictly speaking, but in TheSession's scores, and
 *  read as a field by abcjs. Never `[`, which opens an inline field. */
const BARS_THEN_FIELD = /^((?:\|\||\|:|:\||::|\||:)+)\s*([A-Zmrsw]:(?![|:]).*)$/;

/** The music's lines, with a field glued to an opening bar mark put on a line
 *  of its own. */
function fieldAwareLines(music: string): string[] {
  return music.split('\n').flatMap((line) => {
    const m = BARS_THEN_FIELD.exec(line.trim());
    return m ? [m[1]!, m[2]!] : [line];
  });
}

/** A line holding nothing but bar and repeat marks. */
const BARS_ONLY = /^[|:\][\s]+$/;

/** The music with its field lines turned into inline fields — how abcjs reads
 *  them in the full score: from that point on — or dropped, along with
 *  comments: at the end of a line too, where one would hide all the music
 *  joined after it.
 *
 *  Left as lines, an incipit glued them to the bars that follow it
 *  (`M:12/8 | E2 E GFE…`), and abcjs then read that whole line as a field,
 *  holding no notes at all: an empty incipit. 754 of TheSession's 55 532
 *  settings (2026-10-15, found by a user on tune 562, version 9). */
function inlineFieldLines(music: string): string {
  return fieldAwareLines(music).flatMap((line) => {
    const music = withoutComment(line);
    const t = music.trim();
    if (!t && line.trim()) return [];
    const f = FIELD_LINE.exec(t);
    if (!f) return [music];
    return READING_FIELDS.has(f[1]!) ? [`[${f[1]}:${f[2]!.trim()}]`] : [];
  }).join('\n');
}

/** The field lines that open the music, before its first note, as letter →
 *  value, and the music after them. TheSession lets a setting restate its own
 *  meter, unit or key there (`M:12/8` under a waltz's 3/4), and that is the
 *  setting's real one. */
function leadingFields(music: string): { fields: Map<string, string>; rest: string } {
  const lines = fieldAwareLines(music);
  const fields = new Map<string, string>();
  let i = 0;
  for (; i < lines.length; i++) {
    const t = withoutComment(lines[i]!).trim();
    // An opening `|:` before the fields says nothing an incipit keeps: it
    // drops repeat marks anyway.
    if (t === '' || BARS_ONLY.test(t)) continue;
    const f = FIELD_LINE.exec(t);
    if (!f) break;
    fields.set(f[1]!, f[2]!.trim());
  }
  return { fields, rest: lines.slice(i).join('\n') };
}

/** The only header fields an incipit keeps: the ones that change how the
 *  notes are READ. Everything else a score carries — its title, its rhythm,
 *  its source URL, who transcribed it, the notes and the discography — is
 *  printed by abcjs around the staff, and around two bars that is several
 *  lines of prose wrapped about three centimetres of music. The card already
 *  says which tune this is. */
const INCIPIT_HEADER_FIELDS = /^[XMLKQ]:/;

/** The same, for a complete ABC tune: header trimmed to the essentials, body
 *  cut to its opening.
 *
 *  The tempo is RESTATED rather than passed through. Most of TheSession's
 *  scores carry no `Q:` at all — their speed is implied by `R: reel`, and
 *  `tempoOf` is what turns that into a number. Since the trimming above drops
 *  `R:`, an incipit that merely kept whatever `Q:` it found would be played
 *  at abcjs's default, which is not that reel. */
export function abcIncipit(abc: string, bars = INCIPIT_BARS): string {
  const block = parseAbcBlock(abc);
  if (!block.music) return abc;
  const lines = abc.split('\n');
  const keyIndex = lines.findIndex(l => /^K:/.test(l));
  if (keyIndex === -1) return abc;
  const tempo = tempoOf(block);
  const header = lines
    .slice(0, keyIndex + 1)
    .filter(l => INCIPIT_HEADER_FIELDS.test(l) && !/^Q:/.test(l));
  // The music's own opening fields win over the header's: they are the
  // setting's real meter, unit and key. Restated IN the header, rather than
  // left as a change at the first note, which would draw a 3/4 and a 12/8 side
  // by side at the head of two bars of 12/8.
  const { fields, rest } = leadingFields(block.music);
  let { meter, unitLength } = block;
  for (const letter of READING_FIELDS) {
    const value = fields.get(letter);
    if (value === undefined) continue;
    if (letter === 'M') meter = value;
    if (letter === 'L') unitLength = value;
    const at = header.findIndex(l => l.startsWith(`${letter}:`));
    if (at !== -1) header[at] = `${letter}: ${value}`;
    // Before K:, the last line, which closes the header.
    else header.splice(Math.max(0, header.length - 1), 0, `${letter}: ${value}`);
  }
  // Before K:, which closes the header — a field after it is music.
  if (tempo) header.splice(Math.max(0, header.length - 1), 0, `Q: ${tempo}`);
  return `${header.join('\n')}\n${musicIncipit(rest, meter, unitLength, bars)}\n`;
}

/** Shown above the staff where a tune has no score. Not translated: it lives
 *  inside a downloadable, shareable ABC file, which has one form for everyone —
 *  the same reason the rest of the notation is not localised either. */
const NO_SCORE_LABEL = 'no score';

/** Placeholder name STORED on a set's generated attachment. Never displayed —
 *  the row derives its label from the set's current name — and never used to
 *  identify the attachment either; `generatedBy` does that, since a user could
 *  give this same name to a file of their own. */
export const TUNESET_ABC_NAME = 'ABC';

/** What the row shows and a download is called: the set's name, as a filename.
 *  A set's name contains slashes by construction ("Cooley's / The Wise Maid"),
 *  which no filesystem accepts, so the separators become dashes. */
export function tunesetAbcFileName(setName: string): string {
  return `${sanitizeFileBase(setName) || 'set'}.abc`;
}

export function tunesetAbcEntry(set: Card, cards: Record<string, Card>): FileEntry | null {
  const abc = buildTunesetAbc(set, cards);
  return abc === null ? null : {
    name: TUNESET_ABC_NAME,
    mimeType: 'text/vnd.abc',
    data: encodeAbc(abc),
  };
}

// ── The stored placeholder ───────────────────────────────────────────────────
// One builder and one test, used by every path that gives a set its score: the
// TheSession importer, the "+" menu on a card's attachments, and the automatic
// addition on a manual type change. The shape is load-bearing (`generatedBy`
// is what makes the row non-editable, unique and rebuilt at display time), so
// it is written once rather than in four places that could drift.

/** The attachment a set carries to say "show my fused score". Empty by
 *  design — the notation is rebuilt by `tunesetAbcEntry` whenever it is
 *  shown, so it can never lag behind a tune being renamed or reordered. */
export function tunesetAbcPlaceholder(): Attachment {
  return {
    type: 'file', name: TUNESET_ABC_NAME, mimeType: 'text/vnd.abc',
    data: '', generatedBy: 'tuneset',
  };
}

/** Whether a card turning into a set gets its score along with it, when the
 *  user has said nothing.
 *
 *  Absence means YES, so — the `syncAudioByDefault` lesson — the setting must
 *  write BOTH values explicitly (a refusal stored as "absent" would read back
 *  as a yes), and every read must come through here rather than through a bare
 *  `!!user.addTunesetAbcOnConvert`, which is how a checkbox ends up showing
 *  the opposite of what the app does. */
export const ADD_TUNESET_ABC_BY_DEFAULT = true;

/** Which face a score opens on. The stave, unless the user says otherwise:
 *  notation is what a score IS to almost everyone who opens one, and the
 *  source is a tool for the few who edit it.
 *
 *  One reader for two very different screens — the full viewer's Sheet/ABC
 *  tabs and the two-bar incipit's little switch. Neither writes it back when
 *  its own switch is used: the setting says where a score OPENS, and a viewer
 *  that quietly rewrote it would turn one glance at the source into a new
 *  default nobody chose. */
export const ABC_OPEN_MODE_DEFAULT: AbcOpenMode = 'sheet';

export function abcOpenMode(user: { abcOpenMode?: AbcOpenMode }): AbcOpenMode {
  return user.abcOpenMode ?? ABC_OPEN_MODE_DEFAULT;
}

/** Whether the ABC face checks the text as it is typed. Off unless asked for
 *  (the user, 2026-10-19): most of what abcjs warns about is harmless, and a
 *  strip of warnings over every score from TheSession read as "this tune is
 *  broken" to people who only wanted to read it. Absence means NO, so the
 *  setting stores `true` or nothing. */
export function showAbcSyntaxCheck(user: { abcShowSyntaxCheck?: boolean }): boolean {
  return user.abcShowSyntaxCheck === true;
}

/** The Play-along offers the file's version being played when it is not the
 *  one on screen (2026-11-01, the user: an option, on by default). Absent =
 *  on; turning it off is written as an explicit `false`. */
export function suggestPlayedVersion(user: { abcSuggestPlayedVersion?: boolean }): boolean {
  return user.abcSuggestPlayedVersion !== false;
}

/** `stripForRender`, line for line: a dropped field becomes a comment line
 *  instead of disappearing, so line N of the result is line N of the input —
 *  which is what lets a warning's line number be found again in the text. */
export function blankForRender(abc: string): string {
  return abc.split('\n').map(l => (STRIPPED_FOR_RENDER.test(l) ? '%' : l)).join('\n');
}

/** abcjs's own marker around the character it blames, in every warning it
 *  writes (abc_parse.js, `warn`). */
const WARNING_MARK = /<span[^>]*>([\s\S]*?)<\/span>/;

const unescapeWarning = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Where in the parsed text an abcjs warning points, as a line (0-based) and
 *  a column — or null when it cannot be placed.
 *
 *  Every warning abcjs writes is "Music Line:N:C: message:  context", N
 *  counted from 1 in the string it was given and C from 1 — but C is counted
 *  in whatever piece of the line the parser was holding, which for a header
 *  field is its value alone ("K: Zzz" blames column 2, the Z of " Zzz").
 *  The context it quotes (up to 64 characters either side of the culprit) is
 *  what settles it: the column is taken as given when the text agrees with
 *  the quote there, and the quote is looked for in the line otherwise.
 *  Measured on abcjs 6.7.0. */
export function locateAbcWarning(lines: string[], warning: string): { line: number; col: number } | null {
  const head = /^Music Line:(\d+):(\d+): [\s\S]*?: {2}([\s\S]*)$/.exec(warning);
  if (!head) return null;
  const line = parseInt(head[1]!, 10) - 1;
  const text = lines[line];
  if (text === undefined) return null;
  const quote = head[3]!;
  const mark = WARNING_MARK.exec(quote);
  if (!mark) return null;
  const before = unescapeWarning(quote.slice(0, mark.index));
  const after = unescapeWarning(quote.slice(mark.index + mark[0].length));
  // "SPACE" is abcjs's word for a blank, or for the end of the line.
  const culprit = mark[1] === 'SPACE' ? ' ' : unescapeWarning(mark[1]!);
  const col = parseInt(head[2]!, 10) - 1;
  const fits = (at: number) =>
    text.slice(at - before.length, at) === before &&
    (text.slice(at, at + culprit.length) === culprit || (culprit === ' ' && at >= text.length));
  if (col >= 0 && fits(col)) return { line, col };
  for (const probe of [before + culprit + after, before + culprit]) {
    if (!probe.trim()) continue;
    const at = text.indexOf(probe);
    if (at >= 0) return { line, col: at + before.length };
  }
  return null;
}

/** Where a word of ABC music ends: a blank, or a bar line. */
const WARNING_WORD_END = /[\s|]/;

/** What to underline in `text` for a warning placed at `line`/`col`: the word
 *  around it, between blanks and bar lines — one character is a single wave,
 *  too small to see — or the blank or bar itself when that is what it blames. */
export function abcWarningRange(text: string, line: number, col: number): [number, number] | null {
  const lines = text.split('\n');
  if (line < 0 || line >= lines.length) return null;
  let start = 0;
  for (let i = 0; i < line; i++) start += lines[i]!.length + 1;
  const own = lines[line]!;
  if (own.length === 0) return null;
  const at = Math.min(col, own.length - 1);
  if (WARNING_WORD_END.test(own[at]!)) return [start + at, start + at + 1];
  let a = at, b = at + 1;
  while (a > 0 && !WARNING_WORD_END.test(own[a - 1]!)) a--;
  while (b < own.length && !WARNING_WORD_END.test(own[b]!)) b++;
  return [start + a, start + b];
}


/** The swing settings offered, and what each one is called.
 *
 *  The numbers are abcjs's own scale (`addSwing` in create-synth.js, read
 *  rather than guessed): 50 is straight, 66 is the 2:1 triplet feel, 60 sits
 *  between at 3:2, and 75 — a dotted eighth against a sixteenth — is where
 *  abcjs clamps. Four steps rather than a slider: these are the feels this
 *  music is actually played with, and a hornpipe is not "63 % swung".
 *
 *  `labelKey` rather than a label, so the list stays a data structure the i18n
 *  key check can see.
 *
 *  Named by how much they swing rather than by a rhythm (2026-10-22): it is an
 *  indication of feel, and each one's icon is a gauge — see SwingGlyph. The
 *  ORDER is the cycle the button walks, and the icon's level is the index. */
export const SWING_CHOICES: Array<{ value: number; labelKey: string }> = [
  { value: 50, labelKey: 'fileViewer.abc.swing.straight' },
  { value: 60, labelKey: 'fileViewer.abc.swing.light' },
  { value: 66, labelKey: 'fileViewer.abc.swing.medium' },
  { value: 75, labelKey: 'fileViewer.abc.swing.strong' },
];

/** The setting one press away, `d` = 1 forward, −1 back, wrapping round. */
export function stepSwingChoice(value: number, d: 1 | -1): number {
  const i = SWING_CHOICES.findIndex(c => c.value === value);
  const n = SWING_CHOICES.length;
  return SWING_CHOICES[((i < 0 ? 0 : i) + d + n) % n]!.value;
}

/** Whether this metre can be swung at all.
 *
 *  X/4 by abcjs (reels, hornpipes, polkas, marches, barndances): its
 *  `addSwing` delays a note on an odd half-beat. Compound X/8 — jigs, slip
 *  jigs, slides — by jigSwing.ts since 2026-10-22: abcjs takes the beat to be
 *  an EIGHTH there and swings semiquavers, which a jig has none of, so the
 *  three-quaver swing is done on its note map instead. Anything else (5/8,
 *  3/2…) has neither, and a control that does nothing is worse than one that
 *  is not offered. Must agree with swingAudioParams. */
export function meterCanSwing(meter: string): boolean {
  const m = /^\s*(\d+)\s*\/\s*(\d+)/.exec(meter);
  if (!m) return true;                    // unstated: do not take the control away
  const num = parseInt(m[1]!, 10);
  const den = parseInt(m[2]!, 10);
  return den === 4 || (den === 8 && num % 3 === 0);
}

/** The same for a whole tune: any of the metres it goes through, since each is
 *  swung on its own (meterSections.ts) — a set may open on a 3/2. */
export function tuneCanSwing(abc: string): boolean {
  const { meter, music } = parseAbcBlock(abc);
  const inline = music.match(/^M:.*$|\[M:[^\]]*\]/gm) ?? [];
  return [meter, ...inline.map(f => f.replace(/^\[?M:/, ''))].some(meterCanSwing);
}

export const NO_SWING = 50;

/** The swing a score OPENS with — set in the playback preferences only. */
export function abcSwingAtOpen(user: { abcSwingAtOpen?: number }): number {
  const stored = user.abcSwingAtOpen;
  if (typeof stored !== 'number' || !Number.isFinite(stored)) return NO_SWING;
  // Clamped against the offered values, like the density: this comes back from
  // a synced blob another bundle may have written.
  return SWING_CHOICES.some(c => c.value === stored) ? stored : NO_SWING;
}

/** The paper a score is drawn on, and the ink that goes with it.
 *
 *  Absent means the app's theme decides, which is the honest default: a viewer
 *  that opened a white sheet inside a dark app was the one place in Cadence
 *  that ignored the theme — the incipit on the very same card has always drawn
 *  its notation in `currentColor`, because that is abcjs 6's own default for
 *  `foregroundColor`. An explicit value is a choice the user made and wins
 *  over the theme, in both directions. */
export function abcPaper(user: { abcPaper?: AbcPaper }): AbcPaper {
  if (user.abcPaper) return user.abcPaper;
  return paperForTheme();
}

/** The paper that goes with the app's own theme — the default, and its own
 *  entry in the settings ("Thème") so it can be chosen back.
 *
 *  Green maps to sepia rather than to white: it is the warm theme, and a sheet
 *  of pure white in it is the same jarring slab that the dark theme had. */
export function paperForTheme(): AbcPaper {
  const theme = getTheme();
  if (theme === 'dark') return 'dark';
  if (theme === 'green') return 'sepia';
  return 'white';
}

/** What the paper SETTING says, as opposed to what it resolves to: `theme`
 *  when the user has not pinned one, which is stored as the field being
 *  absent. Two readers because the selector has four entries and the score has
 *  three papers. */
export const ABC_PAPER_AUTO = 'theme';

export function abcPaperSetting(user: { abcPaper?: AbcPaper }): string {
  return user.abcPaper ?? ABC_PAPER_AUTO;
}

/** The smallest a score may be drawn to keep the lines of its ABC whole, in
 *  percent of the normal size (engraveScore's `minScale`). The choices offered
 *  are these; 100 never shrinks, which is how every score was drawn before.
 *
 *  80 by default (the user, 2026-12-17), from the engravers' staff sizes:
 *  the normal size here, ~26 CSS px at the phone's 90 % zoom, is the screen
 *  equivalent of a part's 7 mm staff (rastral 3) — the CSS pixel being 1/96 in
 *  as seen from 71 cm, a music stand's distance — and 80 % is rastral 6's
 *  5,5 mm. Below, the sizes of a conductor's dense score (rastral 8, 3,7 mm,
 *  ~55 %), meant to be read more than played from. Measured the same day on a
 *  390 px phone (the test page): jigs kept whole from 70 %, most reels only
 *  near 55 %, which is TheSession's size there.
 *
 *  40 added on 2026-12-22, below any engraver's size, for the reels written
 *  five bars to a line (a first ending and the second on the same line, as in
 *  the Wissahickon Drive, thesession.org/tunes/1769): those need ~44 % to stay
 *  whole on a phone. 30 and 0 the same day, the user's: 0 for "always keep
 *  the lines whole", at whatever size that takes — an ABC with a whole part
 *  on one line is then drawn tiny, which is what was chosen. A bundle without
 *  them reads a stored 40, 30 or 0 as the default. 55 taken out the same day
 *  (the user), with that much room below it. */
export const MIN_NOTE_PERCENTS = [100, 90, 80, 70, 60, 50, 40, 30, 0];
export const DEFAULT_MIN_NOTE_PERCENT = 80;

export function abcMinNotePercent(user: { abcMinNotePercent?: number }): number {
  const stored = user.abcMinNotePercent;
  // Clamped against the offered values: this comes back from a synced blob
  // another bundle may have written. A size no longer offered (55, chosen
  // between 2026-12-17 and 12-22) reads as the nearest one above it: never
  // smaller than its user accepted. Read so, not rewritten: the stored choice
  // stays theirs.
  if (typeof stored !== 'number' || !(stored >= 0 && stored <= 100)) return DEFAULT_MIN_NOTE_PERCENT;
  return MIN_NOTE_PERCENTS.filter(p => p >= stored).at(-1)!;
}

/** Paper colour, ink colour, and the colours the playback cursor and the
 *  bookmark take on it.
 *
 *  The cursor is not one colour for all three: the rose the viewer has always
 *  used reads well on white and on sepia, and washes out against the dark
 *  surface, where a lighter tint of the same hue carries better. The passage's
 *  bounds are green (its start) and blue (its end) for the opposite reason —
 *  they sit on the staff while the cursor runs past them, and must never be
 *  mistaken for it (the user's colours, 2026-10-15). */
export const ABC_PAPERS: Record<AbcPaper, { paper: string; ink: string; cursor: string; boundIn: string; boundOut: string }> = {
  dark:  { paper: '#141414', ink: '#e8e8e8', cursor: '#fb7185', boundIn: '#4ade80', boundOut: '#60a5fa' },
  sepia: { paper: '#f6efe2', ink: '#2b2418', cursor: '#be123c', boundIn: '#15803d', boundOut: '#1d4ed8' },
  white: { paper: '#ffffff', ink: '#111111', cursor: '#e11d48', boundIn: '#16a34a', boundOut: '#2563eb' },
};

export function addTunesetAbcOnConvert(user: { addTunesetAbcOnConvert?: boolean }): boolean {
  return user.addTunesetAbcOnConvert ?? ADD_TUNESET_ABC_BY_DEFAULT;
}

/** Gives a card that has just BECOME a set its score, if the user wants it.
 *
 *  Called from the two manual conversions only — the card view's type selector
 *  and the library's bulk type change — and deliberately NOT from `commitState`
 *  or any normalisation: this describes what happens at the moment of the
 *  change, not an invariant to maintain. Enforcing it continuously would put
 *  the attachment back on every existing set, including the ones somebody
 *  removed it from on purpose.
 *
 *  Idempotent anyway, so a set that already shows its score never gains a
 *  second row. */
export function addTunesetAbcOnBecomingSet(card: Card, user: { addTunesetAbcOnConvert?: boolean }): void {
  if (!isTuneset(card)) return;
  if (!addTunesetAbcOnConvert(user)) return;
  if (hasTunesetScore(card.content.attachments)) return;
  card.content.attachments.push(tunesetAbcPlaceholder());
}
