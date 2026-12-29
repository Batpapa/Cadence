import { t } from './i18nService';
import { describeFailure, failureCause, networkCause, HttpError } from './networkRequest';

/** A batch fetch that aborted on one specific tune. Every batch import commits
 *  all-or-nothing — it fetches everything first and writes only once every
 *  phase has succeeded — so when one stops, the only thing the user can act on
 *  is *which* tune stopped it. A bare "fetch failed: 404" says nothing against
 *  a pasted list of fifty IDs, or a playlist of three hundred.
 *
 *  `ref` is the source-qualified externalId (`thesession:97`), not a bare
 *  number: an IrishTuneInfo batch can redirect part of itself through
 *  TheSession, and an AI-pasted package can mix both sources outright, so the
 *  number alone would be ambiguous exactly where it matters.
 *
 *  `tuneName` is only set when the batch already knew the name before
 *  fetching — a tunebook, playlist, or mapping listing carries names; a pasted
 *  list of IDs has nothing but the numbers. */
export class TuneFetchError extends Error {
  constructor(readonly ref: string, readonly tuneName: string | undefined, cause: unknown) {
    // `cause` kept (2026-12-06): what failed on that tune — the network, or a
    // server's answer — decides how it is told (networkRequest.ts).
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'TuneFetchError';
  }
}

/** irishtune.info's page for this tune could not be read by the server (its
 *  `ParseError`): it stays so until the server learns that page, so a batch
 *  goes past it, where a server that is only busy ends it. */
export class TuneUnreadableError extends Error {
  constructor(readonly ref: string, message: string) {
    super(message);
    this.name = 'TuneUnreadableError';
  }
}

/** HTTP 451 — TheSession answers this for a tune that is not publicly
 *  available for legal reasons (e.g. thesession:5175). It is a standing
 *  verdict on that one tune, not a failure of the batch around it: retrying
 *  never helps, and aborting a fifty-tune import over one blocked tune helps
 *  nobody. Batch paths therefore skip these and report them at the end,
 *  instead of stopping. */
export class TuneUnavailableError extends Error {
  constructor(readonly ref: string) {
    super(`${ref} is unavailable for legal reasons (451)`);
    this.name = 'TuneUnavailableError';
  }
}

/** A tune a batch went past without importing. `notFound`: the source has no
 *  such tune (a 404) — gone past like a 451 since 2026-12-06 (the user), where
 *  it used to throw the whole batch away; absent, it is the 451. */
export interface SkippedTune {
  id: number;
  name?: string;
  notFound?: true;
  /** Its page could not be read (TuneUnreadableError). */
  unreadable?: true;
  /** Named when it is not TheSession, so that two catalogues' bare ids in one
   *  summary are not mistaken for each other. */
  source?: string;
}

/** Whether a batch goes past this failure (the tune is not to be had: 451,
 *  404, a page nobody can read) rather than abandon the lot — anything else (the network) still does.
 *  Null when it does not; the entry to record otherwise. */
export function skippableTune(e: unknown, id: number, name: string | undefined): SkippedTune | null {
  const inner = e instanceof TuneFetchError ? (e.cause ?? e) : e;
  if (e instanceof TuneUnavailableError || inner instanceof TuneUnavailableError) return { id, name };
  if (inner instanceof HttpError && inner.status === 404) return { id, name, notFound: true };
  if (inner instanceof TuneUnreadableError) return { id, name, unreadable: true };
  return null;
}

/** The clauses a batch summary appends for the tunes it went past: those not
 *  publicly available (451), those the source does not have (404), then those
 *  whose page could not be read. */
export function skippedClauses(skipped: SkippedTune[]): string[] {
  const out: string[] = [];
  const legal = skipped.filter(s => !s.notFound && !s.unreadable);
  const missing = skipped.filter(s => s.notFound);
  const unreadable = skipped.filter(s => s.unreadable);
  if (legal.length > 0) {
    out.push(t(legal.length === 1 ? 'theSession.status.batchBlocked' : 'theSession.status.batchBlockedPlural',
      { count: legal.length, tunes: legal.map(describeTune).join(', ') }));
  }
  if (missing.length > 0) {
    out.push(t(missing.length === 1 ? 'theSession.status.batchNotFound' : 'theSession.status.batchNotFoundPlural',
      { count: missing.length, tunes: missing.map(describeTune).join(', ') }));
  }
  if (unreadable.length > 0) {
    out.push(t(unreadable.length === 1 ? 'theSession.status.batchUnreadable' : 'theSession.status.batchUnreadablePlural',
      { count: unreadable.length, tunes: unreadable.map(describeTune).join(', ') }));
  }
  return out;
}

/** "Cooley's (1)", or just "1" when the batch never learned the name. */
export function describeTune(tune: SkippedTune): string {
  const id = tune.source ? `${tune.source} ${tune.id}` : String(tune.id);
  return tune.name ? `${tune.name} (${id})` : id;
}

/** Runs `fetch`, labelling any failure with the tune it happened on. An
 *  already-labelled failure passes through untouched: the innermost fetch is
 *  the one that knows which tune it was actually on. */
export async function withTuneIdentity<T>(ref: string, name: string | undefined, fetch: () => Promise<T>): Promise<T> {
  try {
    return await fetch();
  } catch (e) {
    // A 451 is a verdict on the tune, not an anonymous failure: it must reach
    // the batch loop intact so that loop can decide to skip rather than abort.
    if (e instanceof TuneFetchError || e instanceof TuneUnavailableError) throw e;
    throw new TuneFetchError(ref, name, e);
  }
}

/** Status line for a failed import: names the tune when the failure was on one
 *  specific tune, otherwise the plain message under `fallbackKey` — a tunebook
 *  pagination error, a cold scraper, a network drop before the first fetch. */
export function tuneFetchStatus(e: unknown, fallbackKey: string): string {
  if (e instanceof TuneUnavailableError) return t('common.tuneUnavailable', { ref: refLabel(e.ref) });
  if (e instanceof TuneFetchError) {
    // The network said as the network ("hors connexion"), not as the raw
    // "Failed to fetch" a browser hands over (2026-12-06).
    return t(e.tuneName ? 'common.tuneFetchErrorNamed' : 'common.tuneFetchError', {
      name: e.tuneName ?? '',
      ref: refLabel(e.ref),
      message: tuneFailureCause(e),
    });
  }
  return describeFailure(e, message => t(fallbackKey, { message }));
}

/** A reference as the summaries write it (2026-12-06): « 78 » for TheSession,
 *  « irishtune.info 5 » — never the internal « thesession:78 ». */
function refLabel(ref: string): string {
  const [source, id] = ref.split(':');
  if (id === undefined) return ref;
  return source === 'thesession' ? id : source === 'irishtuneinfo' ? `irishtune.info ${id}` : ref;
}

/** Why one tune could not be had, as a short cause: the source's own two
 *  verdicts in words (a 404, a 451), else the network's or the server's — never
 *  « TheSession fetch failed: 404 » (the tester, 2026-12-06). Looks inside a
 *  TuneFetchError, where a batch keeps what really happened. */
export function tuneFailureCause(e: unknown): string {
  const inner = e instanceof TuneFetchError ? (e.cause ?? e) : e;
  if (inner instanceof TuneUnavailableError) return t('common.tuneCause.unavailable');
  if (inner instanceof HttpError && inner.status === 404) return t('common.tuneCause.notFound');
  if (inner instanceof TuneUnreadableError) return t('common.tuneCause.unreadable');
  return networkCause(inner) ?? failureCause(inner);
}
