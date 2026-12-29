import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Analysis } from './model';

// A recording interrupted by a crash, put back together from its chunks
// (2026-12-10): its timestamp holes filled as a stop would have
// (webmGapRepair.ts), from the chunks as stored, before the file is saved —
// and exactly the usual path whenever the repair gives nothing, or cannot be
// held to a duration it can trust.

const { log, state } = vi.hoisted(() => ({
  log: [] as string[],
  state: {
    drafts: [] as unknown[],
    chunks: [] as Blob[],
    windows: undefined as unknown[] | undefined,
    repaired: null as Blob | null,
    lengthMs: null as number | null,
    patchedMs: 0,
    finished: null as unknown as { duration: number },
    repairCalls: [] as Array<{ size: number; durationMs: number }>,
    saved: [] as Blob[],
  },
}));

vi.mock('./db', () => ({
  listDraftSessions: async () => state.drafts,
  collectChunks: async () => { log.push('chunks'); return state.chunks; },
  collectChunkCopies: async () => { log.push('copies'); return state.chunks; },
  clearChunks: async () => { log.push('clear'); },
  saveSessionAudio: async (_id: string, blob: Blob) => { log.push('saveAudio'); state.saved.push(blob); },
  saveFinishedMeta: async (s: { duration: number }) => { state.finished = s; log.push('saveMeta'); },
  finishedSessionMeta: async () => undefined,
  deleteDraft: async () => {},
  loadSessionAudio: async () => undefined,
  loadSessionWindows: async () => state.windows,
  deleteSessionWindows: async () => {},
  deleteSession: async () => {},
}));
vi.mock('./audio/webmGapRepair', () => ({
  repairLiveRecording: async (whole: Blob, durationMs: number) => {
    log.push('repair');
    state.repairCalls.push({ size: whole.size, durationMs });
    return state.repaired;
  },
  recordedMs: async () => state.lengthMs,
}));
vi.mock('./audio/webmDuration', () => ({
  patchWebmDuration: async (parts: Blob[], type: string, ms: number) => { state.patchedMs = ms; log.push('patch'); return new Blob(['patched', ...parts], { type }); },
}));

function draft(over: Partial<Analysis> = {}): Analysis {
  return {
    id: 'orphan-1', name: '', date: '2026-12-10T20:00:00.000Z', duration: 600,
    mimeType: 'audio/webm;codecs=opus', source: 'live', status: 'recording', annotations: [],
    ...over,
  } as Analysis;
}
const win = (wallMs?: number) => ({ tWindowStart: 0, tWindowEnd: 10, empty: true, candidates: [], ...(wallMs !== undefined ? { wallMs } : {}) });

beforeEach(() => {
  log.length = 0;
  state.chunks = [new Blob([new Uint8Array(3)]), new Blob([new Uint8Array(4)])];
  state.windows = [win(5_000), win(612_000), win(10_000)];
  state.repaired = null;
  state.lengthMs = null;
  state.repairCalls.length = 0;
  state.saved.length = 0;
});

async function recover(session: Analysis) {
  state.drafts = [session];
  const { recoverOrphanedSessions } = await import('./recovery');
  expect(await recoverOrphanedSessions()).toEqual([]);
}

describe('finalizeOrphan — holes repaired', () => {
  it('saves the repaired file, read from the chunks as stored, before they are cleared', async () => {
    state.repaired = new Blob([new Uint8Array(9)], { type: 'audio/webm;codecs=opus' });
    await recover(draft());
    expect(state.saved).toEqual([state.repaired]);
    // No copy, no duration patch: the repaired file has its own.
    expect(log).not.toContain('copies');
    expect(log).not.toContain('patch');
    expect(log.indexOf('repair')).toBeLessThan(log.indexOf('saveAudio'));
    expect(log.indexOf('saveAudio')).toBeLessThan(log.indexOf('clear'));
    // The whole recording, held to the last window read (later than the
    // draft's 600 s) and a window's hop past it.
    expect(state.repairCalls).toEqual([{ size: 7, durationMs: 612_000 + 5_000 }]);
  });

  it('falls back to exactly the usual path when the repair gives nothing', async () => {
    await recover(draft());
    expect(log).toContain('repair');
    expect(log).toContain('copies');
    expect(log).toContain('patch');
    expect(await state.saved[0]!.text()).toBe('patched' + String.fromCharCode(0).repeat(7));
    expect(log.indexOf('saveAudio')).toBeLessThan(log.indexOf('clear'));
  });

  it('holds the repair to the draft\'s duration when no window says more', async () => {
    state.windows = [win(), win(1_000)];
    await recover(draft({ duration: 300 }));
    expect(state.repairCalls).toEqual([{ size: 7, durationMs: 300_000 + 5_000 }]);
  });

  it('does not repair with no duration to hold it to', async () => {
    state.windows = undefined;
    await recover(draft({ duration: 0 }));
    expect(log).not.toContain('repair');
    expect(log).toContain('patch');
    expect(state.saved).toHaveLength(1);
  });

  it('leaves what is not a WebM, and a recording not kept, alone', async () => {
    await recover(draft({ mimeType: 'audio/mp4' }));
    expect(log).not.toContain('repair');
    expect(state.saved).toHaveLength(1);

    log.length = 0;
    state.saved.length = 0;
    await recover(draft({ id: 'orphan-2', discardAudio: true }));
    expect(log).not.toContain('repair');
    expect(state.saved).toHaveLength(0);
    expect(log).toContain('clear');
  });
});

// A page often hidden flushes many short chunks: counted at 5 s each, the
// recording was announced minutes too long (2026-12-29).
describe('the length of a recovered recording', () => {
  it('is what its file says, however many chunks it came in', async () => {
    state.chunks = Array.from({ length: 200 }, () => new Blob(['x']));
    state.lengthMs = 640_000;
    await recover(draft());
    expect(state.patchedMs).toBe(640_000);
    expect(state.finished.duration).toBe(640);
  });

  it('is estimated when the file does not say', async () => {
    await recover(draft());
    expect(state.patchedMs).toBe(600_000);
  });
});
