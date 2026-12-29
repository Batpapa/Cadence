import { afterEach, describe, it, expect, vi } from 'vitest';

// The recorder's stop leaves the chunks where they are (2026-11-15): until the
// caller has written the file it makes, they are the only copy of the
// recording. An iPhone lost the sound of evenings of several hours to a stop
// that cleared them first and then failed to save. The file is made apart,
// only when it is kept (file(), 2026-12-13).

const { store, cleared, repair, patched } = vi.hoisted(() => ({
  store: [] as Array<{ recordingId: string; seq: number; blob: Blob }>,
  cleared: { count: 0 },
  repair: {
    result: null as Blob | null,
    calls: [] as Array<{ size: number; durationMs: number }>,
  },
  patched: { calls: 0 },
}));

vi.mock('../db', () => ({
  recordChunk: async (recordingId: string, seq: number, blob: Blob) => { store.push({ recordingId, seq, blob }); },
  retryHeldChunks: async () => true,
  collectChunkCopies: async (recordingId: string) => store.filter(c => c.recordingId === recordingId).map(c => c.blob),
  collectChunks: async (recordingId: string) => store.filter(c => c.recordingId === recordingId).map(c => c.blob),
  clearChunks: async () => { cleared.count++; },
}));
const said = vi.hoisted(() => [] as string[]);
vi.mock('../../services/saveHealth', () => ({
  reportSaveFailure: (kind: string) => { said.push(kind); },
  reportSaveRecovered: (kind: string) => { said.push(kind + ' again'); },
}));
vi.mock('./webmGapRepair', () => ({
  repairLiveRecording: async (whole: Blob, durationMs: number) => {
    repair.calls.push({ size: whole.size, durationMs });
    return repair.result;
  },
}));
vi.mock('./webmDuration', () => ({
  patchWebmDuration: async (parts: Blob[], type: string) => { patched.calls++; return new Blob(['patched', ...parts], { type }); },
}));

/** Just enough MediaRecorder: one chunk per requestData/stop, `stop` fired after. */
class FakeMediaRecorder {
  static supported = 'audio/mp4';
  static isTypeSupported(mime: string) { return mime === FakeMediaRecorder.supported; }
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  readonly mimeType = FakeMediaRecorder.supported;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: { error: unknown }) => void) | null = null;
  pause() { this.state = 'paused'; }
  resume() { this.state = 'recording'; }
  start() { this.state = 'recording'; }
  requestData() { this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])]) }); }
  stop() {
    this.ondataavailable?.({ data: new Blob([new Uint8Array([4, 5])]) });
    this.state = 'inactive';
    setTimeout(() => this.onstop?.(), 0);
  }
}

describe('SessionFileRecorder.stop', () => {
  it('returns the whole recording and leaves its chunks in the database', async () => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('document', { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
    const { SessionFileRecorder } = await import('./recorder');

    const rec = new SessionFileRecorder({} as MediaStream, 'rec-1');
    rec.start();
    (rec as unknown as { recorder: FakeMediaRecorder }).recorder.requestData();
    const { mimeType } = await rec.stop();
    const blob = await rec.file();

    expect(mimeType).toBe('audio/mp4');
    expect(blob.size).toBe(5);
    expect(cleared.count).toBe(0);
    expect(store.filter(c => c.recordingId === 'rec-1')).toHaveLength(2);
    vi.unstubAllGlobals();
  });
});

// A recorder that stops giving anything (2026-12-29): the recognition hears
// the sound another way, so the screen went on as if all were well.
describe('a recorder that falls silent', () => {
  async function running() {
    vi.useFakeTimers();
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('document', { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
    said.length = 0;
    const { SessionFileRecorder } = await import('./recorder');
    const rec = new SessionFileRecorder({} as MediaStream, 'rec-silent');
    rec.start();
    return { rec, inner: (rec as unknown as { recorder: FakeMediaRecorder }).recorder };
  }
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('is said once, on its error and the stop that follows', async () => {
    const { inner } = await running();
    inner.onerror!({ error: new Error('encoder') });
    inner.state = 'inactive';
    inner.onstop!();
    expect(said).toEqual(['recorder']);
  });

  it('is said after 20 s without a chunk, and taken back when one comes', async () => {
    const { inner } = await running();
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(5000); inner.requestData(); }
    expect(said).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(said).toEqual(['recorder']);
    inner.requestData();
    expect(said).toEqual(['recorder', 'recorder again']);
  });

  it('a pause, or a stop asked for, is no silence', async () => {
    const { rec } = await running();
    rec.pause();
    vi.advanceTimersByTime(600_000);
    rec.resume();
    vi.advanceTimersByTime(10_000);
    const stopped = rec.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    await stopped;
    expect(said).toEqual([]);
  });
});

// The end of a WebM recording (2026-12-10): its timestamp holes repaired when
// it has any (webmGapRepair.ts), the duration patched as before otherwise —
// and the chunks left in the database either way.
describe('SessionFileRecorder.stop, WebM', () => {
  async function record(id: string) {
    FakeMediaRecorder.supported = 'audio/webm;codecs=opus';
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('document', { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' });
    const { SessionFileRecorder } = await import('./recorder');
    const rec = new SessionFileRecorder({} as MediaStream, id);
    rec.start();
    (rec as unknown as { recorder: FakeMediaRecorder }).recorder.requestData();
    const { durationMs } = await rec.stop();
    const blob = await rec.file();
    vi.unstubAllGlobals();
    FakeMediaRecorder.supported = 'audio/mp4';
    return { blob, durationMs };
  }

  it('keeps the repaired file when there is one, and nothing else is done to it', async () => {
    const fixed = new Blob([new Uint8Array(9)], { type: 'audio/webm;codecs=opus' });
    repair.result = fixed;
    repair.calls.length = 0;
    patched.calls = 0;
    const { blob, durationMs } = await record('rec-2');
    expect(blob).toBe(fixed);
    expect(patched.calls).toBe(0);
    // Handed the whole recording, and the recorder's duration, unchanged.
    expect(repair.calls).toEqual([{ size: 5, durationMs }]);
    expect(store.filter(c => c.recordingId === 'rec-2')).toHaveLength(2);
  });

  it('falls back to exactly the duration patch when the repair gives nothing', async () => {
    repair.result = null;
    patched.calls = 0;
    const { blob } = await record('rec-3');
    expect(patched.calls).toBe(1);
    expect(await blob.text()).toBe('patched' + String.fromCharCode(1, 2, 3, 4, 5));
    expect(store.filter(c => c.recordingId === 'rec-3')).toHaveLength(2);
    expect(cleared.count).toBe(0);
  });
});
