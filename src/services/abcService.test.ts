import { describe, it, expect } from 'vitest';
import {
  buildTunesetAbc, splitAbcTunes, parseAbcBlock, decodeAbc, encodeAbc, MAX_REPEAT, DEFAULT_TUNE_REPEAT, defaultTuneRepeat,
  tunesetAbcPlaceholder, addTunesetAbcOnConvert, addTunesetAbcOnBecomingSet, ADD_TUNESET_ABC_BY_DEFAULT,
  musicIncipit, abcDurationUnits, abcIncipit, TUNE_TEMPOS,
  abcOpenMode, ABC_OPEN_MODE_DEFAULT,
  showAbcSyntaxCheck, blankForRender, stripForRender, locateAbcWarning, abcWarningRange,
  isAbcLink, cardScoreIndex, buildHeardSetAbc,
} from './abcService';
import abcjs from 'abcjs';
import { hasTunesetScore } from './cardTypeService';
import type { Attachment, Card, CardRef } from '../types';

function abcBlock(x: number, title: string, rhythm: string, meter: string, key: string, music: string): string {
  return `X: ${x}\nT: ${title}\nR: ${rhythm}\nM: ${meter}\nL: 1/8\nK: ${key}\n${music}`;
}

function tune(id: string, name: string, blocks: string[], preferredIndex?: number): Card {
  return {
    id, guid: `guid-${id}`, name, defaultImportance: 1, tags: [], type: 'tune',
    content: {
      notes: '',
      attachments: blocks.length === 0 ? [] : [{
        type: 'file', name: `${name}.abc`, mimeType: 'text/vnd.abc',
        data: encodeAbc(blocks.join('\n\n')),
        ...(preferredIndex !== undefined ? { preferredIndex } : {}),
      }],
    },
  };
}

const ref = (c: Card): CardRef => ({ id: c.id, guid: c.guid, title: c.name });

function set(name: string, refs: CardRef[]): Card {
  return {
    id: 's', guid: 'guid-s', name, defaultImportance: 1, tags: [], type: 'tuneset',
    tunes: refs, content: { notes: '', attachments: [] },
  };
}
const lib = (...cs: Card[]) => Object.fromEntries(cs.map(c => [c.id, c]));

const cooleys = tune('a', "Cooley's", [abcBlock(1, "Cooley's", 'reel', '4/4', 'Edor', 'EBBA B2 EB|')]);
const wiseMaid = tune('b', 'The Wise Maid', [abcBlock(1, 'The Wise Maid', 'reel', '4/4', 'Dmaj', 'FAAB AFED|')]);
const kesh = tune('c', 'The Kesh', [abcBlock(1, 'The Kesh', 'jig', '6/8', 'Gmaj', 'G3 GAB|')]);

describe('buildTunesetAbc — one block, tunes in sequence', () => {
  it('produces a SINGLE X: block whatever the number of tunes', () => {
    const abc = buildTunesetAbc(set('Set', [ref(cooleys), ref(wiseMaid), ref(kesh)]), lib(cooleys, wiseMaid, kesh))!;
    expect(splitAbcTunes(abc)).toHaveLength(1);
    expect((abc.match(/^X:/gm) ?? [])).toHaveLength(1);
  });

  it('titles the block with the set and makes each tune a part, named by a T:', () => {
    const abc = buildTunesetAbc(set("Cooley's / The Wise Maid", [ref(cooleys), ref(wiseMaid)]), lib(cooleys, wiseMaid))!;
    expect(abc).toContain("T: Cooley's / The Wise Maid");
    expect(abc).toContain("P:A\nT:Cooley's\n");
    expect(abc).toContain('P:B\nT:The Wise Maid\n');
  });

  it('keeps the music of every tune, in order', () => {
    const abc = buildTunesetAbc(set('Set', [ref(kesh), ref(cooleys)]), lib(cooleys, kesh))!;
    expect(abc.indexOf('G3 GAB|')).toBeLessThan(abc.indexOf('EBBA B2 EB|'));
  });
});

describe('buildTunesetAbc — a member whose score is not in the blob', () => {
  /** Same card, its ABC externalised: `data` emptied, the bytes elsewhere. */
  function externalised(c: Card): Card {
    const att = c.content.attachments[0]!;
    return { ...c, content: { ...c.content, attachments: [{ ...att, data: '', external: { id: 'e-' + c.id, bytes: 99 } } as typeof att] } };
  }

  it('cannot tell it apart from a tune that has no score at all', () => {
    // This is WHY every caller resolves the members first (attachmentList's
    // resolvedMemberCards). This function is synchronous and reads `data`, so
    // an emptied one reads as "no score" and gets the labelled bar of silence
    // — a set drawn with its tunes silently missing. Pinned here rather than
    // fixed here: making the fusion asynchronous would push a download into
    // every render that merely mentions a set.
    const abc = buildTunesetAbc(set('Set', [ref(cooleys), ref(kesh)]), lib(externalised(cooleys), kesh))!;
    expect(abc).not.toContain('EBBA B2 EB|');
    expect(abc).toContain('Z4 |');
    expect(abc).toContain('G3 GAB|');
  });

  it('gives nothing at all when EVERY member is outside the blob', () => {
    // Not merely degraded — null, which is the row falling back to the stored
    // placeholder's own name. Another reason the caller must resolve first.
    expect(buildTunesetAbc(set('Set', [ref(cooleys)]), lib(externalised(cooleys)))).toBeNull();
  });
});

describe('a link to an ABC file is a score', () => {
  const link = (url: string, mode?: 'embed' | 'link'): Attachment => ({ type: 'embed', id: url, url, ...(mode ? { mode } : {}) });
  const file = (name: string, mimeType = 'text/plain'): Attachment => ({ type: 'file', name, mimeType, data: '' });

  it('when Cadence reads it itself and its URL ends in .abc', () => {
    expect(isAbcLink(link('https://host/reel.abc'))).toBe(true);
    expect(isAbcLink(link('https://host/Reel.ABC?v=2'))).toBe(true);
    expect(isAbcLink(link('https://host/reel.abc', 'embed'))).toBe(true);
  });

  it('not when it opens in a tab, nor when its URL says something else', () => {
    expect(isAbcLink(link('https://host/reel.abc', 'link'))).toBe(false);
    expect(isAbcLink(link('https://host/reel.pdf'))).toBe(false);
    expect(isAbcLink(link('https://host/tunes/12/abc'))).toBe(false);
    expect(isAbcLink(file('reel.abc'))).toBe(false);
  });

  it("the card's score is its first ABC, attached or linked, in list order", () => {
    expect(cardScoreIndex([file('a.pdf', 'application/pdf'), link('https://host/x.abc'), file('y.abc')])).toBe(1);
    expect(cardScoreIndex([file('y.abc'), link('https://host/x.abc')])).toBe(0);
    expect(cardScoreIndex([link('https://host/x.abc', 'link'), link('https://host/x.mp3')])).toBe(-1);
  });

  it('a set leaves a linked score out until its caller has read it', () => {
    // resolvedMemberCards puts the file in the link's place first; read as it
    // stands, the link is the tune's score and it has no notation — the file
    // after it is NOT taken instead, which would be another score than the
    // card's own.
    const linked: Card = { ...cooleys, content: { ...cooleys.content, attachments: [link('https://host/c.abc'), ...cooleys.content.attachments] } };
    const abc = buildTunesetAbc(set('Set', [ref(linked), ref(kesh)]), lib(linked, kesh))!;
    expect(abc).not.toContain('EBBA B2 EB|');
    expect(abc).toContain('G3 GAB|');
  });
});

describe('buildTunesetAbc — inline changes', () => {
  it('carries key, meter and tempo INLINE when they change', () => {
    // Reel in Edor 4/4 → jig in Gmaj 6/8: everything changes at the seam.
    const abc = buildTunesetAbc(set('Set', [ref(cooleys), ref(kesh)]), lib(cooleys, kesh))!;
    expect(abc).toContain('[M:6/8]');
    expect(abc).toContain('[K:Gmaj]');
    expect(abc).toContain('[Q:3/8=120]');
  });

  it('does NOT restate what the header already says', () => {
    const abc = buildTunesetAbc(set('Set', [ref(cooleys)]), lib(cooleys))!;
    expect(abc).toContain('M: 4/4');
    expect(abc).toContain('K: Edor');
    expect(abc).not.toContain('[M:');
    expect(abc).not.toContain('[K:');
  });

  it('does not restate an unchanged signature between two like tunes', () => {
    // Both reels in 4/4; only the key differs.
    const abc = buildTunesetAbc(set('Set', [ref(cooleys), ref(wiseMaid)]), lib(cooleys, wiseMaid))!;
    expect(abc).not.toContain('[M:');
    expect(abc).toContain('[K:Dmaj]');
  });

  it('gives each tune type its own tempo, which is what a fused set needs', () => {
    const abc = buildTunesetAbc(set('Set', [ref(cooleys), ref(kesh)]), lib(cooleys, kesh))!;
    expect(abc).toContain('Q: 1/4=190');   // header, the reel
    expect(abc).toContain('[Q:3/8=120]');  // inline, the jig
  });
});

describe('buildTunesetAbc — which version of each tune', () => {
  it('takes the starred setting, not the first', () => {
    const twoSettings = tune('m', 'Multi', [
      abcBlock(1, 'Multi', 'reel', '4/4', 'Ador', 'first version|'),
      abcBlock(2, 'Multi', 'reel', '4/4', 'Gmaj', 'second version|'),
    ], 1);
    const abc = buildTunesetAbc(set('Set', [ref(twoSettings)]), lib(twoSettings))!;
    expect(abc).toContain('second version|');
    expect(abc).not.toContain('first version|');
  });

  it('falls back to the first setting when none is starred', () => {
    const twoSettings = tune('m', 'Multi', [
      abcBlock(1, 'Multi', 'reel', '4/4', 'Ador', 'first version|'),
      abcBlock(2, 'Multi', 'reel', '4/4', 'Gmaj', 'second version|'),
    ]);
    const abc = buildTunesetAbc(set('Set', [ref(twoSettings)]), lib(twoSettings))!;
    expect(abc).toContain('first version|');
  });

  it('clamps a starred index that no longer exists', () => {
    const one = tune('m', 'Multi', [abcBlock(1, 'Multi', 'reel', '4/4', 'Ador', 'only|')], 5);
    expect(buildTunesetAbc(set('Set', [ref(one)]), lib(one))).toContain('only|');
  });
});

describe('buildTunesetAbc — a tune with no score', () => {
  it('KEEPS ITS PLACE as a labelled bar of silence', () => {
    const scoreless = tune('n', 'No Score Tune', []);
    const abc = buildTunesetAbc(set('Set', [ref(cooleys), ref(scoreless), ref(wiseMaid)]), lib(cooleys, scoreless, wiseMaid))!;
    expect(abc).toContain('P:B\nT:No Score Tune\n"^no score" Z4 |');
    // Between the two, not appended at the end — the set keeps its order.
    expect(abc.indexOf('T:No Score Tune')).toBeGreaterThan(abc.indexOf("T:Cooley's"));
    expect(abc.indexOf('T:No Score Tune')).toBeLessThan(abc.indexOf('T:The Wise Maid'));
  });

  it('does the same for a tune that no longer exists, naming it from the reference', () => {
    const gone: CardRef = { id: 'gone', guid: 'gone', title: 'Deleted Tune' };
    const abc = buildTunesetAbc(set('Set', [ref(cooleys), gone]), lib(cooleys))!;
    expect(abc).toContain('T:Deleted Tune\n"^no score" Z4 |');
  });

  it('returns null when NOTHING in the set has a score', () => {
    const scoreless = tune('n', 'No Score', []);
    expect(buildTunesetAbc(set('Set', [ref(scoreless)]), lib(scoreless))).toBeNull();
  });

  it('returns null for an empty set', () => {
    expect(buildTunesetAbc(set('Set', []), lib())).toBeNull();
  });
});

describe('buildTunesetAbc — hostile input', () => {
  it('strips brackets and quotes from a label, which would end a field early', () => {
    const nasty = tune('x', 'Bad] "Name"', [abcBlock(1, 'x', 'reel', '4/4', 'Dmaj', 'ABC|')]);
    const abc = buildTunesetAbc(set('Set', [ref(nasty)]), lib(nasty))!;
    expect(abc).toContain('T:Bad Name\n');
  });

  it('survives an attachment whose base64 is not decodable', () => {
    const broken = tune('x', 'Broken', [abcBlock(1, 'x', 'reel', '4/4', 'Dmaj', 'ABC|')]);
    (broken.content.attachments[0] as { data: string }).data = 'not!base64!';
    const abc = buildTunesetAbc(set('Set', [ref(broken), ref(cooleys)]), lib(broken, cooleys))!;
    expect(abc).toContain('T:Broken\n"^no score" Z4 |');
    expect(abc).toContain("EBBA B2 EB|");
  });

  it('ignores a non-ABC attachment when looking for the score', () => {
    const withAudio = tune('x', 'Audio', []);
    withAudio.content.attachments = [
      { type: 'file', name: 'rec.mp3', mimeType: 'audio/mpeg', data: encodeAbc('x') },
    ];
    expect(buildTunesetAbc(set('Set', [ref(withAudio)]), lib(withAudio))).toBeNull();
  });
});

describe('parseAbcBlock', () => {
  it('splits the header from the music at the K: line', () => {
    const b = parseAbcBlock(abcBlock(1, 'T', 'reel', '4/4', 'Edor', 'notes here|\nmore|'));
    expect(b.title).toBe('T');
    expect(b.rhythm).toBe('reel');
    expect(b.meter).toBe('4/4');
    expect(b.key).toBe('Edor');
    expect(b.music).toBe('notes here|\nmore|');
  });

  it('returns empty music when there is no K: line at all', () => {
    expect(parseAbcBlock('X: 1\nT: Headerless').music).toBe('');
  });
});

// How many times each tune goes round is said by the header's play order (ABC
// 2.1 §3.1.9, `P:A3B2C`), not by writing the music out (2026-12-22): the score
// stays the shape of the set, and plays as the set is played — in Cadence's
// abcjs (patched: abcjsPlayOrder.test.ts) and in abc2midi alike.
describe('buildTunesetAbc — repeats, as a play order', () => {
  it('gives each tune its letter, and the number of times it goes round', () => {
    const abc = buildTunesetAbc(set('Set', [{ ...ref(cooleys), repeat: 3 }, { ...ref(wiseMaid), repeat: 2 }, ref(kesh)]), lib(cooleys, wiseMaid, kesh))!;
    expect(abc).toMatch(/^P: A3B2C$/m);
    // in the header, before the K: that ends it
    expect(abc.indexOf('P: A3B2C')).toBeLessThan(abc.indexOf('K: Edor'));
    // the "×3" at the end of a tune is how Cadence's abcjs DRAWS the order
    // (data/play-order.js), not something the ABC says a second time
    expect(abc).not.toContain('\u00d7');
  });

  it('writes each tune once however many times it goes round', () => {
    const abc = buildTunesetAbc(set('Set', [{ ...ref(cooleys), repeat: 3 }]), lib(cooleys))!;
    expect(abc.split('EBBA B2 EB|').length - 1).toBe(1);
  });

  it('leaves the stored count alone — this is a rendering choice, not an edit', () => {
    const s = set('Set', [{ ...ref(cooleys), repeat: 3 }]);
    buildTunesetAbc(s, lib(cooleys));
    expect(s.tunes![0]!.repeat).toBe(3);
  });

  it('treats an absent, zero or negative count as once', () => {
    for (const repeat of [undefined, 0, -4]) {
      const abc = buildTunesetAbc(set('Set', [{ ...ref(cooleys), repeat }]), lib(cooleys))!;
      expect(abc).toMatch(/^P: A$/m);
    }
  });

  it('caps an absurd count', () => {
    const abc = buildTunesetAbc(set('Set', [{ ...ref(cooleys), repeat: 999 }]), lib(cooleys))!;
    expect(abc).toMatch(new RegExp(`^P: A${MAX_REPEAT}$`, 'm'));
  });

  it('does not repeat a tune that has no score — one silence is enough', () => {
    const scoreless = tune('n', 'No Score', []);
    const abc = buildTunesetAbc(set('Set', [{ ...ref(cooleys), repeat: 2 }, { ...ref(scoreless), repeat: 4 }]), lib(cooleys, scoreless))!;
    expect(abc).toMatch(/^P: A2B$/m);
  });

  it('turns a tune\'s own P: fields into text, which would be parts of the set otherwise', () => {
    // TheSession's lines end in \r\n; a P: on its own line goes onto the next
    // line of music, after its inline fields (abcjs cannot read an annotation
    // written before one).
    const parted = tune('p', 'Parted', [abcBlock(1, 'Parted', 'reel', '4/4', 'Dmaj',
      'P: Part A\r\n[K:G] ABcd|\r\n[P:B] [M:3/4] def|\r\n|:P:C\r\nfed:|\r\n')]);
    const abc = buildTunesetAbc(set('Set', [ref(parted)]), lib(parted))!;
    expect(abc).not.toMatch(/^P:\s*Part/m);
    expect(abc).not.toMatch(/P:[BC]/);
    expect(abc).toContain('[K:G] "^Part A" ABcd|');
    expect(abc).toContain('[M:3/4] "^B" def|');
    // a field glued to a bar mark, as TheSession writes them
    expect(abc).toContain('|:\n"^C" fed:|');
  });

  it('past 26 tunes, plays each once, labelled by its name with no order', () => {
    const many = Array.from({ length: 27 }, (_, i) => tune(`t${i}`, `Tune ${i}`, [abcBlock(1, `Tune ${i}`, 'reel', '4/4', 'Dmaj', 'ABcd|')]));
    const abc = buildTunesetAbc(set('Set', many.map(c => ({ ...ref(c), repeat: 3 }))), lib(...many))!;
    expect(abc).not.toMatch(/^P: /m);
    expect(abc).toContain('[P:Tune 0]');
    expect(abc).toContain('[P:Tune 26]');
  });
});

describe('a set\'s score plays as the set is played', () => {
  // Cooley's: 7 notes (EBBA B2 EB), The Wise Maid: 8 (FAAB AFED).
  const pitches = (abc: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = abcjs.parseOnly(abc)[0] as any;
    return (parsed.setUpAudio({ chordsOff: true }).tracks[0] as { cmd: string; pitch: number }[])
      .filter(e => e.cmd === 'note').map(e => e.pitch);
  };

  it('each tune as many times as it goes round, in Cadence\'s abcjs', () => {
    const abc = buildTunesetAbc(set('Set', [{ ...ref(cooleys), repeat: 3 }, { ...ref(wiseMaid), repeat: 2 }]), lib(cooleys, wiseMaid))!;
    const once = (c: Card) => pitches(buildTunesetAbc(set('Set', [ref(c)]), lib(c))!);
    const [c, w] = [once(cooleys), once(wiseMaid)];
    expect(c).toHaveLength(7);
    expect(pitches(abc)).toEqual([...c, ...c, ...c, ...w, ...w]);
  });

  /** Each note's pitch and written length, as abcjs plays them. */
  const played = (abc: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = abcjs.parseOnly(abc)[0] as any;
    return (parsed.setUpAudio({ chordsOff: true, qpm: 120 }).tracks[0] as { cmd: string; pitch: number; duration: number }[])
      .filter(e => e.cmd === 'note').map(e => `${e.pitch}/${e.duration}`);
  };
  const reel = (id: string, music: string, head = 'M: 4/4\nL: 1/8\nK: D') => tune(id, id, [`X: 1\nT: ${id}\nR: reel\n${head}\n${music}`]);
  const fused = (...cs: Card[]) => buildTunesetAbc(set('Set', cs.map(ref)), lib(...cs))!;

  it('each tune in its own key, metre and unit, whatever the one before it ended in', () => {
    const next = reel('b', 'FGcd FGcd|]');
    const alone = played(fused(next));
    for (const ending of ['FGcd|]\nK: G\nFGcd|]', 'FGcd|][K:G]FGcd|]', 'FGcd|]\nL: 1/16\nFGcd|]', 'FGcd|]\nK:G % second part\nFGcd|]']) {
      const abc = fused(reel('a', ending), next);
      expect(played(abc).slice(-8), ending).toEqual(alone);
      // The same through the versions heard in an analysis.
      const heard = buildHeardSetAbc('Set', [{ label: 'a', abc: `X: 1\nM: 4/4\nL: 1/8\nK: D\n${ending}` }, { label: 'b', abc: 'X: 1\nM: 4/4\nL: 1/8\nK: D\nFGcd FGcd|]' }])!;
      expect(played(heard).slice(-8), ending).toEqual(alone);
    }
    expect(fused(reel('a', 'FGcd|]\nM: 6/8\nFGc|]'), next)).toContain('[M:4/4]');
    // Back in the header's by its own end: nothing to restate.
    expect(fused(reel('a', 'FGcd|]\nK: G\nFGcd|]\nK: D\nFGcd|]'), next)).not.toContain('[K:');
  });

  it('a tune in another unit at its own speed, its L: written or not', () => {
    const inSixteenths = reel('b', 'A2B2c2d2|', 'M: 4/4\nL: 1/16\nK: D');
    expect(played(fused(reel('a', 'ABcd|'), inSixteenths)).slice(-4)).toEqual(played(fused(inSixteenths)));
    // No L: under 3/4 is a sixteenth (ABC 2.1 §3.1.7).
    const polka = 'X: 1\nR: polka\nM: 2/4\nK: D\nA2B2 c2d2|';
    expect(played(fused(tune('p', 'p', [polka])))).toEqual(played(polka));
    const asReel = polka.replace('polka', 'reel');
    expect(played(fused(reel('a', 'ABcd|'), tune('p', 'p', [asReel]))).slice(-4)).toEqual(played(polka));
  });

  it('a tune with no metre free, not in the last one\'s', () => {
    expect(fused(reel('a', 'ABcd|'), reel('b', 'ABcd|', 'L: 1/8\nK: D'))).toContain('[M:none]');
  });
});

describe('the default number of repeats', () => {
  it('is three — the Irish convention — when the user has not said otherwise', () => {
    expect(defaultTuneRepeat({})).toBe(DEFAULT_TUNE_REPEAT);
    expect(DEFAULT_TUNE_REPEAT).toBe(3);
  });

  it('is whatever number the user has set instead', () => {
    expect(defaultTuneRepeat({ defaultTuneRepeat: 2 })).toBe(2);
    expect(defaultTuneRepeat({ defaultTuneRepeat: 1 })).toBe(1);
  });

  it('never yields a count the score builder would refuse', () => {
    // The setting and the per-tune field share one ceiling; a stored value
    // from a build with a different one must not slip past it.
    expect(defaultTuneRepeat({ defaultTuneRepeat: 999 })).toBe(MAX_REPEAT);
    expect(defaultTuneRepeat({ defaultTuneRepeat: 0 })).toBe(1);
    expect(defaultTuneRepeat({ defaultTuneRepeat: NaN })).toBe(1);
  });
});

describe('the score added when a card becomes a set', () => {
  const asSet = (attachments: Card['content']['attachments'] = []): Card => ({
    id: 'x', guid: 'guid-x', name: 'New set', defaultImportance: 1, tags: [],
    type: 'tuneset', content: { notes: '', attachments },
  });

  it('is a placeholder, not a score: empty data, marked as generated', () => {
    const att = tunesetAbcPlaceholder();
    expect(att.type).toBe('file');
    if (att.type !== 'file') return;
    expect(att.data).toBe('');
    expect(att.generatedBy).toBe('tuneset');
  });

  it('is added when the user has said nothing — absence means yes', () => {
    const card = asSet();
    addTunesetAbcOnBecomingSet(card, {});
    expect(hasTunesetScore(card.content.attachments)).toBe(true);
    expect(addTunesetAbcOnConvert({})).toBe(ADD_TUNESET_ABC_BY_DEFAULT);
  });

  it('is NOT added when the user turned the setting off', () => {
    const card = asSet();
    addTunesetAbcOnBecomingSet(card, { addTunesetAbcOnConvert: false });
    expect(card.content.attachments).toHaveLength(0);
  });

  it('never lands twice on the same card', () => {
    const card = asSet();
    addTunesetAbcOnBecomingSet(card, {});
    addTunesetAbcOnBecomingSet(card, {});
    expect(card.content.attachments).toHaveLength(1);
  });

  it('leaves a card that is not a set alone', () => {
    const card = { ...asSet(), type: 'tune' };
    addTunesetAbcOnBecomingSet(card, {});
    expect(card.content.attachments).toHaveLength(0);
  });

  it('keeps the attachments the card already had', () => {
    const own = { type: 'file' as const, name: 'ABC', mimeType: 'text/vnd.abc', data: encodeAbc('X: 1') };
    const card = asSet([own]);
    addTunesetAbcOnBecomingSet(card, {});
    expect(card.content.attachments).toHaveLength(2);
    // A file of the user's own called "ABC" is not the generated one: the
    // marker is `generatedBy`, never the name.
    expect(card.content.attachments[0]).toBe(own);
  });
});

describe('musicIncipit — le rappel de deux mesures', () => {
  // Asked for from the field: "je veux juste un rappel de comment les morceaux
  // commencent". The hard part is not the cut, it is the PICKUP: 37.4% of
  // TheSession's settings start with one (measured over 55 285 settings), and
  // it is exactly the half-bar a player needs to come in on.
  const reel = (m: string) => musicIncipit(m, '4/4', '1/8');

  it('garde deux mesures pleines', () => {
    expect(reel('EBBA B2 EB|B2 AB dBAG|FDAD BDAD|FDAD dAFD|'))
      .toBe('EBBA B2 EB | B2 AB dBAG |');
  });

  it('GARDE la levee, et ne la compte pas comme une mesure', () => {
    // "D2" is two eighths in a 4/4 bar of eight: a pickup, not a bar.
    expect(reel('D2|EBBA B2 EB|B2 AB dBAG|FDAD BDAD|'))
      .toBe('D2 | EBBA B2 EB | B2 AB dBAG |');
  });

  it('compte en unites de L, pas en notes', () => {
    // A jig bar is six eighths; two bars is twelve notes, which is what the
    // request asked for in the first place.
    expect(musicIncipit('G3 GAB|dBA GED|GAB dBA|', '6/8', '1/8'))
      .toBe('G3 GAB | dBA GED |');
  });

  it('laisse tomber les marques de reprise', () => {
    // An incipit stops mid-tune, so a kept `|:` would open a repeat that
    // nothing ever closes.
    expect(reel('|:EBBA B2 EB|B2 AB dBAG:|')).toBe('EBBA B2 EB | B2 AB dBAG |');
  });

  it('reconnait AUSSI les doubles barres de reprise', () => {
    // Found by running this over TheSession's 55 288 settings, not by reading
    // the code: JavaScript alternation takes the FIRST branch that matches,
    // so `||` listed before `||:` ate the bar and left a bare ":" glued to
    // the next note. 46 scores rendered with a stray colon.
    // A 6/8 bar, given its real meter: read as 4/4 it measures short and is
    // taken for a pickup, which is the parser being right and the fixture
    // being wrong — and a reminder that the meter is what decides here.
    expect(musicIncipit('||: efe cAc|dcd BGF|EAA GAB|', '6/8', '1/8')).toBe('efe cAc | dcd BGF |');
    expect(reel('EBBA B2 EB:||B2 AB dBAG|FDAD BDAD|')).toBe('EBBA B2 EB | B2 AB dBAG |');
  });

  it('rend la musique telle quelle quand elle est plus courte que demande', () => {
    expect(reel('EBBA B2 EB|')).toBe('EBBA B2 EB |');
  });

  it('survit a une metrique illisible en comptant les segments', () => {
    // No pickup detection possible, so every segment counts — one half-bar
    // too many at worst, never a broken score.
    expect(musicIncipit('D2|EBBA B2 EB|B2 AB dBAG|', 'zz', '1/8'))
      .toBe('D2 | EBBA B2 EB |');
  });

  it('fait d une ligne de champ dans la musique un champ en ligne, sur la meme portee', () => {
    // Left as a line, the field was glued to the bars after it and abcjs read
    // the whole line as a field: no notes. And a line break left inside a bar
    // is a second staff to abcjs.
    expect(reel('EBBA B2 EB|\nK:G\nB2 AB dBAG|FDAD BDAD|'))
      .toBe('EBBA B2 EB | [K:G] B2 AB dBAG |');
  });

  it('laisse tomber les champs qui ne changent pas la lecture, et les commentaires', () => {
    expect(reel('EBBA B2 EB|\nP:B\n% second part\nB2 AB dBAG|FDAD BDAD|'))
      .toBe('EBBA B2 EB | B2 AB dBAG |');
  });

  it('ne coupe pas un champ en ligne qui contient une barre', () => {
    // [M:C|] is cut time, not a bar line.
    expect(reel('[M:C|]D2|EBBA B2 EB|B2 AB dBAG|FDAD BDAD|'))
      .toBe('[M:C|]D2 | EBBA B2 EB | B2 AB dBAG |');
  });

  it('mesure la levee avec la metrique que la musique se donne', () => {
    // Measured against the header's 4/4, a 2/4 bar looked like a pickup and
    // the incipit ran to three bars.
    expect(reel('[M:2/4]E2 G>B|A>c e2|E2 G>B|')).toBe('[M:2/4]E2 G>B | A>c e2 |');
  });

  it('ne compte pas les ornements comme de la duree', () => {
    // Grace notes, decorations and annotations carry no time; counting them
    // would turn a full bar into a false pickup.
    const withOrnaments = '{g}EBBA !trill!B2 "^cran" EB|B2 AB dBAG|FDAD BDAD|';
    expect(reel(withOrnaments).split('|').length).toBe(3);
  });
});

describe('abcDurationUnits', () => {
  it('compte les longueurs explicites', () => {
    expect(abcDurationUnits('ABCD')).toBe(4);
    expect(abcDurationUnits('A2B2')).toBe(4);
    expect(abcDurationUnits('A/B/')).toBe(1);
    expect(abcDurationUnits('A//')).toBe(0.25);
    expect(abcDurationUnits('A3/2')).toBe(1.5);
  });

  it('compte un accord pour une seule duree', () => {
    expect(abcDurationUnits('[CEG]2')).toBe(2);
  });

  it('compte les silences, qui occupent bien la mesure', () => {
    expect(abcDurationUnits('z4')).toBe(4);
  });

  it('ne compte rien pour ce qu il ne sait pas lire', () => {
    // The lenient direction on purpose: unread music looks SHORTER, which at
    // worst shows half a bar too much.
    expect(abcDurationUnits('')).toBe(0);
    expect(abcDurationUnits('"Am" !fermata!')).toBe(0);
  });
});

describe('abcIncipit — ce que la partition garde', () => {
  const full = [
    'X: 1', "T: Cooley's", 'R: reel',
    'S: https://thesession.org/tunes/17205#setting32977', 'Z: Slaine',
    'M: 4/4', 'L: 1/8', 'K: Edor',
    'D2|EBBA B2 EB|B2 AB dBAG|FDAD BDAD|',
  ].join('\n');

  it('ne garde que ce qui change la LECTURE des notes', () => {
    // What the user saw printed around a two-bar stave and did not want:
    // the type, the source URL, the transcriber. The card says the rest.
    const out = abcIncipit(full);
    expect(out).toContain('M: 4/4');
    expect(out).toContain('L: 1/8');
    expect(out).toContain('K: Edor');
    expect(out).not.toContain('T:');
    expect(out).not.toContain('R:');
    expect(out).not.toContain('thesession.org');
    expect(out).not.toContain('Slaine');
  });

  it('DONNE un tempo au morceau qui n en declare pas', () => {
    // TheSession's scores usually carry no `Q:` — the speed is implied by
    // `R: reel`, and trimming R: away would have left the play button
    // taking a reel at abcjs's default. Restated explicitly instead.
    expect(abcIncipit(full)).toContain(`Q: ${TUNE_TEMPOS['reel']}`);
  });

  it('respecte un tempo ecrit a la main', () => {
    const withTempo = full.replace('M: 4/4', 'Q: 1/4=100\nM: 4/4');
    expect(abcIncipit(withTempo)).toContain('Q: 1/4=100');
    expect(abcIncipit(withTempo)).not.toContain('1/4=190');
  });

  it('place le tempo AVANT la cle, qui ferme l en-tete', () => {
    const out = abcIncipit(full);
    expect(out.indexOf('Q:')).toBeLessThan(out.indexOf('K:'));
  });

  it('coupe bien le corps', () => {
    expect(abcIncipit(full)).toContain('D2 | EBBA B2 EB | B2 AB dBAG |');
    expect(abcIncipit(full)).not.toContain('FDAD BDAD');
  });

  it('prend la metrique que la musique se donne en ouvrant (TheSession 562, version 9)', () => {
    // A waltz setting whose music opens on `M:12/8`: the import writes the
    // tune type's 3/4 in the header, the setting restates its own meter on
    // the first line. The incipit came out as `M:12/8 | E2 E GFE…`, which
    // abcjs reads as one field line holding no notes: an empty incipit, for
    // 754 of TheSession's 55 532 settings (2026-10-15).
    const crestedHens = [
      'X: 9', 'T: Crested Hens', 'R: waltz', 'M: 3/4', 'L: 1/8', 'K: Edor',
      'M:12/8', '|:E2 E GFE B3 B2 c|dcB edc dcB AGF|', 'E2 E GFE B3 B2c|dcB AGAB3 GFD|',
    ].join('\n');
    const out = abcIncipit(crestedHens);
    expect(out).toContain('M: 12/8');
    expect(out).not.toContain('M: 3/4');
    expect(out.trim().split('\n').at(-1)).toBe('E2 E GFE B3 B2 c | dcB edc dcB AGF |');
  });

  it('retire un commentaire de fin de ligne, sans quoi il cache toute la suite', () => {
    const incipit = (music: string) => abcIncipit(`X: 1\nT: T\nM: 4/4\nL: 1/8\nK: D\n${music}`).trim().split('\n').at(-1);
    expect(incipit('|:D2FA d2fd| % A part\nc2ec d4|')).toBe('D2FA d2fd | c2ec d4 |');
    // A % that is escaped, or in an annotation, is no comment.
    expect(incipit('|:"^50%"D2FA d2fd|\nc2ec d4|')).toBe('"^50%"D2FA d2fd | c2ec d4 |');
    // Nor does one hide the opening fields.
    expect(abcIncipit('X: 1\nT: T\nM: 3/4\nL: 1/8\nK: D\nM:12/8 % as played\nD3 F3 A3 d3|')).toMatch(/^M: 12\/8$/m);
  });

  it('lit un champ colle a la reprise qui ouvre la musique', () => {
    const glued = full.replace('D2|EBBA', '|:P:A\nK:G\nD2|EBBA');
    const out = abcIncipit(glued);
    expect(out).toContain('K: G');
    expect(out).not.toContain('P:');
    expect(out.trim().split('\n').at(-1)).toBe('D2 | EBBA B2 EB | B2 AB dBAG |');
  });
});

describe('abcOpenMode', () => {
  it('ouvre sur la partition quand l utilisateur n a rien dit', () => {
    expect(abcOpenMode({})).toBe('sheet');
    expect(abcOpenMode({})).toBe(ABC_OPEN_MODE_DEFAULT);
  });

  it('respecte le choix explicite, dans les deux sens', () => {
    expect(abcOpenMode({ abcOpenMode: 'text' })).toBe('text');
    expect(abcOpenMode({ abcOpenMode: 'sheet' })).toBe('sheet');
  });
});

describe('showAbcSyntaxCheck', () => {
  it('est desactive tant que l utilisateur n a rien dit', () => {
    expect(showAbcSyntaxCheck({})).toBe(false);
    expect(showAbcSyntaxCheck({ abcShowSyntaxCheck: true })).toBe(true);
  });
});

describe('blankForRender', () => {
  it('retire les memes champs que stripForRender sans decaler les lignes', () => {
    const abc = 'X: 1\nT: T\nS: https://thesession.org/tunes/1\nZ: moi\nK: D\nABcd|';
    expect(blankForRender(abc).split('\n')).toHaveLength(6);
    expect(blankForRender(abc).split('\n').filter(l => l !== '%').join('\n')).toBe(stripForRender(abc));
  });
});

describe('locateAbcWarning / abcWarningRange', () => {
  /** What abcjs itself says about `abc`, placed back in it. */
  const placed = (abc: string) => {
    const warnings = abcjs.parseOnly(abc)[0]?.warnings ?? [];
    const lines = abc.split('\n');
    return warnings.map(w => {
      const at = locateAbcWarning(lines, w);
      const range = at && abcWarningRange(abc, at.line, at.col);
      return range ? abc.slice(range[0], range[1]) : null;
    });
  };

  it('retrouve le caractere fautif d une ligne de musique', () => {
    expect(placed('X: 1\nT: T\nM: 6/8\nL: 1/8\nK: D\n|:ABc def|g#a y>> 7 bag|\n')).toEqual(['g#a', '7']);
  });

  it('retrouve une erreur d en-tete, dont abcjs compte la colonne dans la valeur seule', () => {
    // abcjs blames column 2 of " Zzz", not of the line "K: Zzz".
    expect(placed('X: 1\nT: T\nK: D\nABcd|\nK: Zzz\n')).toEqual(['Zzz']);
  });

  it('compte les lignes depuis le debut du texte, sans X:', () => {
    expect(placed('T: Sans X\nM: 4/4\nK: G\nAB$c d|\n')).toEqual(['AB$c']);
  });

  it('ne place pas un avertissement qu il ne sait pas lire', () => {
    expect(locateAbcWarning(['ABc'], 'Something else entirely')).toBeNull();
    expect(locateAbcWarning(['ABc'], 'Music Line:9:1: x:  <span>A</span>')).toBeNull();
  });

  it('souligne la barre ou le blanc seul quand c est lui qui est en cause', () => {
    expect(abcWarningRange('ab cd|ef', 0, 2)).toEqual([2, 3]);
    expect(abcWarningRange('ab cd|ef', 0, 5)).toEqual([5, 6]);
    expect(abcWarningRange('x\nab cd|ef', 1, 4)).toEqual([5, 7]);
  });
});

describe('encodeAbc', () => {
  it('takes a whole tune book', () => {
    const text = 'X:1\nT:Si Bheag, Si Mhór\n' + 'abc|'.repeat(50_000);
    expect(decodeAbc({ name: 'a.abc', mimeType: 'text/vnd.abc', data: encodeAbc(text) })).toBe(text);
  });
});
