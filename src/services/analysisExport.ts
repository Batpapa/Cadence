import type { Analysis, Detection } from '../session/model';
import { toDateStr } from '../utils';
import { downloadBlob, downloadTextFile } from './fileTransfer';
import { withChains } from '../session/ui/timelineModel';
import { inBeats } from '../session/tempoSummary';
import type { Beat } from '../session/liveFollow';
import { buildZip, type ZipEntry } from './zip';
import { safeFileName } from './attachmentNames';
import { theSessionNumberOf } from '../session/recognition/indexedId';
import { titleOrUnnamed } from '../session/unnamedTune';
import { certaintyOf, certaintyPercent } from '../session/recognition/certainty';
import { clockOf, wallMs } from '../session/reviewLink';

// ── Read-only exports of an analysis ─────────────────────────────────────────
// The .cds package (sessionShareService.ts) exists to travel BACK into Cadence:
// it carries evidence arrays, alternates, the Viterbi snapshot, optionally the
// audio. The text and the CSV carry the answer only — the setlist — for
// reading, for a spreadsheet, or for handing to someone who does not run
// Cadence; the clips zip, the sound of each answer. Nothing here re-imports, so
// nothing here has to stay stable across schema versions.
//
// Labels are English literals, matching what the card CSV export already does:
// an exported file outlives the session that made it and is usually read
// somewhere other than the exporting device's locale.

/** `HH:MM:SS`, always three fields. The UI's own formatter drops the hours
 *  below one hour, which is right on screen and wrong in a file: a column that
 *  changes width halfway through does not sort, and does not line up. */
function hms(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}

/** An analysis's date in the exporting device's own time: the day, and with
 *  `seconds` the time too (the header, 2026-12-06: the day alone was not
 *  enough). It is stored as a UTC ISO string, whose first ten characters —
 *  what this used to print — are the UTC day: the day before, for a session
 *  started after midnight in France. */
function localDate(iso: string, seconds = false): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  if (!seconds) return toDateStr(d);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${toDateStr(d)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** The wall-clock instant of second `t` of the recording, as localDate prints
 *  it to the second — the date always (2026-12-13, the user: an analysis may
 *  run over midnight, a pause over a night) — or null without a date. The
 *  recording's seconds leave its pauses out; this puts back those before `t`
 *  (reviewLink.ts wallMs). A file imported is taken to have had none: a pause
 *  its recorder joined leaves no trace (the user's known limit). */
function absoluteOf(session: Analysis): ((t: number, start?: boolean) => string) | null {
  const clock = clockOf(session);
  return clock ? (t: number, start = false) => localDate(new Date(wallMs(clock, t, start)).toISOString(), true) : null;
}

function safeName(session: Analysis): string {
  return (session.name || 'analysis').replace(/[^\w-]+/g, '_');
}

/** Chronological, and defensively so: the order detections sit in is an
 *  implementation detail of the segmenter, while a setlist that is not in time
 *  order is simply wrong. */
function ordered(session: Analysis): Detection[] {
  return [...session.annotations].sort((a, b) => a.start - b.start);
}

/** An open detection (live tail) has no end. It cannot happen in a saved
 *  analysis — stopping force-finalises everything — but an export must still
 *  produce a valid row rather than "undefined", so it runs to the recording's
 *  own end. */
const endOf = (d: Detection, session: Analysis): number => d.end ?? session.duration;

/** What a detection is called in an export. The detection's own title is a
 *  fallback, the recogniser's name (in lower case before 2026-12-18, "the
 *  silver spear"; as TheSession writes it since, "Kesh, The"), shown as the
 *  screens show it (titleOrUnnamed); the screens look the proper spelling up
 *  (session/ui's tuneName), and pass that lookup here so a file reads like the
 *  screen it came from. */
export type NameOf = (d: Detection) => string;
const rawName: NameOf = titleOrUnnamed;

/** Whether a blank line goes before each detection: where one set ends and
 *  the next begins, as the screen draws them (timelineModel's withChains) —
 *  the user's cuts and links included (2026-10-20). */
function breaksBefore(dets: Detection[], session: Analysis): boolean[] {
  const opens = new Set<Detection>();
  for (const x of withChains(dets, session.duration)) {
    if (x.kind === 'ann') opens.add(x.ann);
    else if (x.kind === 'chain') opens.add(x.members[0]!.ann);
  }
  return dets.map((d, i) => i > 0 && opens.has(d));
}

/** What the analysis itself says, above its detections: the detailed TXT's
 *  header and the CSV's leading block (2026-12-06), from this one reader so
 *  the two cannot drift. Its notes joined them that day, the CSV having
 *  carried none of it before — someone tallying analyses in a spreadsheet had
 *  no way to tell which one a file came from. The name is not here: each
 *  format places it its own way. A missing date says so ("undefined", the
 *  user's choice, rather than a line that silently is not there); missing
 *  notes are simply left out. The count of detections the TXT used to give
 *  went that day (the user: « cette information ne sert pas vraiment »). */
function analysisFacts(session: Analysis): Array<[label: string, value: string]> {
  const notes = session.notes?.trim();
  // Where the recording was paused, and for how long (2026-12-13): why the
  // absolute times jump there. A length not known (an analysis from before
  // they were kept, a crash) says so.
  const pauses = (session.pauses ?? []).map((p, i) => {
    const d = session.pauseDurations?.[i];
    return `${hms(p)} (${d == null ? 'length unknown' : `lasted ${hms(d)}`})`;
  });
  return [
    ['Date', session.date ? localDate(session.date, true) : 'undefined'],
    ['Duration', hms(session.duration)],
    ...(pauses.length ? [['Pauses', pauses.join(', ')] as [string, string]] : []),
    ...(notes ? [['Notes', notes] as [string, string]] : []),
  ];
}

/** The confidence the app shows (certainty.ts: the chance the detection names
 *  the right tune, since 2026-12-10; before, the mean window score), in whole
 *  percents rounded down as the badge writes it — 100 only for the user's own
 *  word (confirmed, or added by hand). */
function confidencePercent(d: Detection): number {
  if (d.manual || d.userConfirmed) return 100;
  return Math.floor(Math.min(certaintyOf(d).p, 0.999999) * 100);
}

export interface TextReportOptions {
  /** The full report — times, confidence, meter, marks. Without it, the short
   *  setlist people paste into a chat: "- Morrison's (jig)", one line per tune
   *  played, a tune played twice listed twice (2026-10-08, group feedback: the
   *  full report read as noise there). */
  detailed?: boolean;
  nameOf?: NameOf;
  /** A blank line between sets — only with set detection on. */
  setBreaks?: boolean;
}

export function analysisTextReport(session: Analysis, { detailed = false, nameOf = rawName, setBreaks = false }: TextReportOptions = {}): string {
  const dets = ordered(session);
  const brk = setBreaks ? breaksBefore(dets, session) : dets.map(() => false);
  if (!detailed) {
    const head = session.name || 'Analysis';
    return [
      session.date ? `${head} (${localDate(session.date)})` : head,
      '',
      ...dets.flatMap((d, i) => [...(brk[i] ? [''] : []), `- ${nameOf(d)}${d.dance ? ` (${d.dance})` : ''}`]),
    ].join('\r\n');
  }
  // "Label:" padded to one column; a note's further lines start under its
  // first one.
  const out: string[] = [
    session.name || 'Analysis',
    ...analysisFacts(session).flatMap(([label, value]) => value.split(/\r\n|\r|\n/)
      .map((line, i) => `${(i ? '' : `${label}:`).padEnd(10)}${line}`.trimEnd())),
    '',
  ];

  // Widest label in THIS file, so the marker column lines up without a fixed
  // width that a long tune title would blow through anyway.
  const label = (d: Detection) => `${nameOf(d)}${d.dance || d.meter ? ` (${[d.dance, d.meter].filter(Boolean).join(', ')})` : ''}`;
  const width = Math.min(56, Math.max(0, ...dets.map(d => label(d).length)));
  // The wall-clock times, in brackets after the recording's (2026-12-13)
  const absolute = absoluteOf(session);

  dets.forEach((d, i) => {
    if (brk[i]) out.push('');
    const marks = [
      d.userConfirmed ? 'confirmed' : d.manual ? '100%' : certaintyPercent(certaintyOf(d).p),
      d.liked ? 'liked' : '',
    ].filter(Boolean).join('  ');
    const when = absolute ? `  (${absolute(d.start, true)} - ${absolute(endOf(d, session))})` : '';
    out.push(`${hms(d.start)} - ${hms(endOf(d, session))}${when}  ${label(d).padEnd(width + 2)}${marks}`.trimEnd());
    // The detection's note under its line, indented, as written (2026-11-16).
    if (d.notes?.trim()) out.push(...d.notes.trim().split(/\r\n|\r|\n/).map(l => `    ${l}`.trimEnd()));
  });

  return out.join('\r\n');
}

/** The same report, as a downloaded file. */
export function exportAnalysisTXT(session: Analysis, opts: TextReportOptions = {}): void {
  downloadTextFile(analysisTextReport(session, opts),
    `${safeName(session)}-detections.txt`, 'text/plain;charset=utf-8');
}

/** RFC 4180-ish: quote only when needed, double the quotes inside, and flatten
 *  newlines rather than emitting a multi-line field. Same rule the card CSV
 *  export uses — kept identical on purpose so the two files behave the same in
 *  a spreadsheet. */
function escape(v: string): string {
  const s = v.replace(/\n|\r\n?/g, '\\n');
  return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The beat's name in the CSV, which, like its headers, is in English. */
const BEAT_NAME: Record<Beat['unit'], string> = {
  quaver: 'quaver', crotchet: 'crotchet', dottedCrotchet: 'dotted crotchet', minim: 'minim', dottedMinim: 'dotted minim',
};

/** Same fields as the detailed TXT, one row per detection — and the tempo. */
export function exportAnalysisCSV(session: Analysis, nameOf: NameOf = rawName, { setBreaks = false }: { setBreaks?: boolean } = {}): void {
  // BOM: without it Excel reads the file as the system codepage and mangles
  // every accented tune name. Same prefix the card CSV export carries.
  downloadTextFile('﻿' + analysisCsv(session, nameOf, setBreaks), `${safeName(session)}-detections.csv`, 'text/csv;charset=utf-8');
}

/** The CSV's text — with an empty row between sets when asked, which a
 *  spreadsheet shows as the gap it is. */
export function analysisCsv(session: Analysis, nameOf: NameOf = rawName, setBreaks = false): string {
  // The tempo (2026-11-01, the user): in the beat of the tune's dance, as the
  // cards show it, and in quavers — the one count that compares a reel with a
  // jig. Empty where none was saved (Detection.quaverRate).
  // TheSession (2026-11-07, the user): the tune's link, as the Detections tab's
  // export gives it — a name alone does not say which of two same-named tunes
  // was heard, and a file meant to be checked against others needs the id.
  // Setting: which of the tune's settings matched, as the bare number.
  // Notes (2026-11-16): the detection's note, last so that no column a
  // spreadsheet already reads moves; its line breaks flattened like any field.
  // The analysis itself (2026-12-06): a small label/value block above the
  // table, as the detailed TXT has, then an empty row. Not columns repeated
  // on every row — the user's choice, knowing that files stacked one under the
  // other in a spreadsheet then no longer line up.
  const dets = ordered(session);
  const rows: string[][] = [
    ['Analysis', session.name],
    ...analysisFacts(session),
    [],
    ['Start', 'End', 'Start date', 'End date', 'Tune', 'Dance', 'Meter', 'Confidence %', 'Confirmed', 'Liked', 'Tempo', 'Beat', 'Quavers/min', 'TheSession', 'Setting', 'Notes'],
  ];
  // The wall-clock times, right after the recording's (2026-12-13, the user:
  // columns may move, the one script that reads them will follow); empty
  // without a date. Start and End say where in the recording, the dates
  // when (the user's words).
  const absolute = absoluteOf(session);

  const brk = setBreaks ? breaksBefore(dets, session) : dets.map(() => false);
  dets.forEach((d, i) => {
    if (brk[i]) rows.push([]);
    const tempo = d.quaverRate === undefined ? null : inBeats(d.quaverRate, d);
    rows.push([
      hms(d.start),
      hms(endOf(d, session)),
      absolute ? absolute(d.start, true) : '',
      absolute ? absolute(endOf(d, session)) : '',
      nameOf(d),
      d.dance,
      d.meter,
      String(confidencePercent(d)),
      d.userConfirmed ? 'yes' : '',
      d.liked ? 'yes' : '',
      tempo ? String(Math.round(tempo.value)) : '',
      tempo ? BEAT_NAME[tempo.unit] : '',
      tempo ? String(Math.round(tempo.quaversPerMinute)) : '',
      theSessionUrl(d.tuneId),
      // TheSession's as the bare number it always was; another index's as is.
      String(theSessionNumberOf(d.settingId) ?? d.settingId ?? ''),
      d.notes?.trim() ?? '',
    ]);
  });

  return rows.map(r => r.map(escape).join(',')).join('\r\n');
}

// ── The Detections tab, across analyses (2026-10-28) ─────────────────────────
// Asked for by someone tallying 50 months of a session's recordings in a
// spreadsheet, one analysis CSV per tab: the ranking the tab already shows,
// as a file. Same gesture and same formats as the card library's export.
//
// One row per tune or set, exactly as the list reads — never one per pass:
// the per-pass file is what each analysis already exports.

/** One row of the list, everything already decided by the screen: the name as
 *  shown, the counts as filtered. Nothing here looks anything up. */
export interface DetectedTuneLine {
  name: string;
  isSet: boolean;
  dances: string[];
  keys: string[];
  detections: number;
  confirmed: number;
  /** Epoch ms, or null when every analysis it was heard in is undated. */
  lastHeard: number | null;
  liked: boolean;
  hasCard: boolean;
  /** The tune's id ("thesession:55"), or a set's, in playing order. */
  tuneIds: string[];
}

/** Empty for a tune of any other index — one of the user's cards
 *  (cardIndex.ts): no page anywhere is it. */
const theSessionUrl = (id: string) => {
  const n = theSessionNumberOf(id);
  return n === null ? '' : `https://thesession.org/tunes/${n}`;
};
/** The local day it was played: a session at 23:30 is that evening's, which
 *  the UTC date would move to the next morning. */
const lastHeardDay = (line: DetectedTuneLine) => (line.lastHeard === null ? '' : toDateStr(new Date(line.lastHeard)));

export function detectedTunesCsv(lines: readonly DetectedTuneLine[]): string {
  const rows: string[][] = [
    ['Tune', 'Type', 'Dance', 'Key', 'Detections', 'Confirmed', 'Last heard', 'Liked', 'Card', 'TheSession'],
  ];
  for (const l of lines) {
    rows.push([
      l.name,
      l.isSet ? 'set' : 'tune',
      l.dances.join('; '),
      l.keys.join('; '),
      String(l.detections),
      String(l.confirmed),
      lastHeardDay(l),
      l.liked ? 'yes' : '',
      l.hasCard ? 'yes' : '',
      l.tuneIds.map(theSessionUrl).filter(Boolean).join('; '),
    ]);
  }
  return rows.map(r => r.map(escape).join(',')).join('\r\n');
}

export function exportDetectedTunesCSV(lines: readonly DetectedTuneLine[]): void {
  // BOM: Excel and accented tune names, as for every other CSV here.
  downloadTextFile('﻿' + detectedTunesCsv(lines),
    `cadence-detections-${toDateStr(new Date())}.csv`, 'text/csv;charset=utf-8');
}

/** The list to read or paste — into a mail to the people you play with, say.
 *  The CSV's fields but one: "Card" says what is in the exporter's own
 *  library, which means nothing to whoever reads the text. The link to each
 *  tune goes on its own line, where a mail client turns it into one. */
export function detectedTunesTextReport(lines: readonly DetectedTuneLine[], now: Date = new Date()): string {
  const sets = lines.filter(l => l.isSet).length;
  const tunes = lines.length - sets;
  const counted = [
    `${tunes} tune${tunes === 1 ? '' : 's'}`,
    ...(sets > 0 ? [`${sets} set${sets === 1 ? '' : 's'}`] : []),
  ].join(', ');
  const out: string[] = [`Cadence — detections export — ${toDateStr(now)}`, counted, ''];

  for (const l of lines) {
    const about = [...(l.isSet ? ['set'] : []), ...l.dances, ...l.keys].join(', ');
    // Only what carries something, as in the card report: "0 confirmed" on
    // every line is noise to skim past.
    const parts = [
      `- ${l.name}${about ? ` (${about})` : ''}`,
      `${l.detections} detection${l.detections === 1 ? '' : 's'}${l.confirmed > 0 ? `, ${l.confirmed} confirmed` : ''}`,
      ...(l.lastHeard !== null ? [`last heard ${lastHeardDay(l)}`] : []),
      ...(l.liked ? ['liked'] : []),
    ];
    out.push(parts.join(' — '));
    for (const id of l.tuneIds) if (theSessionUrl(id)) out.push(`  ${theSessionUrl(id)}`);
  }

  return out.join('\r\n');
}

export function exportDetectedTunesTXT(lines: readonly DetectedTuneLine[]): void {
  downloadTextFile(detectedTunesTextReport(lines),
    `cadence-detections-${toDateStr(new Date())}.txt`, 'text/plain;charset=utf-8');
}

/** A clip's name inside a clips zip: "{index} - {tune}" and nothing else —
 *  the analysis is already the zip's name (user's choice, 2026-10-25). Shared
 *  with the TheSession widget's zip (thesessionEmbed/exports.ts), so the two
 *  archives read alike.
 *
 *  The index is zero-padded to the count, so a file manager sorting by name
 *  keeps the playing order past 9; it also keeps a tune played twice in two
 *  distinct files. Cleaned as downloadBlob cleans the zip's own name: a tune
 *  title is not a file name, and a "/" left in a zip path makes a folder. */
export function clipEntryName(index: number, total: number, tune: string, extension: string): string {
  const n = String(index + 1).padStart(String(total).length, '0');
  return safeFileName(`${n} - ${tune}.${extension}`);
}

/** Every detection's clip, in playing order, in one zip (2026-10-25). The same
 *  clip the card's "attach" cuts (clipExtract.ts): the recording's own
 *  container, no re-encoding, the same margin — `pad`, the user's
 *  (clipPadding). STORE zip: the entries are compressed audio already.
 *
 *  All or nothing: a clip that cannot be cut fails the whole export rather
 *  than leaving a zip that is quietly one tune short. */
export async function exportAnalysisClipsZip(
  session: Analysis,
  audio: Blob,
  pad: number,
  nameOf: NameOf = rawName,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  // Lazy, as everywhere a clip is cut: mediabunny stays out of the main bundle.
  const { extractClip } = await import('../session/audio/clipExtract');
  const dets = ordered(session);
  const entries: ZipEntry[] = [];
  for (const [i, d] of dets.entries()) {
    onProgress?.(i, dets.length);
    const clip = await extractClip(audio, d.start, endOf(d, session), pad);
    entries.push({ name: clipEntryName(i, dets.length, nameOf(d), clip.extension), data: new Uint8Array(await clip.blob.arrayBuffer()) });
  }
  onProgress?.(dets.length, dets.length);
  downloadBlob(new Blob([buildZip(entries)], { type: 'application/zip' }), `${safeName(session)}-clips.zip`);
}
