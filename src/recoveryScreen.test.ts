// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';

vi.stubGlobal('Blob', NodeBlob);

const { files } = vi.hoisted(() => ({ files: [] as Array<{ name: string; blob: Blob }> }));
vi.mock('./services/fileTransfer', async (orig) => ({
  ...(await orig<typeof import('./services/fileTransfer')>()),
  downloadBlob: (blob: Blob, name: string) => { files.push({ name, blob }); },
}));

const { showRecoveryScreen } = await import('./recoveryScreen');
const { emptyState } = await import('./services/migration');
const { saveSnapshot } = await import('./services/snapshotService');
const { readZipBlob } = await import('./services/zip');
const takes = await import('./transcription/audioDb');
const db = await import('./db');

const { CONTACT_EMAIL } = await import('./config');
const wait = (ms = 60) => new Promise(r => setTimeout(r, ms));
let root: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '';
  root = document.body.appendChild(document.createElement('div'));
  files.length = 0;
});

describe('the recovery screen', () => {
  it('lists the snapshots of a device left with no user at all', async () => {
    await saveSnapshot('gone-user', 'apply-drive', { ...emptyState(), id: 'gone-user' });
    await showRecoveryScreen(root);
    expect(root.querySelector('#recovery-users')!.textContent).toContain('No local users');
    expect(root.querySelector('#recovery-snapshots')!.textContent).toContain('gone-user');
  });

  it('leads to a mail to the author, never to a public page', async () => {
    await showRecoveryScreen(root, new Error('the disk said "no"'));
    const link = root.querySelector<HTMLAnchorElement>('#recovery-report')!;
    expect(link.href.startsWith('mailto:' + CONTACT_EMAIL + '?')).toBe(true);
    expect(decodeURIComponent(link.href)).toContain('the disk said "no"');
    expect(link.textContent).toContain(CONTACT_EMAIL);
    expect(root.innerHTML).not.toContain('github.com');
  });

  it('hands over the recordings transcribed, the take not transcribed yet included', async () => {
    const user = { ...emptyState(), id: 'u1', modules: { transcription: { transcriptions: { t1: { id: 't1', name: 'Untitled reel', mimeType: 'audio/webm' } } } } };
    await db.initDb();
    await db.saveUser(user);
    takes.initTranscriptionDbForUser('u1');
    await takes.putTranscriptionAudio('t1', new Blob([new Uint8Array([1, 2])], { type: 'audio/webm' }));
    await takes.putPendingTake({ audio: new Blob([new Uint8Array([3])], { type: 'audio/webm' }), label: 'Microphone', source: 'mic', duration: 1, mimeType: 'audio/webm' });
    // No recording of the analyser: the button is there for these alone.
    await showRecoveryScreen(root);
    await wait();
    const button = Array.from(root.querySelectorAll('button')).find(b => b.textContent!.startsWith('Audio'))!;
    expect(button.textContent).toContain('3 B');
    button.click();
    await wait(200);
    expect(files).toHaveLength(1);
    expect((await readZipBlob(files[0]!.blob)).map(e => e.name).sort()).toEqual(['transcription-microphone.webm', 'transcription-untitled-reel.webm']);
  });
});
