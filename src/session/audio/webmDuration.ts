// Writes the duration into a WebM that MediaRecorder produced without one — so
// the file seeks, and players show its length — while touching only its first
// few kilobytes.
//
// Replaces fix-webm-duration (2026-10-01). That library reads the WHOLE file
// into an ArrayBuffer, rebuilds the Segment into a second one and the file into
// a third, then wraps the result in a new Blob: three to four copies of a
// recording held at once, at the one moment the phone is already under strain —
// stopping a live session, or recovering one after a crash. For three hours of
// audio that is several hundred megabytes of peak memory.
//
// What actually has to change sits at the very start: MediaRecorder writes the
// Segment with an UNKNOWN size and an Info element with no Duration. So the
// first bytes are read, a Duration is added to Info, and the result is the
// patched head followed by the rest of the ORIGINAL recording — its chunks,
// whole, as the caller hands them, so nothing more is copied here. (The
// callers hand copies of the stored chunks since 2026-11-29: see
// collectChunkCopies in db.ts for what WebKit made of the chunks themselves.)
//
// Whole, and never a slice: WebKit stores a sliced Blob in IndexedDB without
// its start offset. Read back, it gives the right SIZE and the wrong bytes —
// those of its source from byte 0 — so the patched head was followed by the
// whole original file, head included, and the recording played nothing on an
// iPhone once the app had been reopened; its Drive upload failed too, the
// bytes not matching the announced size (tester, 2026-10-17; reproduced in
// Playwright WebKit 2026-10-18, any slice, of any Blob; Chromium unaffected).
// So the one chunk the head ends inside is copied from that point — a few
// tens of kilobytes — and every chunk after it is passed as it is.
//
// Two layouts are met in practice (measured 2026-10-01):
//   - Chrome: no Duration at all; one is INSERTED into Info. That moves
//     everything after it, and nothing in such a file points at those
//     positions — no SeekHead, no Cues.
//   - Firefox: an empty SeekHead, and a Duration of 0 already in Info; it is
//     FILLED in place, which moves nothing.
// A file whose SeekHead does hold positions is never shifted — it would be
// patched into one whose index lies. fix-webm-duration had that blind spot (it
// never rewrote SeekHead); this one refuses instead.

/** Enough for the EBML header, the Segment's own header, Info and Tracks, with
 *  room to spare: a MediaRecorder Info is under a hundred bytes. */
const HEAD_BYTES = 64 * 1024;

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEKHEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_TIMECODESCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_VOID = 0xec;
const ID_CRC32 = 0xbf;

/** The recording made of `parts` (its chunks, in order), duration-bearing — or
 *  the parts simply joined when there is nothing to do or the layout is not
 *  one this recognises: never a half-patched file. The audio is intact either
 *  way; only seeking and the displayed length suffer from a missing Duration.
 *  The result holds no slice of anything (see the top of this file), so it can
 *  go into IndexedDB on any browser. */
export async function patchWebmDuration(parts: readonly Blob[], type: string, durationMs: number): Promise<Blob> {
  const whole = new Blob(parts as Blob[], { type });
  if (!(durationMs > 0)) return whole;
  // Reading through a slice is fine everywhere; only STORING one is not.
  const head = new Uint8Array(await whole.slice(0, Math.min(whole.size, HEAD_BYTES)).arrayBuffer());
  const patched = patchHead(head, durationMs);
  if (!patched) return whole;
  const tail: BlobPart[] = [];
  let at = 0;
  for (const part of parts) {
    const end = at + part.size;
    if (end > patched.consumed) {
      tail.push(at >= patched.consumed ? part : new Uint8Array(await part.slice(patched.consumed - at).arrayBuffer()));
    }
    at = end;
  }
  return new Blob([patched.head, ...tail], { type });
}

interface Vint { value: number; length: number; unknown: boolean }

/** An EBML variable-length integer: the count of leading zeros in the first
 *  byte is the number of bytes that follow. As a SIZE the marker bit is
 *  dropped, and all value bits set means "unknown". As an ID it is kept. */
function readVint(b: Uint8Array, pos: number, keepMarker: boolean, maxLength: number): Vint | null {
  const first = b[pos];
  if (first === undefined || first === 0) return null;
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > maxLength || pos + length > b.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === (0xff >> length);
  for (let i = 1; i < length; i++) {
    const byte = b[pos + i]!;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

const readId = (b: Uint8Array, pos: number) => readVint(b, pos, true, 4);
const readSize = (b: Uint8Array, pos: number) => readVint(b, pos, false, 8);

/** `value` as a size VINT of exactly `length` bytes, or null if it does not
 *  fit (all value bits set is reserved for "unknown"). */
function encodeSize(value: number, length: number): Uint8Array | null {
  if (value >= 2 ** (7 * length) - 1) return null;
  const out = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  out[0]! |= 0x80 >> (length - 1);
  return out;
}

/** Smallest encoding, never below `atLeast` — keeping a field its original
 *  width is the least surprising change to a file. */
function encodeSizeMin(value: number, atLeast: number): Uint8Array {
  for (let len = atLeast; len <= 8; len++) {
    const enc = encodeSize(value, len);
    if (enc) return enc;
  }
  throw new Error('size too large');
}

function readUint(b: Uint8Array, pos: number, length: number): number {
  let v = 0;
  for (let i = 0; i < length; i++) v = v * 256 + b[pos + i]!;
  return v;
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** The patched head, and how many bytes of the original it replaces. Exported
 *  for the tests: this is the whole of the logic, on bytes alone. */
export function patchHead(b: Uint8Array, durationMs: number): { head: Uint8Array<ArrayBuffer>; consumed: number } | null {
  // EBML header — skipped whole.
  const ebmlId = readId(b, 0);
  if (!ebmlId || ebmlId.value !== ID_EBML) return null;
  const ebmlSize = readSize(b, ebmlId.length);
  if (!ebmlSize || ebmlSize.unknown) return null;
  const segStart = ebmlId.length + ebmlSize.length + ebmlSize.value;

  const segId = readId(b, segStart);
  if (!segId || segId.value !== ID_SEGMENT) return null;
  const segSizeAt = segStart + segId.length;
  const segSize = readSize(b, segSizeAt);
  if (!segSize) return null;
  const segDataStart = segSizeAt + segSize.length;

  // Info is the first Segment child that matters; Void and CRC-32 may precede
  // it, and so may a SeekHead — Firefox writes an EMPTY one there (measured
  // 2026-10-01, Firefox 155). A SeekHead that holds positions only forbids
  // SHIFTING what follows it: filling a Duration already in place moves
  // nothing and stays allowed. Anything else first (Tracks, a Cluster…) and
  // this is not a layout it knows.
  let pos = segDataStart;
  let indexed = false;
  for (;;) {
    const id = readId(b, pos);
    if (!id) return null;
    const size = readSize(b, pos + id.length);
    if (!size || size.unknown) return null;
    const dataStart = pos + id.length + size.length;
    const end = dataStart + size.value;
    if (id.value === ID_VOID || id.value === ID_CRC32) { pos = end; continue; }
    if (id.value === ID_SEEKHEAD) { indexed ||= size.value > 0; pos = end; continue; }
    if (id.value !== ID_INFO) return null;           // Tracks, Cluster…
    if (end > b.length) return null;                 // Info not wholly read

    // Inside Info.
    let scale = 1_000_000;
    let durationAt = -1;
    let durationLen = 0;
    for (let p = dataStart; p < end;) {
      const cid = readId(b, p);
      if (!cid) return null;
      const csize = readSize(b, p + cid.length);
      if (!csize || csize.unknown) return null;
      const cdata = p + cid.length + csize.length;
      if (cid.value === ID_TIMECODESCALE) scale = readUint(b, cdata, csize.value) || 1_000_000;
      if (cid.value === ID_DURATION) { durationAt = cdata; durationLen = csize.value; }
      p = cdata + csize.value;
    }
    const ticks = durationMs * 1_000_000 / scale;

    if (durationAt >= 0) {
      // Present: only a zero or unreadable one is replaced, in place.
      const view = new DataView(b.buffer, b.byteOffset + durationAt, durationLen);
      const current = durationLen === 4 ? view.getFloat32(0) : durationLen === 8 ? view.getFloat64(0) : NaN;
      if (current > 0) return null;
      if (durationLen !== 4 && durationLen !== 8) return null;
      const head = b.slice(0, end);
      const out = new DataView(head.buffer, durationAt, durationLen);
      if (durationLen === 4) out.setFloat32(0, ticks); else out.setFloat64(0, ticks);
      return { head, consumed: end };
    }

    // Absent: Info gains an 8-byte float Duration — which shifts everything
    // after it, so not under a SeekHead that points past this point.
    if (indexed) return null;
    const duration = new Uint8Array(11);
    duration[0] = 0x44; duration[1] = 0x89; duration[2] = 0x88;   // id, size = 8
    new DataView(duration.buffer).setFloat64(3, ticks);
    const infoData = concat([b.subarray(dataStart, end), duration]);
    const infoSize = encodeSizeMin(infoData.length, size.length);
    const infoId = b.subarray(pos, pos + id.length);
    const grown = infoId.length + infoSize.length + infoData.length - (end - pos);

    // A Segment of unknown size stays unknown — which is what MediaRecorder
    // writes, and valid Matroska. A known one grows by what Info grew, in the
    // same width, or the file is left alone.
    let segSizeBytes = b.subarray(segSizeAt, segDataStart);
    if (!segSize.unknown) {
      const enc = encodeSize(segSize.value + grown, segSize.length);
      if (!enc) return null;
      segSizeBytes = enc;
    }
    const head = concat([
      b.subarray(0, segSizeAt), segSizeBytes, b.subarray(segDataStart, pos),
      infoId, infoSize, infoData,
    ]);
    return { head, consumed: end };
  }
}
