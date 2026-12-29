import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { BootScreenBody } from './bootScreen';
import { t, setLanguage, lastShownLanguage } from '../services/i18nService';
import { welcomeLanguage } from '../services/userService';
import { applyTheme } from '../services/themeService';
import { claimIfFree, takeUserWindow } from '../services/userWindow';

// ── « Already open in another window » ───────────────────────────────────────
// services/userWindow.ts says why a user is open in one window at a time; this
// is what the others show instead of the app, in the boot screens' manner
// (bootScreen.tsx): nothing of the user has been read yet.

function Screen({ userId, onTaken, onOtherUser }: {
  userId: string;
  onTaken: () => void;
  onOtherUser: (() => void) | null;
}) {
  const [state, setState] = useState<'idle' | 'taking' | 'busy'>('idle');
  const trying = useRef(false);

  const attempt = async (how: (id: string) => Promise<boolean>): Promise<boolean> => {
    if (trying.current) return false;
    trying.current = true;
    const mine = await how(userId);
    // Taken: no other attempt, the page is opening the user.
    if (mine) { setState('taking'); onTaken(); return true; }
    trying.current = false;
    return false;
  };

  const useHere = async () => {
    if (trying.current) return;
    setState('taking');
    if (!(await attempt(takeUserWindow))) setState('busy');
  };

  // Come back to after the other window was closed, it opens by itself: what
  // it says would no longer be true. Only then, and never by waiting in line
  // for the lock — the other window merely reloading would lose its user to
  // this one.
  useEffect(() => {
    const back = () => { if (document.visibilityState === 'visible') void attempt(claimIfFree); };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => { window.removeEventListener('focus', back); document.removeEventListener('visibilitychange', back); };
  }, []);

  const taking = state === 'taking';
  return (
    <div class="fixed inset-0 bg-bg flex items-center justify-center overflow-y-auto py-8" role="alertdialog" aria-label={t('otherWindow.title')}>
      <BootScreenBody looping={taking} title={t('otherWindow.title')}
        detail={t(taking ? 'otherWindow.taking' : state === 'busy' ? 'otherWindow.busy' : 'otherWindow.detail')}>
        <div class="mt-6 flex flex-col gap-2 w-full">
          <button class="btn-primary text-sm" disabled={taking} onClick={() => void useHere()}>{t('otherWindow.useHere')}</button>
          {onOtherUser && (
            <button class="btn-ghost text-sm" disabled={taking} onClick={() => { if (!trying.current) onOtherUser(); }}>{t('otherWindow.otherUser')}</button>
          )}
        </div>
      </BootScreenBody>
    </div>
  );
}

/** Shows the notice until this window has the user. It stays up, saying it is
 *  opening, until the app is drawn over it. `onOtherUser`: leaves for the
 *  welcome screen — then this never resolves. */
export function waitForUserWindow(root: HTMLElement, userId: string, onOtherUser: (() => void) | null): Promise<void> {
  // No user is loaded yet: the language the app last showed, this device's theme.
  setLanguage(lastShownLanguage() ?? welcomeLanguage());
  applyTheme();
  // As the app and the other boot screens do: hides the legal footer.
  document.documentElement.classList.add('app-open');
  return new Promise<void>(resolve => {
    render(<Screen userId={userId} onTaken={resolve} onOtherUser={onOtherUser && (() => {
      document.documentElement.classList.remove('app-open');
      onOtherUser();
    })} />, root);
  });
}
