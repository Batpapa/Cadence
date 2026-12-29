import { signal, effect } from '@preact/signals';
import type { AppState, AppContext, Route } from './types';
import { emptyState } from './services/migration';
import { saveUser } from './db';
import { userKey } from './userLocalKeys';
import { syncToCloud, countEdit, uncountEdit, resumePendingSync, refreshFromDrive } from './services/driveService';
import { librarySaveFailing, reportSaveFailure, reportSaveRecovered } from './services/saveHealth';
import { withTimeout } from './utils';
import { normaliseState } from './services/stateNormalise';
import { setDateFormatPref } from './services/dateFormat';
import { currentLanguage, setLanguage } from './services/i18nService';
import { closeTopOverlay } from './components/overlayStack';
import { sessionsOf } from './session/detections';
import { sessionTreeOf } from './session/sessionTree';
import { transcriptionModuleOf } from './transcription/model';

export const appState    = signal<AppState>(emptyState());
export const routeSignal = signal<Route>({ view: 'folder', folderId: null });
/** Bumped ONLY when the whole state is replaced from OUTSIDE (a Drive apply) —
 *  never on ordinary local mutations. Views hold mount-time copies of the data
 *  they edit (drafts, edit modes: e.g. card.tsx's importanceDraft), so a wholesale replacement must remount them to be visible —
 *  appRoot keys the view tree on this. A local mutation must NOT remount:
 *  it would wipe the very draft being typed. */
export const stateEpoch  = signal(0);
export const canGoBack   = signal(false);
export const canGoForward = signal(false);


function isValidRoute(route: Route, user: AppState): boolean {
  switch (route.view) {
    case 'folder':  return route.folderId === null || !!user.folders[route.folderId];
    case 'deck':    return !!user.decks[route.deckId];
    case 'card':    return !!user.cards[route.cardId];
    case 'study':   return route.deckId ? !!user.decks[route.deckId] : (route.cardIds?.length ?? 0) > 0;
    case 'library':  return true;
    case 'modules':  return true;
    // A finished analysis lives in `user.modules` (session/db.ts), so it
    // answers here like a card does. A draft being recorded is not there, but
    // no route names one: the live screen is the bare `{view:'sessions'}`, and
    // stop() promotes the analysis before navigating to it (LiveSession.tsx).
    // The folder of analyses too, since it became a history entry of its own
    // (2026-11-20): back after deleting one would otherwise land in it.
    case 'sessions': return (!route.sessionId || !!sessionsOf(user)[route.sessionId])
      && (!route.folder || !!sessionTreeOf(user).folders[route.folder]);
    case 'trending': return true;
    case 'transcriptions': return (!route.id || !!transcriptionModuleOf(user)?.transcriptions[route.id])
      && (!route.folder || !!transcriptionModuleOf(user)?.folders?.[route.folder]);
  }
}

/** Reads the last route saved for this user, validated against their current data. */
export function loadSavedRoute(user: AppState): Route | null {
  try {
    const raw = localStorage.getItem(userKey('lastRoute', user.id));
    if (!raw) return null;
    const route = JSON.parse(raw) as Route;
    if (isValidRoute(route, user)) return route;
    // A folder of analyses deleted since: the analyser is still where the user
    // was, so reopen it at its root rather than send them home — which is what
    // this did before that folder counted in isValidRoute.
    if (route.view === 'sessions' && route.folder) {
      const atRoot = { ...route, folder: undefined };
      return isValidRoute(atRoot, user) ? atRoot : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Persists every future route change for this user. Call once per session, after restoring the saved route. */
export function initRoutePersistence(userId: string): void {
  initHistory(userId);
  effect(() => {
    const route = JSON.stringify(routeSignal.value);
    // Refused: the next start opens on the root, and nothing else is lost.
    try { localStorage.setItem(userKey('lastRoute', userId), route); } catch { /* see above */ }
  });
}

// ── History, and the scroll position that belongs to each entry ──────────────
//
// Offsets are keyed by HISTORY ENTRY, not by route: going back to a list must
// land where that particular visit left off, while arriving at the same list
// afresh — a sidebar link, a command palette jump — must start at the top.
// Keying by route conflates the two and gets the second one wrong.
//
// (Briefly tried the other way on 2026-09-08, as a fallback for reaching a
// section through the sidebar. Reverted: going back and clicking a section are
// not the same gesture, and pretending otherwise makes a deliberate "show me
// this list" land somewhere the user did not ask to be.)
//
// Only the id travels through here — the offsets themselves are written by the
// view layer (components/scrollRestoration.ts), which is the only part that
// knows which element scrolls.

// ── The browser IS the history ───────────────────────────────────────────────
// Until 2026-09-10 this file kept its own back and forward stacks, and the
// browser knew nothing: the app declares `display: standalone`, so on Android
// the system back gesture left the application instead of going back. Two
// users reported it, and it is the gesture one of them made moments before
// losing every recording on their phone.
//
// The two models were already the same shape — a back stack, a forward stack
// truncated on every new navigation, a cursor, a scroll offset per entry — so
// this is an engine swap rather than a graft. `popstate` is now the ONLY thing
// that changes the route on a back or forward, and the "<" / ">" buttons go
// through it too: one source of truth instead of two that can drift.
//
// Entries carry NO url. `pushState(state, '')` with no third argument keeps the
// address bar untouched, which matters here: the app is served from GitHub
// Pages, which has no SPA fallback, so a real path would 404 on a refresh. The
// price is that routes are not linkable — which they were not before either.
// Hash routing is the upgrade path if that ever changes; nothing here forbids it.
//
// A position index rather than a step-by-step mirror, because a back can move
// by more than one entry (the long-press menu on desktop). `idx` is where we
// are, `maxIdx` the furthest forward that still exists, and the two answer
// canGoBack/canGoForward exactly — the platform offers no way to ask whether a
// forward entry exists, which is the one thing we still have to count.

interface NavState {
  /** The one entry that sits BEHIND the app, so a back at the root has
   *  something to land on. Without it the first entry is the tab's first
   *  entry, the document unloads, and popstate never fires — which meant a
   *  back with a dialog open left the app instead of closing the dialog. */
  sentinel?: true;
  /** Ours, so an entry pushed by anything else is left alone. */
  cadence: true;
  /** Position in this app's run of entries. */
  idx: number;
  /** Identity of the entry, for the scroll offsets — NOT the position: coming
   *  back and navigating elsewhere reuses an index but is a different entry. */
  nav: number;
  route: Route;
  /** Whose route this is. The browser's history survives a user switch, so
   *  without this a back could restore a route belonging to another profile. */
  userId: string;
}

let _navSeq = 0;
let _currentNav = 0;
let _idx = 0;
let _maxIdx = 0;
let _userId = '';
const _scrollByNav = new Map<number, number>();

/** Offsets outlive their entries only until this many have accumulated. The
 *  old bookkeeping dropped them alongside a 50-entry stack that no longer
 *  exists; a plain cap on insertion order does the same job without one. */
const MAX_SCROLL_MEMORY = 100;

/** Id of the history entry now on screen. Subscribed to from outside the
 *  component tree, so navigating costs no extra re-render of the app shell. */
export const navEntry = signal(0);

// ── Where one came from, lit up on the way back (2026-11-22, the user) ──────
// Back in a folder, "which recording was I in?". A link that leaves a page
// from one of its rows names that row — navigate's `from`, a key the row also
// carries as `data-from` (components/navOrigin.ts) — and the key is kept with
// the entry left. Going BACK to that entry, and only back, hands the key to
// the scroll restoration, which flashes the row once the page is placed. Not
// forward, not a breadcrumb climbing up, not any other link: those are not a
// way back (the user's rule). Nothing is stored: a reload starts with none.

/** What was clicked to leave each entry, by position. */
const _fromByIdx = new Map<number, string>();

/** The row to flash on the entry now on screen: set by a back, for that
 *  entry alone. */
let _flash: { nav: number; key: string } | null = null;

/** The `data-from` key to flash on entry `navId`, if it was reached by going
 *  back from a link that named one (scrollRestoration.ts). Handed over once:
 *  the page rebuilt later by a Drive apply does not flash it again. */
export function takeBackFlash(navId: number): string | null {
  if (_flash?.nav !== navId) return null;
  const key = _flash.key;
  _flash = null;
  return key;
}

export function rememberScroll(navId: number, top: number): void {
  _scrollByNav.set(navId, top);
  if (_scrollByNav.size > MAX_SCROLL_MEMORY) {
    // Map iterates in insertion order, so the first key is the oldest.
    _scrollByNav.delete(_scrollByNav.keys().next().value!);
  }
}

/** Where to land. A history entry that has been scrolled before answers with
 *  its own offset; anything else answers 0, which is the top — so arriving
 *  somewhere new needs no special case. */
export function recallScroll(navId: number): number {
  return _scrollByNav.get(navId) ?? 0;
}

// ── Where a page's player stood, for when it is come back to (2026-12-27) ──
// The offset brings a list back to where it was; it cannot bring back a play
// head, which is what a page showing one thing at a time stands on (an
// analysis's Focus view: a tester came back from a tune's card to its first
// tune). Kept like the offsets — by entry, in memory, for this run only —
// and tagged with what drew it (`owner`): the entry is the same after a page
// swapped in place for a sibling, the place is not.

const _placeByNav = new Map<number, { owner: string; place: unknown }>();

export function rememberPlace<T>(navId: number, owner: string, place: T): void {
  _placeByNav.delete(navId);   // re-inserted last: the cap drops the oldest
  _placeByNav.set(navId, { owner, place });
  if (_placeByNav.size > MAX_SCROLL_MEMORY) _placeByNav.delete(_placeByNav.keys().next().value!);
}

/** What `owner` left on entry `navId`, null when it left nothing there. */
export function recallPlace<T>(navId: number, owner: string): T | null {
  const kept = _placeByNav.get(navId);
  return kept?.owner === owner ? kept.place as T : null;
}

const stateFor = (route: Route): NavState =>
  ({ cadence: true, idx: _idx, nav: _currentNav, route, userId: _userId });

/** The route at each position of this run, as it was pushed or last replaced.
 *  The platform only ever hands back the CURRENT entry's state, so anything
 *  that needs to know what lies further back has to have kept it — which is
 *  what `leaveStudy` needs. Entries below the cursor are exactly the ones the
 *  browser still holds: a navigation overwrites the position it pushes and
 *  truncates everything above it, so nothing stale can be read going down —
 *  nor going up as far as `_maxIdx`, which that same truncation lowers. */
const _routeByIdx = new Map<number, Route>();

/** Back and forward are offered only when they would take somewhere: an entry
 *  naming something deleted is stepped over (popstate), so a run of nothing
 *  but those is no way back at all, and a button that does nothing must look
 *  like it (2026-11-08). Re-read on every move of the cursor AND on every
 *  change of the library — a deletion closes a way without moving anything.
 *  An entry this run holds no route for counts as alive: the button stays as
 *  it always was. */
function refreshNavFlags(): void {
  const user = appState.value;
  const alive = (i: number) => {
    const route = _routeByIdx.get(i);
    return !route || isValidRoute(route, user);
  };
  let back = false;
  for (let i = _idx - 1; i >= 0 && !back; i--) back = alive(i);
  let forward = false;
  for (let i = _idx + 1; i <= _maxIdx && !forward; i++) forward = alive(i);
  canGoBack.value    = back;
  canGoForward.value = forward;
}

/** `from`: the `data-from` key of the row clicked on the page being left,
 *  flashed when it is gone back to (takeBackFlash). */
export function navigate(route: Route, from?: string): void {
  // A filter typed a moment ago is still waiting for its write (replaceRoute):
  // on the entry being left, before the new one takes its place.
  if (_replaceTimer) replaceRouteNow(routeSignal.value);
  _arrivedBack = false;
  if (from !== undefined) _fromByIdx.set(_idx, from); else _fromByIdx.delete(_idx);
  _idx = _maxIdx = _idx + 1;
  _fromByIdx.delete(_idx);
  _currentNav = ++_navSeq;
  _routeByIdx.set(_idx, route);
  _flash = null;
  routeSignal.value  = route;
  refreshNavFlags();
  navEntry.value     = _currentNav;
  history.pushState(stateFor(route), '');
}

/** Rate at which the current entry is rewritten. The library view calls
 *  replaceRoute from an effect on its filters, so it fires on every
 *  keystroke in the search box — and browsers throttle history writes
 *  (Safari: 100 per 30 seconds), after which they start being dropped or
 *  throwing. The signal still moves immediately; only the write waits. */
const REPLACE_THROTTLE_MS = 400;
let _replaceTimer: ReturnType<typeof setTimeout> | null = null;

/** Rewrites the CURRENT entry rather than adding one: a filter change is the
 *  same visit, and giving each of them a history entry would make the back
 *  button walk backwards through someone typing. */
export function replaceRoute(route: Route): void {
  routeSignal.value = route;
  _routeByIdx.set(_idx, route);
  if (_replaceTimer) return;   // a trailing write is already scheduled
  _replaceTimer = setTimeout(() => {
    _replaceTimer = null;
    // Reads the signal rather than the captured argument: the last value
    // wins, which is the point of coalescing them.
    history.replaceState(stateFor(routeSignal.value), '');
  }, REPLACE_THROTTLE_MS);
}

/** replaceRoute without the wait, for a rewrite that is followed at once by a
 *  navigation: the trailing write would land after it, on the NEW entry, and
 *  the one being left would never be written at all. One write per user act
 *  — a study rating — is nowhere near what browsers throttle. */
export function replaceRouteNow(route: Route): void {
  if (_replaceTimer) { clearTimeout(_replaceTimer); _replaceTimer = null; }
  routeSignal.value = route;
  _routeByIdx.set(_idx, route);
  history.replaceState(stateFor(route), '');
}

/** The page swapped for one of its siblings, in place — an analysis's
 *  previous/next (2026-11-23): back then lands where the first of them was
 *  opened from, the folder, not on each one seen (the user's call). That
 *  page flashes on return the row it was left by; if that row was `was`, the
 *  page now on screen, it flashes `now` instead — the last one seen, where
 *  the user is, rather than the first one opened. */
export function replaceSibling(route: Route, was: string, now: string): void {
  if (_fromByIdx.get(_idx - 1) === was) _fromByIdx.set(_idx - 1, now);
  replaceRouteNow(route);
}

// Deliberately thin: they hand the gesture to the platform and let popstate do
// the work, so the button and the system gesture cannot diverge. Neither is
// synchronous — popstate arrives on a later task — which is why the enabled
// state is read from the signals rather than recomputed here.
export function goBack(): void { history.back(); }
export function goForward(): void { history.forward(); }

/** After deleting what is on screen: a U-turn, back to the page it was
 *  reached from — the deck, the filtered library, the folder of analyses with
 *  its filters — rather than to a root that knows nothing of where the user
 *  was. Reached by a click or by forward, that page is behind; reached by
 *  back, it is AHEAD, and that is where this goes (2026-11-08): Deck → A → B,
 *  back to A, delete A lands on B, the page just left. Entries naming
 *  something gone are stepped over on the way (popstate).
 *
 *  With nothing alive that way — the app reopened straight onto the page, or
 *  everything there deleted too — it stays, and the page says the thing is
 *  gone. A fallback destination per screen was weighed and refused: rules to
 *  maintain for a case that almost never happens. */
export function leaveDeletedPage(): void {
  if (_arrivedBack) { if (canGoForward.value) history.forward(); }
  else if (canGoBack.value) history.back();
}

/** Leaves the study session on screen for the page it was started from.
 *
 *  A plain back cannot do it: every card of a session is its own entry, so
 *  that back is from one card to the one before, which is right for the back
 *  button and wrong for "Back to deck" — that button used to reopen the last
 *  card rated, where a second rating is one tap away (seen 2026-09-15).
 *
 *  Goes back over the whole run of study entries in one jump rather than
 *  navigating forward to the deck, so the history stays what the user walked:
 *  the page they left, then forward to the session if they want it again.
 *
 *  Returns false when this run holds no page before the session — the app was
 *  reopened straight onto it — for the caller to choose where to go. */
export function leaveStudy(): boolean {
  for (let i = _idx - 1; i >= 0; i--) {
    const route = _routeByIdx.get(i);
    if (!route) return false;
    if (route.view !== 'study') { history.go(i - _idx); return true; }
  }
  return false;
}

/** Installs the bridge for this user, and makes the current route the baseline.
 *
 *  Called on every user open, which is also what re-baselines after a switch:
 *  entries pushed by the previous profile stay in the browser's stack, so they
 *  are recognised by their userId and answered with the home view rather than
 *  with someone else's route. */
function initHistory(userId: string): void {
  _userId = userId;
  _arrivedBack = false;
  _skipFrom = null;
  _idx = _maxIdx = 0;
  _flash = null;
  _fromByIdx.clear();
  _routeByIdx.clear();
  _routeByIdx.set(0, routeSignal.value);
  _currentNav = ++_navSeq;
  navEntry.value = _currentNav;
  refreshNavFlags();
  // Or the browser restores its own scroll position and fights _scrollByNav.
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  if (!_sentinelPushed) {
    _sentinelPushed = true;
    // Replace the current entry with the sentinel, then push the real
    // baseline on top of it. Net effect: one entry of ours behind the app.
    history.replaceState({ ...stateFor(routeSignal.value), sentinel: true }, '');
    history.pushState(stateFor(routeSignal.value), '');
  } else {
    history.replaceState(stateFor(routeSignal.value), '');
  }

  if (_popstateBound) return;
  _popstateBound = true;
  // A deletion can close the only way back without the cursor moving.
  effect(refreshNavFlags);
  window.addEventListener('popstate', (e) => {
    // Our own doing (see the forward below): the cursor is back where it
    // belongs and there is nothing to decide.
    if (_swallowNextPop > 0) { _swallowNextPop--; return; }

    const st = e.state as NavState | null;
    // Not ours (an entry from before the app loaded): nothing to apply.
    if (!st || st.cadence !== true) return;

    // Something is open on top: the gesture belongs to IT, not to the route.
    // Close one layer and put the cursor back where it was.
    //
    // `forward()`, NOT `pushState`. Both return the cursor, but pushState
    // TRUNCATES everything ahead of it — so closing a dialog after having
    // gone back used to destroy the forward history. forward() only moves
    // the cursor and leaves the entries alone.
    //
    // This is also why overlays own no history entry of their own: pushing
    // one on open would truncate the forward stack at the moment the dialog
    // APPEARS, which is worse — the entry would be gone before the user had
    // done anything at all.
    // Cancelled in the OPPOSITE direction to the gesture, or the cursor ends
    // up somewhere the app is not showing — and the swallow counter, primed
    // for an event that never comes, eats the next real one. The sentinel is
    // always behind us, so landing on it is always a back.
    const wentBack = st.sentinel === true || st.idx < _idx;
    if (closeTopOverlay()) {
      _swallowNextPop++;
      if (wentBack) history.forward(); else history.back();
      return;
    }

    // The sentinel, with nothing open: the user asked to leave, so let them.
    // (A skip below never steps onto it: it turns round at index 0.)
    if (st.sentinel) { history.back(); return; }

    // An entry naming something deleted since — a card, a deck, a folder, an
    // analysis — is stepped over, in the direction of the gesture, both ways
    // (user's rule, 2026-11-08): back after a deletion would otherwise reopen
    // the page just deleted, and forward after leaveDeletedPage the same.
    // Nothing is shown on the way: a route is only applied once a live entry
    // is reached. With none that way, the cursor returns to where the gesture
    // started and the screen does not move.
    //
    // By position (idx/maxIdx) rather than by reading `_routeByIdx` ahead:
    // entries left by an earlier load of the page are not in that map, while
    // the state each popstate hands over always carries its route.
    if (st.userId === _userId && !isValidRoute(st.route, appState.value)) {
      if (_skipFrom === null) _skipFrom = _idx;
      const more = wentBack ? st.idx > 0 : st.idx < _maxIdx;
      _idx = st.idx;
      if (more) {
        if (wentBack) history.back(); else history.forward();
        return;
      }
      const from = _skipFrom;
      _skipFrom = null;
      _swallowNextPop++;
      history.go(from - _idx);
      _idx = from;
      return;
    }
    _skipFrom = null;
    _arrivedBack = wentBack;

    _idx = st.idx;
    _currentNav = st.nav;
    refreshNavFlags();
    // Back only: the row this entry was left from, to be flashed once placed.
    const from = wentBack ? _fromByIdx.get(_idx) : undefined;
    _flash = from !== undefined ? { nav: _currentNav, key: from } : null;
    routeSignal.value  = st.userId === _userId ? st.route : { view: 'folder', folderId: null };
    navEntry.value     = _currentNav;
  });
}

let _popstateBound = false;
let _sentinelPushed = false;
/** popstate events this handler caused itself, and must not act on again.
 *  Cancelling a back means moving the cursor forward, which fires a second
 *  popstate for the entry we just returned to. */
let _swallowNextPop = 0;
/** Where the gesture now stepping over deleted entries started — the entry
 *  to return to if nothing alive lies that way. Null when not skipping. */
let _skipFrom: number | null = null;
/** Whether the page on screen was reached by going BACK, so that the page it
 *  was reached from lies ahead — what leaveDeletedPage turns round towards.
 *  False after a click, a forward, or a fresh load (direction unknown: the
 *  usual case, behind, is the guess). */
let _arrivedBack = false;

/** The single place a new state becomes the current one.
 *
 *  Derived fields are brought back in line here rather than at each site that
 *  could invalidate them: every state change in the app passes through this
 *  function or one of main.ts's boot paths, so recomputing unconditionally at
 *  the choke point cannot miss a writer — whereas enumerating writers can, and
 *  silently. Call it BEFORE persisting, so what is saved is what is shown.
 *
 *  Idempotent (see normaliseState), so a state that is already in order costs
 *  a pass and changes nothing. */
export function commitState(next: AppState): void {
  normaliseState(next);
  // Here, at the one point every state passes through, rather than at each
  // writer: a format changed on another device arrives by Drive.
  setDateFormatPref(next.dateFormat);
  // The language the same way, and before the state, whose change redraws in
  // it. Not a standalone page's: there the header's choice is the page's own,
  // and the user in memory keeps the language it was made with.
  if (!_ephemeral && next.language && next.language !== currentLanguage()) setLanguage(next.language);
  appState.value = next;
}

export async function mutate(fn: (user: AppState) => void): Promise<void> {
  const next = structuredClone(appState.value);
  fn(next);
  commitState(next);
  if (_ephemeral) return;
  _unsavedEdit = true;
  // Counted before the write AND after it (syncToCloud). Before: a page killed
  // between the write and what follows it left on this device a change nothing
  // knew it had to send, which the next copy from Drive replaced without a
  // question — and a reconciliation deciding meanwhile must know of it. After:
  // an upload leaving in between carries the state from before this one.
  const counted = countEdit();
  try {
    await saveOrReport(next);
  } catch (e) {
    // Not on this device: the next start must not believe it ahead of Drive.
    uncountEdit(counted);
    throw e;
  }
  syncToCloud(next);
}

/** The state on screen holds a change that is not on this device yet. */
let _unsavedEdit = false;

/** `mutate` for an operation announced as failed when its write is: a backup
 *  restored, analyses received. A refused `mutate` keeps its change on screen
 *  and writes it later, which is right for an edit made by hand — and wrong for
 *  these, which said « could not be imported » and then came in half done
 *  thirty seconds later, up to Drive included (2026-12-29). So the state from
 *  before comes back, and nothing is left to retry or to report but the
 *  rejection; a failure already shown stays as it was. Something else changed
 *  meanwhile stands on top of this, which can no longer be taken out from
 *  under it: then as `mutate`. */
export async function mutateOrNothing(fn: (user: AppState) => void): Promise<void> {
  const before = appState.value;
  const next = structuredClone(before);
  fn(next);
  commitState(next);
  if (_ephemeral) return;
  // Counted, and waited for by a page about to go, as an edit is (mutate).
  const unsavedBefore = _unsavedEdit;
  _unsavedEdit = true;
  const counted = countEdit();
  const write = saveUser(next);
  _lastWrite = write.catch(() => { /* below */ });
  try {
    await write;
  } catch (e) {
    uncountEdit(counted);
    if (appState.value === next) { commitState(before); _unsavedEdit = unsavedBefore; }
    else { reportSaveFailure('library', e); armSaveRetry(); }
    throw e;
  }
  if (appState.value === next) _unsavedEdit = false;
  libraryRecovered();
  syncToCloud(next);
}

/** A standalone page (TuneAnalyser/, 2026-10-26): the app's analyser for a user
 *  who lives in memory only — never written to the users' store (it would
 *  appear on the welcome screen), never sent to Drive. */
let _ephemeral = false;

/** Opens such a user: the state as given, the history bridge for back and
 *  forward, and no route remembered for next time. */
export function openEphemeralUser(user: AppState, route: Route): void {
  _ephemeral = true;
  commitState(user);
  routeSignal.value = route;
  initHistory(user.id);
}

/** Saves, and on failure says so and keeps trying — still rejecting, so that a
 *  caller whose next step assumes the write happened (condemning the bytes an
 *  edit replaced, say) does not take it.
 *
 *  What it deliberately does NOT do is push to Drive anyway. That looks like a
 *  free second copy and is a trap: the push records this device as in sync
 *  with Drive while its own database holds the older state, so the next launch
 *  loads that older state believing it current, and the next edit pushes it
 *  over the newer one — the shape of the 2026-08-31 loss. Drive hears about the
 *  changes once they are on this device, from the retry below. */
function saveOrReport(next: AppState): Promise<void> {
  const write = (async () => {
    try {
      await saveUser(next);
    } catch (e) {
      reportSaveFailure('library', e);
      armSaveRetry();
      throw e;
    }
    if (appState.value === next) _unsavedEdit = false;
    libraryRecovered();
  })();
  _lastWrite = write.catch(() => { /* its caller's to handle */ });
  return write;
}

let _lastWrite: Promise<void> = Promise.resolve();

/** How long a page about to go waits for the device to take the library. */
const SETTLE_MAX_MS = 10_000;

/** Before the page is left on purpose — a logout, an update, a pull to
 *  refresh: the write under way finished, and the library tried once more if
 *  the last one failed (room made since is often all it needed). False: what
 *  is on screen is not on this device and would go with the page, and the
 *  user must be told so first (components/leaveSafely.ts). */
export async function settleLocalSaves(): Promise<boolean> {
  try {
    await withTimeout(_lastWrite, SETTLE_MAX_MS, 'save_timeout');
    return await withTimeout(retrySave(), SETTLE_MAX_MS, 'save_timeout');
  } catch { return false; }
}

/** The user just opened (main.ts), as the migration and the repairs of the
 *  start left it, written back. Not waited for, and never a reason not to
 *  open: the library was read whole a moment ago, and a device too full to
 *  take it back must still show it — with the usual notice, and the usual
 *  retries — and let its owner make room (audit of 2026-12-28: it used to land
 *  on the recovery screen). */
export function saveOpenedUser(): void {
  void saveOrReport(appState.value).catch(() => { /* reported */ });
}

function libraryRecovered(): void {
  reportSaveRecovered('library');
  _disarmSaveRetry?.();
  _disarmSaveRetry = null;
}

const SAVE_RETRY_MS = 30_000;
let _saveRetry: ReturnType<typeof setInterval> | null = null;

/** While the library cannot be written: every 30 s, and on coming back to the
 *  foreground, write the CURRENT state — the whole of it, so one success
 *  catches up every change made while it failed — then let Drive have it.
 *  Stops by itself on the first success. */
function armSaveRetry(): void {
  if (_saveRetry) return;
  const attempt = () => { void retrySave(); };
  _saveRetry = setInterval(attempt, SAVE_RETRY_MS);
  document.addEventListener('visibilitychange', attempt);
  _disarmSaveRetry = () => {
    if (_saveRetry) clearInterval(_saveRetry);
    _saveRetry = null;
    document.removeEventListener('visibilitychange', attempt);
  };
}
let _disarmSaveRetry: (() => void) | null = null;

/** Also offered as a button on the failure notice. */
export async function retrySave(): Promise<boolean> {
  if (!librarySaveFailing()) return true;
  const current = appState.value;
  try { await saveUser(current); }
  catch { return false; }
  libraryRecovered();
  if (_unsavedEdit) {
    if (appState.value === current) _unsavedEdit = false;
    syncToCloud(current);
  } else {
    // Nothing was changed: the write that failed was the start's own, or that
    // of a copy from Drive. What Drive was not asked meanwhile, it is now.
    resumePendingSync(current);
    void refreshFromDrive(true);
  }
  return true;
}

/** Apply data received from Drive without triggering a sync-back. */
export async function applyFromDrive(fn: (user: AppState) => void): Promise<void> {
  const next = structuredClone(appState.value);
  fn(next);
  commitState(next);
  // The world changed under the user's feet: remount the current view so its
  // mount-time drafts re-derive from the applied state. If what it showed no
  // longer exists (a card deleted on another device), the view's own
  // not-found fallback handles it — no forced navigation.
  stateEpoch.value++;
  await saveOrReport(next);
}

export function getContext(): AppContext {
  return {
    user:         appState.value,
    route:        routeSignal.value,
    navigate,
    back:         goBack,
    forward:      goForward,
    canGoBack:    canGoBack.value,
    canGoForward: canGoForward.value,
    mutate,
  };
}
