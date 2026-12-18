import { RecognitionClient, onRunningRecognitions, recognitionSourcesNow, runningRecognitions } from './recognitionClient';
import { ANALYSIS_SAMPLE_RATE } from './sessionConfig';
import { keepTwins, keptTwins, twinsSearchKey } from './recognition/twinsKey';
import type { Twin } from './recognition/twins';

// ── A version's twins, when a detection is opened (twins.ts) ─────────────────
// Worked out in a search of the indexes switched on, as a recognition loads
// them, in this order:
//   1. kept: this page's or this device's answer under the same key
//      (twinsKey.ts) — at once;
//   2. an import running, its index loaded with the same key: its worker,
//      between two chunks of the file (a fraction of a second);
//   3. else, once no recognition runs, a search of its own: a recognition
//      worker that loads the copies kept and nothing else (`searchOnly`) —
//      seconds the first time on a phone, then kept a while for the next
//      detection opened, and let go (the index is tens of MB in memory).
// A live recording is never asked, and none is built beside it: the twins
// wait for it to end. Nothing is downloaded or built for them: an index with
// no copy on this device means no twins. The modal draws at once and shows
// them when they come; nothing is shown while they do.

/** The twins' own search, let go this long after its last answer. */
const KEEP_SEARCH_MS = 60_000;

/** `asked`: the questions it has not answered yet — it is not let go under
 *  them. `gone`: rejects once it is let go (its `ready` would never come). */
interface OwnSearch { client: RecognitionClient; key: string; cardsUnreachable: number; asked: number; gone: Promise<never>; leave: () => void }
let own: OwnSearch | null = null;
let letGo: ReturnType<typeof setTimeout> | null = null;
/** Keys whose search could not be made (a copy unreadable, the engine not
 *  loading): not tried again on this page — seconds each time, for nothing. */
const failed = new Set<string>();

function dropOwn(): void {
  if (letGo) clearTimeout(letGo);
  letGo = null;
  own?.client.dispose();
  own?.leave();
  own = null;
}

// A recognition starting: the twins' search makes room for it at once.
onRunningRecognitions(() => { if (runningRecognitions().size > 0) dropOwn(); });

/** Resolves on the next start or end of a recognition, or when `signal` aborts. */
function nextChange(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { off(); signal.removeEventListener('abort', done); resolve(); };
    const off = onRunningRecognitions(done);
    signal.addEventListener('abort', done);
  });
}

/** The twins of the version `settingId` of `tuneId` (twins.ts), best
 *  first; none when they cannot be worked out (an index without a copy here,
 *  a search that failed). Waits for a live recording to end; given up, with
 *  none, once `signal` aborts (the modal closed). */
export async function twinsOf(tuneId: string, settingId: string, signal: AbortSignal): Promise<Twin[]> {
  const sources = recognitionSourcesNow();
  const key = await twinsSearchKey(sources, sources.cardsKey).catch(() => null);
  if (key === null || failed.has(key)) return [];
  const kept = await keptTwins(settingId, key);
  if (kept) return kept;
  for (;;) {
    if (signal.aborted) return [];
    const running = [...runningRecognitions()];
    if (running.length > 0) {
      // An import loaded with the same indexes answers; anything else running
      // (a live recording, an import of other indexes, one still loading) is
      // waited for.
      const file = running.length === 1 && running[0]!.file && running[0]!.isReady ? running[0]! : null;
      if (file && (await file.searchKey) === key) {
        try {
          const twins = await file.twins(tuneId, settingId);
          await keepTwins(settingId, key, twins);
          return twins;
        } catch {
          // ended meanwhile: as below
        }
      }
      await nextChange(signal);
      continue;
    }
    // Kept meanwhile by another call (the same detection opened twice).
    const keptNow = await keptTwins(settingId, key);
    if (keptNow) return keptNow;
    const mine = ownSearch(key);
    mine.asked++;
    try {
      await Promise.race([mine.client.ready, mine.gone]);
      const twins = await mine.client.twins(tuneId, settingId);
      // Kept under the key its worker was started with, read just before it
      // loaded the copies; not kept when a card could not be read (Drive out
      // of reach): the same key would give it back without that card.
      const loadedKey = await mine.client.searchKey;
      if (loadedKey !== null && mine.cardsUnreachable === 0) await keepTwins(settingId, loadedKey, twins);
      return twins;
    } catch {
      // Let go for a recognition starting (the loop waits for it), or failed:
      // this version's question (the search stands), or the search itself.
      if (own === mine) {
        if (mine.client.isReady) return [];
        dropOwn();
        failed.add(key);
      }
      if (runningRecognitions().size === 0) return [];
    } finally {
      mine.asked--;
      if (own === mine) holdOwn();
    }
  }
}

/** The twins' own search for `key`, made unless the one there is it. */
function ownSearch(key: string): OwnSearch {
  if (own?.key === key) {
    holdOwn();
    return own;
  }
  dropOwn();
  let leave!: () => void;
  const gone = new Promise<never>((_, reject) => { leave = () => reject(new Error('let go')); });
  gone.catch(() => { /* raced against ready only */ });
  const made: OwnSearch = {
    key, cardsUnreachable: 0, asked: 0, gone, leave,
    client: new RecognitionClient(ANALYSIS_SAMPLE_RATE, {
      onCardsUnreachable: count => { made.cardsUnreachable = count; },
    }, { searchOnly: true }),
  };
  own = made;
  holdOwn();
  return made;
}

function holdOwn(): void {
  if (letGo) clearTimeout(letGo);
  letGo = setTimeout(() => { if (own && own.asked > 0) holdOwn(); else dropOwn(); }, KEEP_SEARCH_MS);
}
