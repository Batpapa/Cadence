// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';

// The settings while a recording or an import runs (2026-12-29): the reset
// emptied the database under a recording, which then had no head; leaving said
// nothing would be lost.

vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
class Observer { observe() {} disconnect() {} unobserve() {} }
vi.stubGlobal('ResizeObserver', Observer);
vi.stubGlobal('IntersectionObserver', Observer);

const { ModalHost, closeAllModals } = await import('./modal');
const { showSettingsModal, confirmLogout } = await import('./settingsModal');
const { setActiveLive, setActiveImport } = await import('../session/sessionStore');
const { t } = await import('../services/i18nService');
const store = await import('../store');

const settle = (ms = 30) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const dialog = () => document.body.textContent!;
let host: HTMLElement;

beforeAll(async () => {
  const db = await import('../db');
  const { emptyState } = await import('../services/migration');
  const { ensureCurrentUser, ensureCurrentProfile } = await import('../services/userService');
  await db.initDb();
  const user = emptyState();
  user.id = 'u'; ensureCurrentUser(user); ensureCurrentProfile(user);
  await db.saveUser(user);
  store.commitState(user);
  (await import('../session/db')).initSessionDbStandalone('u');
  (await import('../services/attachmentDb')).initAttachmentDbForUser('u');
  (await import('../transcription/audioDb')).initTranscriptionDbForUser('u');
});
beforeEach(async () => {
  host = document.createElement('div');
  document.body.append(host);
  await act(async () => { render(<ModalHost />, host); });
});
afterEach(async () => {
  setActiveLive(null); setActiveImport(null);
  await act(async () => { closeAllModals(); });
  render(null, host); host.remove();
});

async function pressReset() {
  await act(async () => { showSettingsModal(store.getContext(), 'storage'); });
  const button = () => Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('aria-label') === t('settings.reset') && !b.disabled);
  for (let i = 0; i < 100 && !button(); i++) await settle();
  await act(async () => { button()!.click(); });
  await settle();
}

it('the reset is refused under a recording, and asked otherwise', async () => {
  setActiveLive({} as never);
  await pressReset();
  expect(dialog()).toContain(t('settings.busy'));
  expect(dialog()).not.toContain(t('settings.reset.message', { size: '' }).slice(0, 27));
  setActiveLive(null);
  await act(async () => { closeAllModals(); });
  await pressReset();
  expect(dialog()).toContain(t('settings.reset.message', { size: '' }).slice(0, 27));
});

it('leaving says what it would cut', async () => {
  const asked = async () => {
    await act(async () => { confirmLogout(); });
    const said = dialog();
    await act(async () => { closeAllModals(); });
    return said;
  };
  expect(await asked()).toContain(t('settings.logout.message'));
  setActiveLive({} as never);
  expect(await asked()).toContain(t('settings.leave.live'));
  setActiveLive(null);
  setActiveImport({} as never);
  expect(await asked()).toContain(t('settings.leave.import'));
});
