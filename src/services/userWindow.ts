import { userKey } from '../userLocalKeys';
import { isNative } from '../native/platform';

// ── One window per user ──────────────────────────────────────────────────────
// Decided by the user on 2026-12-29, "like WhatsApp": a second window opened
// on a user already open in another one says so instead of opening, and « use
// here » makes the other one stop.
//
// Why: each window holds the whole library in memory and every save writes all
// of it. Two windows on one user meant that the older one's next change put
// its own older library back over what the other had done, on this device and,
// the sync point being shared (localStorage), on Drive too, with no conflict
// raised (audit of 2026-12-28). Two windows on two users have nothing in
// common and stay allowed.
//
// Two things hold it together:
//  · a Web Lock named after the user, EXCLUSIVE, held for the life of the page.
//    Not the one of identityRename.ts, which windows share, and whose refusal
//    reloads the page. The browser frees it when the page goes, crashes
//    included, so nothing can be left locked;
//  · the window's own token in localStorage, read just before each write of the
//    library (db.ts) and each request to Drive. A lock can be taken over from a
//    window the system has frozen; when that one wakes, what was queued in it
//    could run before it hears of it. The token is read there and then.
//
// The window that loses its user RELOADS, and so comes back to the notice:
// a fresh page is the only certain way that nothing of the old one — timers,
// a Drive push waiting its turn — writes afterwards.
//
// Not in the Android app, which has a single window; nor without Web Locks (a
// browser older than Cadence supports), where windows are as they were.

/** How long a start waits for the lock before calling the user taken: the
 *  page being reloaded, whose lock is freed a moment after the new one asks. */
const RELOAD_GRACE_MS = 1000;
/** Without an answer for this long, the other window is frozen or stuck, and
 *  the user is taken from it. A message is delivered to a hidden window at
 *  once, and its answer waits only for one save of the library. */
const ANSWER_MS = 5000;
/** The other window said it was leaving: how long its reload may take. */
const LEAVE_MS = 10_000;

const lockName = (id: string) => `cadence-window-${id}`;

type Message =
  | { type: 'ask' }
  | { type: 'busy' }
  | { type: 'leaving' };

interface Held {
  id: string;
  /** Null when localStorage refused it: the lock alone then decides. */
  token: string | null;
  lost: boolean;
  release: () => void;
  channel: BroadcastChannel | null;
}

let held: Held | null = null;

export interface WindowHandover {
  /** Work under way that leaving would lose. */
  busy: () => boolean;
  /** Everything not yet on this device, written. Rejects when it cannot be. */
  save: (id: string) => Promise<void>;
}

let handover: WindowHandover = { busy: () => false, save: () => Promise.resolve() };

/** What this window does when another one asks for its user (main.ts). */
export function setWindowHandover(h: WindowHandover): void { handover = h; }

function locks(): LockManager | undefined {
  return typeof navigator === 'undefined' || isNative() ? undefined : navigator.locks;
}

function openChannel(id: string): BroadcastChannel | null {
  return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(lockName(id));
}

/** Whether another window has taken `id` from this one: it must write nothing
 *  of it any more. False for a user this window never held. */
export function userWindowLost(id: string): boolean {
  if (held?.id !== id) return false;
  if (held.lost) return true;
  if (held.token === null) return false;
  try {
    const now = localStorage.getItem(userKey('activeWindow', id));
    return now !== null && now !== held.token;
  } catch { return false; }
}

/** Back to a fresh page, which will show the notice. Never resolves: whatever
 *  was about to be written is not. */
export function leaveToOtherWindow(): Promise<never> {
  location.reload();
  return new Promise<never>(() => { /* the page is going */ });
}

function hold(id: string, release: () => void): Held {
  held?.channel?.close();
  held?.release();
  let token: string | null = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  try { localStorage.setItem(userKey('activeWindow', id), token); } catch { token = null; }
  const channel = openChannel(id);
  const mine: Held = { id, token, lost: false, release, channel };
  held = mine;
  let leaving = false;
  const say = (m: Message) => channel?.postMessage(m);
  channel?.addEventListener('message', (e: MessageEvent<Message>) => {
    if (e.data.type !== 'ask' || leaving) return;
    if (handover.busy()) { say({ type: 'busy' }); return; }
    leaving = true;
    void handover.save(id).then(() => {
      // Something may have started while it saved.
      if (handover.busy()) { leaving = false; say({ type: 'busy' }); return; }
      say({ type: 'leaving' });
      void leaveToOtherWindow();
    }, () => { leaving = false; say({ type: 'busy' }); });
  });
  return mine;
}

/** Asks for the lock; when it is granted, this window has the user for the
 *  life of the page. `waitMs`: 0 answers at once. */
function request(id: string, how: { waitMs: number } | 'steal'): Promise<boolean> {
  const manager = locks();
  if (!manager) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    const abort = new AbortController();
    const timer = how !== 'steal' && how.waitMs > 0 ? setTimeout(() => abort.abort(), how.waitMs) : null;
    const options: LockOptions = how === 'steal' ? { steal: true }
      : how.waitMs > 0 ? { signal: abort.signal }
      : { ifAvailable: true };
    let mine: Held | null = null;
    manager.request(lockName(id), options, lock => {
      if (timer) clearTimeout(timer);
      if (!lock) { resolve(false); return undefined; }
      return new Promise<void>(release => { mine = hold(id, release); resolve(true); });
    }).catch(() => {
      // Held, then taken over by a window that got no answer from this one.
      if (mine) { mine.lost = true; if (held === mine) void leaveToOtherWindow(); return; }
      // The wait is over — or the browser refuses locks altogether, and
      // opening the user matters more than guarding it.
      resolve(!abort.signal.aborted);
    });
  });
}

/** Takes `id` for this window at its start. False: another window has it. */
export async function claimUserWindow(id: string): Promise<boolean> {
  if (held?.id === id) return !userWindowLost(id);
  return request(id, { waitMs: RELOAD_GRACE_MS });
}

/** Takes `id` if the other window has gone since — without asking it. */
export function claimIfFree(id: string): Promise<boolean> {
  return request(id, { waitMs: 0 });
}

/** « Use here »: the other window saves and stops, and this one has the user.
 *  False when it is in the middle of something that stopping would lose. */
export async function takeUserWindow(id: string): Promise<boolean> {
  if (await claimIfFree(id)) return true;
  const channel = openChannel(id);
  if (!channel) return request(id, 'steal');
  const answer = await new Promise<Message['type'] | null>(resolve => {
    const timer = setTimeout(() => resolve(null), ANSWER_MS);
    channel.addEventListener('message', (e: MessageEvent<Message>) => {
      if (e.data.type === 'ask') return;   // another window waiting as this one is
      clearTimeout(timer);
      resolve(e.data.type);
    });
    channel.postMessage({ type: 'ask' } satisfies Message);
  });
  channel.close();
  if (answer === 'busy') return false;
  if (answer === 'leaving' && await request(id, { waitMs: LEAVE_MS })) return true;
  return request(id, 'steal');
}
