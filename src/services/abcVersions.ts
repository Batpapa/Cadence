import { firstTuneBlock, splitAbcTunes } from './abcService';

// ── A card's ABC file, as the score viewer edits it ─────────────────────────
// The viewer's versions are the file's tunes, and only them: what a file from
// another program opens with (`%abc-2.1`, `%%titlefont…`, what ABC calls the
// file header) was counted as a first version without music. And their line
// ends are a textarea's, one character: in a file made on Windows, the note
// under the caret was not the one lit on the stave (2026-12-28).

export interface AbcFile {
  text: string;
  /** The versions, in file order. */
  tunes: string[];
  /** Where the first one sits among splitAbcTunes' blocks. What is STORED of a
   *  version — the ★ `preferredIndex` — counts those, and goes on doing so:
   *  other devices, on an older bundle, read the same number. */
  offset: number;
  /** The file with these versions in it. One left as it was is written as it
   *  was, line ends included: the text of a version is what a detection finds
   *  it by (cardIndex.ts, abcVersionHash). */
  write: (tunes: readonly string[]) => string;
}

export function readAbcFile(text: string): AbcFile {
  const blocks = splitAbcTunes(text);
  const offset = firstTuneBlock(blocks);
  const header = blocks.slice(0, offset);
  const asWritten = new Map<string, string>();
  const tunes = blocks.slice(offset).map((block) => {
    // The \r at the very end is of the line break the split took.
    const tune = block.replace(/\r$/, '').replace(/\r\n?/g, '\n');
    if (tune !== block) asWritten.set(tune, block);
    return tune;
  });
  return { text, tunes, offset, write: next => [...header, ...next.map(tune => asWritten.get(tune) ?? tune)].join('\n') };
}
