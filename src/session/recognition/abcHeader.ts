// ── A card's ABC written without all of its header ───────────────────────────
// The reader of contours (abcContour.ts) wants what abc2midi wants, an `X:`
// line and a `K:` it can read. abcjs does without either: a tune typed by
// hand, or pasted from a message, is drawn and played with no `X:`, no `K:`,
// or a `K:g`. Such a card was never recognised, and nothing said so (until
// 2026-12-29). The text is completed as abcjs reads it, and with no more than
// that: a key abcjs cannot read — `K:g` may mean G major or G minor — is no
// key at all for it, no sharp and no flat.
// No DOM, nothing imported: read by the page (cardIndexSource.ts) and by the
// recognition worker (abcContour.ts).

const FIELD_LINE = /^\s*(%|[A-Za-z+]:)/;
/** What stands in a music line without being its notes: quoted text,
 *  decorations, grace notes, inline fields, a comment. */
const ASIDES = /"[^"]*"|![^!\s|]*!|\+[^+\s|]*\+|\{[^}]*\}|\[[A-Za-z]:[^\]]*\]|%.*$/g;
const NOTES_ONLY = /^[A-Ga-gxzZHLMPSTuvyO\d\s,'^_=/|:[\]()<>.~&*`$\\-]+$/;

/** Whether a line of a text with no `K:` is one of music, not of words: bar
 *  lines, notes, and nothing a tune's line does not hold. */
function isMusicLine(line: string): boolean {
  const bare = line.replace(ASIDES, '');
  return bare.includes('|') && NOTES_ONLY.test(bare) && (bare.match(/[A-Ga-g]/g)?.length ?? 0) >= 4;
}

/** The line the music starts on in a text with no `K:` line: the first that is
 *  neither blank nor a field, when it reads as music; -1 otherwise. */
function musicStart(lines: string[]): number {
  const first = lines.findIndex(l => l.trim() !== '' && !FIELD_LINE.test(l));
  return first !== -1 && isMusicLine(lines[first]!) ? first : -1;
}

/** Whether a tune's text without a `K:` line holds music all the same. */
export function hasMusicWithoutKey(abc: string): boolean {
  const lines = abc.split('\n');
  return !lines.some(l => /^K:/.test(l)) && musicStart(lines) !== -1;
}

/** The texts to read in turn in place of one the reader made nothing of, each
 *  completed a little more: the `X:` it lacks, then no accidentals (`K:C`) for
 *  the key it lacks or that cannot be read. */
export function completedAbc(abc: string): string[] {
  const numbered = /^\s*X:/m.test(abc) ? abc : `X:1\n${abc}`;
  const lines = numbered.split('\n');
  const key = lines.findIndex(l => /^\s*K:/.test(l));
  const music = key === -1 ? musicStart(lines) : -1;
  if (key !== -1) lines[key] = 'K:C';
  else if (music !== -1) lines.splice(music, 0, 'K:C');
  else return [];
  return [...(numbered === abc ? [] : [numbered]), lines.join('\n')];
}
