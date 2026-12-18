// @vitest-environment jsdom
// The exports write a Blob through an <a download> click, so they need a DOM.
// The bytes are read by subclassing Blob and keeping the string it was handed:
// jsdom exposes no synchronous way back out of a Blob, and the exports are
// synchronous, so intercepting the construction is the only place the content
// is still a string.
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { exportAnalysisCSV, exportAnalysisTXT, analysisTextReport, exportDetectedTunesCSV, exportDetectedTunesTXT, detectedTunesTextReport, type DetectedTuneLine } from './analysisExport';
import type { Analysis, Detection } from '../session/model';

// ── Why this file exists ─────────────────────────────────────────────────────
// Both files are read by people and by spreadsheets, and neither is re-imported
// — so nothing else in the app would notice if a column moved, a timestamp lost
// its hours, or a name containing a comma split a row in two. These assertions
// are the only thing standing between that and a user's file.
//
// The two formats deliberately carry the SAME fields (2026-09-09). The last
// test here is what keeps that true as fields are added.

let captured: string[];

beforeEach(() => {
  captured = [];
  const RealBlob = globalThis.Blob;
  vi.stubGlobal('Blob', class extends RealBlob {
    constructor(parts: BlobPart[] = [], opts?: BlobPropertyBag) {
      super(parts, opts);
      captured.push(parts.map(String).join(''));
    }
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:stub');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function det(over: Partial<Detection>): Detection {
  return {
    id: 'd', tuneId: 'thesession:55', settingId: 's', title: 'The Maid Behind the Bar',
    dance: 'reel', meter: '4/4', start: 0, end: 87, confidence: 0.92, bucket: 'high',
    meanScore: 0.8, evidence: [], alternates: [],
    viterbiPick: { tuneId: 'thesession:55', settingId: 's', title: 'x', dance: 'reel', meter: '4/4', meanScore: 0.8 },
    userConfirmed: false, liked: false, finalized: true,
    ...over,
  } as Detection;
}

function analysis(dets: Detection[]): Analysis {
  return {
    id: 'a', name: 'Tocane', date: TEST_DATE, duration: 3600,
    mimeType: 'audio/mp4', source: 'live', annotations: dets,
  } as Analysis;
}

/** The test analysis's date as the exports print it: in the machine's own
 *  time, the day and, with `seconds`, the time to the second. Built from the
 *  Date's local fields, so the tests hold in any time zone they run in. */
const TEST_DATE = '2024-07-21T20:00:00.000Z';
/** The test analysis's instant `s` seconds in, as the exports print it. */
function stampAt(s: number): string {
  const d = new Date(Date.parse(TEST_DATE) + s * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function localStamp(seconds = false): string {
  const d = new Date(TEST_DATE);
  const p = (n: number) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return seconds ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` : day;
}

/** The whole file, line by line. */
const csvLines = () => captured[0]!.replace('\ufeff', '').split('\r\n');
/** An analysis's detections table, from its header row down \u2014 below the
 *  analysis's own label/value block (2026-12-06), which has its tests of its
 *  own. Any other CSV here has no such block: the whole file. */
const csvRows = () => {
  const lines = csvLines();
  const table = lines.findIndex(l => l.startsWith('Start,End,'));
  return table < 0 ? lines : lines.slice(table);
};

describe('analysis CSV export', () => {
  it('pads every timestamp to HH:MM:SS so the column sorts', () => {
    exportAnalysisCSV(analysis([det({ start: 5, end: 12 }), det({ start: 3700, end: 3800 })]));
    const rows = csvRows();
    expect(rows[1]!.startsWith('00:00:05,00:00:12,')).toBe(true);
    expect(rows[2]!.startsWith('01:01:40,01:03:20,')).toBe(true);
  });

  it('sorts chronologically rather than trusting the stored order', () => {
    exportAnalysisCSV(analysis([det({ start: 600, end: 700 }), det({ start: 10, end: 20 })]));
    const rows = csvRows();
    expect(rows[1]!.startsWith('00:00:10')).toBe(true);
    expect(rows[2]!.startsWith('00:10:00')).toBe(true);
  });

  it('quotes a tune name containing a comma instead of splitting the row', () => {
    // (not "Kesh, The": a title is exported as shown, the article in front)
    exportAnalysisCSV(analysis([det({ title: 'Jackson\u2019s, Morrison\u2019s' })]));
    const rows = csvRows();
    expect(rows[1]).toContain('"Jackson\u2019s, Morrison\u2019s"');
    expect(rows[0]!.split(',')).toHaveLength(16);
  });

  it("links each detection to its TheSession tune and setting, which a name alone cannot identify", () => {
    exportAnalysisCSV(analysis([det({ tuneId: 'thesession:63', settingId: 'thesession:12345' })]));
    const rows = csvRows().map(r => r.split(','));
    expect(rows[0]!.slice(13, 15)).toEqual(['TheSession', 'Setting']);
    expect(rows[1]!.slice(13, 15)).toEqual(['https://thesession.org/tunes/63', '12345']);
  });

  it("puts the detection's note last, its line breaks flattened", () => {
    exportAnalysisCSV(analysis([det({ notes: 'Started by Seán\nfast' }), det({ start: 100, end: 200 })]));
    const rows = csvRows().map(r => r.split(','));
    expect(rows[0]!.at(-1)).toBe('Notes');
    expect(rows[1]!.at(-1)).toBe('Started by Seán' + String.fromCharCode(92) + 'nfast');
    expect(rows[2]!.at(-1)).toBe('');
  });

  it("gives the tempo saved with a detection, in its dance's beat and in quavers", () => {
    exportAnalysisCSV(analysis([det({ start: 0, end: 90, quaverRate: 7.05 }), det({ start: 100, end: 200 }),
      det({ start: 300, end: 400, dance: 'jig', meter: '6/8', quaverRate: 6.3 })]));
    const rows = csvRows().map(r => r.split(','));
    expect(rows[0]!.slice(10, 13)).toEqual(['Tempo', 'Beat', 'Quavers/min']);
    expect(rows[1]!.slice(10, 13)).toEqual(['106', 'minim', '423']);
    expect(rows[2]!.slice(10, 13)).toEqual(['', '', '']);
    expect(rows[3]!.slice(10, 13)).toEqual(['126', 'dotted crotchet', '378']);
  });

  // The wall-clock times (2026-12-13): the date and the time to the second,
  // the pauses before each instant put back; empty without a date.
  it('gives each detection its absolute start and end, the pauses before it put back', () => {
    const a = analysis([det({ start: 30, end: 90 }), det({ start: 4000, end: 4100 })]);
    a.pauses = [3600];
    a.pauseDurations = [86400];
    exportAnalysisCSV(a);
    const rows = csvRows().map(r => r.split(','));
    expect(rows[0]!.slice(0, 4)).toEqual(['Start', 'End', 'Start date', 'End date']);
    expect(rows[1]!.slice(2, 4)).toEqual([stampAt(30), stampAt(90)]);
    // after a pause of a whole day: the next day
    expect(rows[2]!.slice(2, 4)).toEqual([stampAt(4000 + 86400), stampAt(4100 + 86400)]);
  });

  it('leaves the absolute times empty without a date', () => {
    const a = analysis([det({ start: 30, end: 90 })]);
    a.date = null;
    exportAnalysisCSV(a);
    expect(csvRows()[1]!.split(',').slice(2, 4)).toEqual(['', '']);
  });

  it('says where the recording was paused, and for how long', () => {
    const a = analysis([det({})]);
    a.pauses = [2530, 5400];
    a.pauseDurations = [903];
    exportAnalysisCSV(a);
    expect(csvLines()).toContain('Pauses,"00:42:10 (lasted 00:15:03), 01:30:00 (length unknown)"');
  });

  it('falls back to the recording duration for a detection left open', () => {
    exportAnalysisCSV(analysis([det({ start: 30, end: null })]));
    expect(csvRows()[1]!.split(',')[1]).toBe('01:00:00');
  });

  it('leads with a BOM, without which Excel mangles accented tune names', () => {
    exportAnalysisCSV(analysis([det({})]));
    expect(captured[0]!.startsWith('\ufeff')).toBe(true);
  });

  // Regression: a rewrite of this escape lost one backslash, turning the
  // flatten-newlines replacement into an insert-a-real-newline one. Every
  // type check and every other test stayed green while a card with two-line
  // notes silently split into two CSV rows.
  it('flattens a newline inside a field instead of breaking the row', () => {
    exportAnalysisCSV(analysis([det({ title: 'Two\nLines' })]));
    const rows = csvRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain(String.fromCharCode(92) + 'nLines');
  });
});

describe("analysis CSV export, the analysis's own block", () => {
  it('opens with the name, date and duration, then an empty row before the table', () => {
    exportAnalysisCSV(analysis([det({}), det({ start: 100, end: 200 })]));
    expect(csvLines().slice(0, 5)).toEqual([
      'Analysis,Tocane', `Date,${localStamp(true)}`, 'Duration,01:00:00', '',
      'Start,End,Start date,End date,Tune,Dance,Meter,Confidence %,Confirmed,Liked,Tempo,Beat,Quavers/min,TheSession,Setting,Notes',
    ]);
  });

  it("carries the analysis's notes, flattened and quoted like any field", () => {
    const a = analysis([det({})]);
    a.notes = 'With Louis, banjo\nCut at 1:20';
    exportAnalysisCSV(a);
    expect(csvLines()[3]).toBe('Notes,"With Louis, banjo' + String.fromCharCode(92) + 'nCut at 1:20"');
  });

  it('says "undefined" for a missing date, and leaves out missing notes', () => {
    const a = analysis([det({})]);
    a.date = null;
    exportAnalysisCSV(a);
    expect(csvLines().slice(0, 4)).toEqual(['Analysis,Tocane', 'Date,undefined', 'Duration,01:00:00', '']);
  });
});

describe('analysis TXT export, detailed', () => {
  it('writes a header and one line per detection, in time order', () => {
    exportAnalysisTXT(analysis([det({ start: 90, end: 120, title: 'B' }), det({ start: 0, end: 90, title: 'A' })]), { detailed: true });
    const lines = captured[0]!.split('\r\n');
    expect(lines[0]).toBe('Tocane');
    expect(lines.some(l => l.startsWith('Duration: 01:00:00'))).toBe(true);
    expect(lines.some(l => l.startsWith('Detections'))).toBe(false);
    const body = lines.filter(l => /^\d\d:/.test(l));
    expect(body).toHaveLength(2);
    expect(body[0]).toContain('A');
    expect(body[1]).toContain('B');
  });

  it('shows "confirmed" instead of a percentage once the user has vouched for it', () => {
    exportAnalysisTXT(analysis([det({ userConfirmed: true, liked: true })]), { detailed: true });
    const line = captured[0]!.split('\r\n').find(l => /^\d\d:/.test(l))!;
    expect(line).toContain('confirmed');
    expect(line).toContain('liked');
    expect(line).not.toContain('92%');
  });

  it("puts a detection's note under its line, indented", () => {
    exportAnalysisTXT(analysis([det({ notes: 'Started by Seán\nfast' })]), { detailed: true });
    const lines = captured[0]!.split('\r\n');
    const at = lines.findIndex(l => /^\d\d:/.test(l));
    expect(lines.slice(at + 1, at + 3)).toEqual(['    Started by Seán', '    fast']);
  });

  it("puts the analysis's notes in the header, further lines under the first", () => {
    const a = analysis([det({})]);
    a.notes = 'With Louis\nCut at 1:20';
    exportAnalysisTXT(a, { detailed: true });
    const lines = captured[0]!.split('\r\n');
    expect(lines.slice(1, 5)).toEqual([
      `Date:     ${localStamp(true)}`, 'Duration: 01:00:00', 'Notes:    With Louis', '          Cut at 1:20',
    ]);
    expect(lines[5]).toBe('');
  });

  it('puts the absolute times in brackets after the recording\'s', () => {
    exportAnalysisTXT(analysis([det({ start: 5, end: 65 })]), { detailed: true });
    const line = captured[0]!.split('\r\n').find(l => /^\d\d:/.test(l))!;
    expect(line.startsWith(`00:00:05 - 00:01:05  (${stampAt(5)} - ${stampAt(65)})  `)).toBe(true);
  });

  it('says "undefined" when the analysis has no date', () => {
    const a = analysis([det({})]);
    a.date = null;
    exportAnalysisTXT(a, { detailed: true });
    expect(captured[0]!.split('\r\n')[1]).toBe('Date:     undefined');
  });
});

describe('the two formats stay in step', () => {
  // Added because they drifted the first time: the TXT carried a Links field
  // the CSV did not, and the CSV carried a review list the TXT summarised away.
  // A shared reader now feeds both, and this checks the rendering agrees.
  it('puts every CSV value for a detection somewhere in the TXT line', () => {
    const d = det({ start: 61, end: 125, title: 'The Butterfly', dance: 'slip jig', meter: '9/8', liked: true });
    exportAnalysisCSV(analysis([d]));
    exportAnalysisTXT(analysis([d]), { detailed: true });
    const [start, end, absStart, absEnd, tune, dance, meter, confidence, , liked] = csvRows()[1]!.split(',');
    const line = captured[1]!.split('\r\n').find(l => /^\d\d:/.test(l))!;
    for (const v of [start, end, absStart, absEnd, tune, dance, meter, `${confidence}%`]) expect(line).toContain(v!);
    expect(liked).toBe('yes');
    expect(line).toContain('liked');
  });

  it("puts every value of the CSV's analysis block in the TXT header", () => {
    const a = analysis([det({})]);
    a.notes = 'One line';
    exportAnalysisCSV(a);
    exportAnalysisTXT(a, { detailed: true });
    const block = csvLines().slice(0, csvLines().indexOf(''));
    const header = captured[1]!.split('\r\n\r\n')[0]!;
    for (const row of block) expect(header).toContain(row.split(',')[1]!);
  });
});


describe('the clipboard and the file carry the same text', () => {
  // The report builder was split out of the download so the copy button and
  // the saved file cannot drift. If someone re-inlines the building, this is
  // what notices.
  it('writes exactly what analysisTextReport returns', () => {
    const a = analysis([det({}), det({ start: 200, end: 260, title: 'B' })]);
    exportAnalysisTXT(a);
    expect(captured[0]).toBe(analysisTextReport(a));
    exportAnalysisTXT(a, { detailed: true });
    expect(captured[1]).toBe(analysisTextReport(a, { detailed: true }));
  });
});
describe('analysis TXT export, short (the default)', () => {
  // What gets pasted into a chat after a session: the tunes and nothing else
  // (2026-10-08, group feedback). Every detection stays, a doubtful one
  // included, and a tune played twice is listed twice — it is the setlist.
  it('lists one "- Name (dance)" line per detection, in time order, under the name and date', () => {
    const report = analysisTextReport(analysis([
      det({ start: 300, end: 400, title: 'B', dance: 'jig' }),
      det({ start: 0, end: 90, title: 'A', confidence: 0.15, bucket: 'low' }),
      det({ start: 500, end: 600, title: 'A' }),
    ]));
    expect(report.split('\r\n')).toEqual([`Tocane (${localStamp()})`, '', '- A (reel)', '- B (jig)', '- A (reel)']);
  });

  it('carries no times, percentages or meters', () => {
    const report = analysisTextReport(analysis([det({ start: 61, end: 125, userConfirmed: true, liked: true })]));
    expect(report).not.toMatch(/\d\d:\d\d|%|4\/4|confirmed|liked/);
  });

  it('drops the date and the dance when there are none', () => {
    const a = analysis([det({ dance: '' })]);
    a.date = null;
    expect(analysisTextReport(a).split('\r\n')).toEqual(['Tocane', '', '- The Maid Behind the Bar']);
  });
});

describe('tune names', () => {
  // The recogniser's names are all lower case; the screens look up the proper
  // spelling and hand it over, and every format must use it.
  const nameOf = (d: Detection) => d.title!.toUpperCase();
  it('are the ones handed over, in the short list, the detailed report and the CSV', () => {
    const a = analysis([det({ title: 'the silver spear' })]);
    expect(analysisTextReport(a, { nameOf })).toContain('- THE SILVER SPEAR (reel)');
    expect(analysisTextReport(a, { detailed: true, nameOf })).toContain('THE SILVER SPEAR (reel, 4/4)');
    exportAnalysisCSV(a, nameOf);
    expect(csvRows()[1]).toContain(',THE SILVER SPEAR,');
  });
});

describe('set breaks (set detection, 2026-10-19)', () => {
  // Two sets: a 5 s hole is one hop of blur inside a set, 30 s is a silence.
  const dets = () => [
    det({ id: 'a', title: 'A', start: 0, end: 100 }),
    det({ id: 'b', title: 'B', start: 105, end: 200 }),
    det({ id: 'c', title: 'C', start: 230, end: 300 }),
  ];

  it('the short list gets a blank line between sets, and none without the option', () => {
    const lines = analysisTextReport(analysis(dets()), { setBreaks: true }).split('\r\n').slice(2);
    expect(lines).toEqual(['- A (reel)', '- B (reel)', '', '- C (reel)']);
    expect(analysisTextReport(analysis(dets())).split('\r\n').slice(2)).toEqual(['- A (reel)', '- B (reel)', '- C (reel)']);
  });

  it('the detailed report too', () => {
    const lines = analysisTextReport(analysis(dets()), { detailed: true, setBreaks: true }).split('\r\n');
    const c = lines.findIndex(l => l.includes('  C '));
    expect(lines[c - 1]).toBe('');
    expect(lines[c - 2]).toContain('  B ');
  });

  it('the CSV gets an empty row', () => {
    exportAnalysisCSV(analysis(dets()), undefined, { setBreaks: true });
    expect(csvRows().map(r => r.split(',')[4] ?? '')).toEqual(['Tune', 'A', 'B', '', 'C']);
  });

  it('a hole of exactly 15 s is a break, as on screen', () => {
    const lines = analysisTextReport(analysis([det({ title: 'A', start: 0, end: 100 }), det({ title: 'B', start: 115, end: 200 })]), { setBreaks: true });
    expect(lines.split('\r\n').slice(2)).toEqual(['- A (reel)', '', '- B (reel)']);
  });

  it('follows the user\'s cuts and links, as on screen (2026-10-20)', () => {
    const marked = [
      det({ id: 'a', title: 'A', start: 0, end: 100 }),
      det({ id: 'b', title: 'B', start: 105, end: 200, opensSet: true }),
      det({ id: 'c', title: 'C', start: 230, end: 300, opensSet: false }),
    ];
    const lines = analysisTextReport(analysis(marked), { setBreaks: true }).split('\r\n').slice(2);
    expect(lines).toEqual(['- A (reel)', '', '- B (reel)', '- C (reel)']);
  });
});

// ── The Detections tab (2026-10-28) ──────────────────────────────────────────
// One row per tune or set, as the list shows them. The numbers are handed in
// already filtered — what is tested here is that they reach the file intact.

function line(over: Partial<DetectedTuneLine>): DetectedTuneLine {
  return {
    name: 'The Silver Spear', isSet: false, dances: ['reel'], keys: ['Dmajor'],
    detections: 12, confirmed: 3, lastHeard: new Date(2026, 9, 1, 21, 30).getTime(),
    liked: false, hasCard: true, tuneIds: ['thesession:182'],
    ...over,
  };
}

describe('Detections CSV export', () => {
  it('writes the header and one row per line, in the order handed over', () => {
    exportDetectedTunesCSV([line({}), line({ name: 'Morrison\'s', dances: ['jig'], keys: [], detections: 4, confirmed: 0, hasCard: false, liked: true, tuneIds: ['thesession:71'] })]);
    expect(csvRows()).toEqual([
      'Tune,Type,Dance,Key,Detections,Confirmed,Last heard,Liked,Card,TheSession',
      'The Silver Spear,tune,reel,Dmajor,12,3,2026-10-01,,yes,https://thesession.org/tunes/182',
      'Morrison\'s,tune,jig,,4,0,2026-10-01,yes,,https://thesession.org/tunes/71',
    ]);
  });

  it('leads with a BOM, as every other CSV here', () => {
    exportDetectedTunesCSV([line({})]);
    expect(captured[0]!.startsWith('﻿')).toBe(true);
  });

  it('writes the local day it was last heard — a late evening stays that evening', () => {
    exportDetectedTunesCSV([line({ lastHeard: new Date(2026, 9, 1, 23, 50).getTime() })]);
    expect(csvRows()[1]!.split(',')[6]).toBe('2026-10-01');
  });

  it('leaves the date empty when no analysis it was heard in is dated', () => {
    exportDetectedTunesCSV([line({ lastHeard: null })]);
    expect(csvRows()[1]!.split(',')[6]).toBe('');
  });

  it('writes a set as one row: its name, "set", every dance and every link', () => {
    exportDetectedTunesCSV([line({ name: 'A / B', isSet: true, dances: ['jig', 'slide'], keys: ['Gmajor', 'Dmajor'], tuneIds: ['thesession:1', 'thesession:2'] })]);
    expect(csvRows()[1]).toBe('A / B,set,jig; slide,Gmajor; Dmajor,12,3,2026-10-01,,yes,https://thesession.org/tunes/1; https://thesession.org/tunes/2');
  });

  it('quotes a name containing a comma instead of splitting the row', () => {
    exportDetectedTunesCSV([line({ name: 'Rakish Paddy, The' })]);
    expect(csvRows()[1]!.startsWith('"Rakish Paddy, The",tune,')).toBe(true);
  });
});

describe('Detections TXT export', () => {
  const now = new Date(2026, 9, 28);

  it('writes a header, then one line per tune with its link beneath', () => {
    expect(detectedTunesTextReport([line({}), line({ name: 'Morrison\'s', dances: ['jig'], keys: [], detections: 1, confirmed: 0, lastHeard: null, liked: true, tuneIds: ['thesession:71'] })], now).split('\r\n')).toEqual([
      'Cadence — detections export — 2026-10-28',
      '2 tunes',
      '',
      '- The Silver Spear (reel, Dmajor) — 12 detections, 3 confirmed — last heard 2026-10-01',
      '  https://thesession.org/tunes/182',
      '- Morrison\'s (jig) — 1 detection — liked',
      '  https://thesession.org/tunes/71',
    ]);
  });

  it('counts the sets apart, and lists each of a set\'s links', () => {
    const lines = detectedTunesTextReport([line({}), line({ name: 'A / B', isSet: true, dances: ['jig'], keys: [], tuneIds: ['thesession:1', 'thesession:2'] })], now).split('\r\n');
    expect(lines[1]).toBe('1 tune, 1 set');
    expect(lines.slice(5)).toEqual([
      '- A / B (set, jig) — 12 detections, 3 confirmed — last heard 2026-10-01',
      '  https://thesession.org/tunes/1',
      '  https://thesession.org/tunes/2',
    ]);
  });

  it('the file holds what the clipboard gets', () => {
    exportDetectedTunesTXT([line({})]);
    expect(captured[0]!.split('\r\n').slice(1)).toEqual(detectedTunesTextReport([line({})]).split('\r\n').slice(1));
  });
});
