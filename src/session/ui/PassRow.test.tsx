// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';

// A passage asked for and no longer wanted by the time it comes: from Drive,
// seconds later, or from the device.

const io = vi.hoisted(() => ({
  passage: (() => {}) as (clip: unknown) => void,
  local: null as null | ((blob: unknown) => void),
  hasLocal: false,
}));
vi.mock('../../store', () => ({
  appState: { value: { modules: { 'tune-analyser': { sessions: { s: { id: 's', duration: 100 } }, syncedAudio: { s: { fileId: 'f', bytes: 10 } } } } } },
}));
vi.mock('../../services/driveService', () => ({ COMPANION_GONE: 'gone', readCompanionRange: async () => null }));
vi.mock('../db', async () => {
  const { signal } = await import('@preact/signals');
  return {
    loadSessionAudio: () => (io.hasLocal ? new Promise(r => { io.local = r; }) : Promise.resolve(undefined)),
    fetchSyncedAudio: async () => null, audioDownloadProgress: signal({}), audioArrivals: signal(new Set()),
  };
});
vi.mock('../audio/remotePassage', () => ({ fetchRemotePassage: () => new Promise(r => { io.passage = r; }) }));
vi.mock('../audioDownloads', () => ({ audioDownloadMode: { value: 'auto' } }));
vi.mock('../../components/useMediaVolume', () => ({ useMediaVolume: () => {} }));
vi.mock('../scoreFollowClient', () => ({}));
vi.mock('./clips', () => ({ ClipControls: () => null }));
vi.mock('./abcPreview', () => ({ AbcPreview: () => null }));
vi.mock('./ScoreFollowView', () => ({ mountScoreFollow: () => {} }));
vi.mock('../../components/modal', () => ({ showModal: () => {}, closeModal: () => {}, alertModal: () => {} }));

const { useSlicePlayer } = await import('./PassRow');

const play = vi.fn(async () => {});
const pause = vi.fn();
const made = vi.fn(() => 'blob:x');
HTMLMediaElement.prototype.play = play;
HTMLMediaElement.prototype.pause = pause;
URL.createObjectURL = made;
URL.revokeObjectURL = () => {};
const settle = () => new Promise(r => setTimeout(r, 5));

let player: ReturnType<typeof useSlicePlayer>;
function Host() { player = useSlicePlayer(); return <audio {...player.audioProps} />; }
const detection = { id: 'd', start: 10, end: 20 } as never;

async function asked(hasLocal: boolean) {
  const box = document.createElement('div');
  await act(async () => { render(<Host />, box); });
  io.hasLocal = hasLocal;
  const done = player.play('s', detection);
  await settle();
  play.mockClear();   // the one that unlocks the element, inside the tap
  pause.mockClear();
  return { done, leave: () => act(async () => { render(null, box); }) };
}

describe('a passage no longer wanted', () => {
  beforeEach(() => { made.mockClear(); });

  it('stays silent when it comes from Drive after the screen was left, nothing kept of it', async () => {
    const { done, leave } = await asked(false);
    await leave();
    expect(pause).toHaveBeenCalled();
    io.passage({ blob: new Blob(['x']) });
    await done;
    expect(play).not.toHaveBeenCalled();
    expect(made).not.toHaveBeenCalled();
  });

  it('plays when the screen is still there', async () => {
    const { done } = await asked(false);
    io.passage({ blob: new Blob(['x']) });
    await done;
    expect(play).toHaveBeenCalledOnce();
  });

  it('stays silent when stopped while the recording was being read', async () => {
    const { done } = await asked(true);
    player.stop();
    io.local!(new Blob(['x']));
    await done;
    expect(play).not.toHaveBeenCalled();
  });
});
