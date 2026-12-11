import { describe, it, expect, vi } from 'vitest';

// The recorder's stop leaves the chunks where they are (2026-11-15): until the
// caller has written the file it returns, they are the only copy of the
// recording. An iPhone lost the sound of evenings of several hours to a stop
// that cleared them first and then failed to save.

const { store, cleared, repair, patched } = vi.hoisted(() => ({
  store: [] as Array<{ recordingId: string; seq: number; blob: Blob }>,
  cleared: { count: 0 },
  repair: {
    result: null as Blob | null,
    holes: [] as Array<{ at: number; lengthS: number }>,
    calls: [] as Array<{ size: number; durationMs: number }>,
  },
  patched: { calls: 0 },
}));

vi.mock('../db', () => ({
  appendChunk: async (recordingId: string, seq: number, blob: Blob) => { store.push({ recordingId, seq, blob }); },
  collectChunkCopies: async (recordingId: string) => store.filter(c => c.recordingId === recordingId).map(c => c.blob),
  collectChunks: async (recordingId: string) => store.filter(c => c.recordingId === recordingId).map(c => c.blob),
  clearChunks: async () => { cleared.count++; },
}));
vi.mock('../../services/saveHealth', () => ({ reportSaveFailure: () => {} }));
vi.mock('./webmGapRepair', () => ({
  repairLiveRecording: async (whole: Blob, durationMs: number, onRepaired?: (r: { holes: typeof repair.holes }) => void) => {
    repair.calls.push({ size: whole.size, durationMs });
    if (repair.result) onRepaired?.({ holes: repair.holes });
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
    const { blob, mimeType } = await rec.stop();

    expect(mimeType).toBe('audio/mp4');
    expect(blob.size).toBe(5);
    expect(cleared.count).toBe(0);
    expect(store.filter(c => c.recordingId === 'rec-1')).toHaveLength(2);
    vi.unstubAllGlobals();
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
    const out = await rec.stop();
    vi.unstubAllGlobals();
    FakeMediaRecorder.supported = 'audio/mp4';
    return out;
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

  it('hands on where the repair put its lost frames', async () => {
    repair.result = new Blob([new Uint8Array(9)], { type: 'audio/webm;codecs=opus' });
    repair.holes = [{ at: 12.5, lengthS: 0.3 }, { at: 40, lengthS: 0.06 }];
    const { holes } = await record('rec-4');
    expect(holes).toEqual([{ at: 12.5, lengthS: 0.3 }, { at: 40, lengthS: 0.06 }]);
    repair.holes = [];
  });

  it('falls back to exactly the duration patch when the repair gives nothing', async () => {
    repair.result = null;
    patched.calls = 0;
    const { blob, holes } = await record('rec-3');
    expect(holes).toBeUndefined();
    expect(patched.calls).toBe(1);
    expect(await blob.text()).toBe('patched' + String.fromCharCode(1, 2, 3, 4, 5));
    expect(store.filter(c => c.recordingId === 'rec-3')).toHaveLength(2);
    expect(cleared.count).toBe(0);
  });
});
