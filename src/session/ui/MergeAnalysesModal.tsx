import { useEffect, useMemo, useState } from 'preact/hooks';
import type { AppContext } from '../../types';
import { t } from '../../services/i18nService';
import { showModal, renderModalBody, closeModalOf, MODAL_W } from '../../components/modal';
import { describeFailure } from '../../services/networkRequest';
import { holdUpdate } from '../../services/updateRequired';
import { generateId } from '../../utils';
import { analyserAudio, loadSessionAudio, loadSessionMeta, probeSyncedAudio, loadLatestSessionAudio, downloadSyncedAudioOnce } from '../db';
import { joinRecordings, JoinError, type Recording } from '../audio/joinAudio';
import { goesPast, planMerge, soundlessMerge, type MergeRefusal } from '../mergeAnalyses';
import { MergePartGone, saveMergedAnalysis } from '../saveMerge';
import { fmtSessionDateTime } from '../sessionNaming';
import type { Analysis } from '../model';
import { recutAttachedClip } from './clips';
import { recognitionRunning } from './sessionModule';
import { fmtLongTime } from './sessionUiShared';

// ── Merging a selection (2026-12-29) ─────────────────────────────────────────
// What the explorer's selection bar opens (AnalysisBrowser): what the merge
// will be — the analyses in playing order, the time between them — then the
// recordings brought together, joined, and one analysis in the place of all
// (mergeAnalyses.ts, saveMerge.ts). Until that is written, closing the window
// leaves everything as it was; from then on it stays until all is cleared.
//
// Without recordings (keepRecordings.ts off), the analyses are put end to end
// by their own lengths. When only some have one, or theirs cannot be joined,
// there is no keeping a part — a re-analysis would find nothing in the rest,
// and drop its tunes: those that exist go, on a box left unticked.

/** The run's handle on what it does, for the window's closing. */
interface Run { stopped: boolean; writing: boolean; download: AbortController | null }

/** Said as it is on the window. */
class Refused extends Error {}
/** One recorded as being on Drive, and no longer there. */
class NoRecording extends Refused {}

/** How many have a recording, here or on Drive. One that cannot be read counts:
 *  it is not for a merge to let go of it unsaid. */
async function countHeld(parts: readonly Analysis[]): Promise<number> {
  const held = await Promise.all(parts.map(async p =>
    await analyserAudio.isSynced(p.id) || await loadSessionAudio(p.id).then(b => !!b, () => true)));
  return held.filter(Boolean).length;
}

/** The recording of one: the one here, or the one on Drive, brought down for
 *  this and not kept (as bulkReanalyze.tsx does). */
async function recordingOf(a: Analysis, run: Run, onProgress: (ratio: number) => void): Promise<Recording> {
  const refuse = (key: string) => new Refused(`${a.name} — ${t(key)}`);
  const gone = () => new NoRecording(`${a.name} — ${t('sessions.bulkReanalyze.noAudio')}`);
  let blob = await loadLatestSessionAudio(a.id) ?? null;
  if (!blob) {
    const probe = await probeSyncedAudio(a.id);
    if (probe?.status === 'needsAuth') throw refuse('sessions.bulkReanalyze.needsAuth');
    if (probe?.status === 'offline') throw refuse('sessions.bulkReanalyze.offline');
    if (probe?.status !== 'ok') throw gone();
    run.download = new AbortController();
    try { blob = await downloadSyncedAudioOnce(a.id, onProgress, run.download.signal); } finally { run.download = null; }
    if (!blob) throw gone();
  }
  return { blob, durationS: a.duration, covers: s => !goesPast(a, s) };
}

function refusalText(r: MergeRefusal): string {
  return r.why === 'undated' ? t('sessions.mergeAnalyses.undated', { name: r.name })
    : t('sessions.mergeAnalyses.overlap', { name: r.name, d: fmtLongTime(Math.max(1, Math.ceil(r.byS))) });
}

function failure(e: unknown, analyses: readonly Analysis[]): string {
  if (e instanceof Refused) return e.message;
  if (e instanceof MergePartGone) return t('sessions.mergeAnalyses.gone');
  if (e instanceof JoinError && e.why === 'short') return t('sessions.mergeAnalyses.short', { name: analyses[e.index]?.name ?? '' });
  if (e instanceof JoinError) return t(e.why === 'format' ? 'sessions.mergeAnalyses.format' : 'sessions.mergeAnalyses.failed');
  return describeFailure(e, words => `${t('sessions.mergeAnalyses.failed')} (${words})`);
}

function MergeAnalysesBody({ ctx, analyses, run, onClose, onChanged }: {
  ctx: AppContext;
  analyses: Analysis[];
  run: Run;
  onClose: () => void;
  /** Merged: the library re-reads its list. */
  onChanged: () => void;
}) {
  const plan = useMemo(() => planMerge(analyses), [analyses]);
  const [step, setStep] = useState<{ label: string; ratio: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** How many have a recording; null until known. */
  const [held, setHeld] = useState<number | null>(null);
  /** Theirs could not be joined: going without is offered. */
  const [unjoined, setUnjoined] = useState(false);
  const [drop, setDrop] = useState(false);
  const partial = held !== null && held > 0 && held < plan.parts.length;
  const asks = partial || (unjoined && held !== 0);
  const soundless = held === 0 || (asks && drop);

  useEffect(() => { void countHeld(plan.parts).then(setHeld); }, [plan]);

  // The window closed: nothing more is done.
  useEffect(() => () => { run.stopped = true; run.download?.abort(); }, []);

  const start = async () => {
    if (recognitionRunning()) { setError(t('sessions.alreadyRunning')); return; }
    setError(null);
    const holdPage = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', holdPage);
    const releaseUpdate = holdUpdate();
    const at = (label: string, ratio: number) => {
      if (run.stopped) throw new Refused();
      setStep({ label, ratio });
    };
    try {
      // As they stand now, not as they stood when the window opened.
      const metas = await Promise.all(plan.parts.map(p => loadSessionMeta(p.id)));
      if (metas.some(m => !m)) throw new MergePartGone();
      const { parts, refusal } = planMerge(metas as Analysis[]);
      if (refusal) throw new Refused(refusalText(refusal));
      // One came or went meanwhile: what was agreed to no longer holds.
      const now = await countHeld(parts);
      if (now !== held) { setHeld(now); setDrop(false); setStep(null); return; }
      let blob: Blob | null = null;
      let sound = soundlessMerge(parts);
      if (!soundless) {
        const recordings: Recording[] = [];
        for (const [i, part] of parts.entries()) {
          const fetching = t('sessions.mergeAnalyses.fetching');
          recordings.push(await recordingOf(part, run, r => at(fetching, (i + r) / parts.length)));
        }
        const joined = await joinRecordings(recordings, r => at(t('sessions.mergeAnalyses.joining'), r));
        blob = joined.blob;
        sound = { starts: joined.starts, durationS: joined.durationS, mimeType: blob.type };
      }
      if (recognitionRunning()) throw new Refused(t('sessions.alreadyRunning'));
      at(t('sessions.mergeAnalyses.saving'), 1);
      run.writing = true;
      const id = generateId();
      const { merged, leftovers } = await saveMergedAnalysis(parts.map(p => p.id), id, blob, sound);
      // Best effort from here: the merge is made. What cannot be cleared is
      // found again by the orphans' sweeps, here and on Drive.
      for (const { ann, previous } of blob ? merged.joined : []) {
        await recutAttachedClip(ctx, merged.analysis, ann, previous, blob!).catch(() => false);
      }
      for (const l of leftovers) await l.clear().catch(e => console.warn(`[sessions] could not clear ${l.sessionId}`, e));
      onClose();
      onChanged();
      ctx.navigate({ view: 'sessions', sessionId: id });
    } catch (e) {
      if (!run.stopped) {
        setStep(null);
        setError(failure(e, plan.parts));
        if (e instanceof NoRecording || (e instanceof JoinError && e.why === 'format')) setUnjoined(true);
      }
    } finally {
      run.writing = false;
      window.removeEventListener('beforeunload', holdPage);
      releaseUpdate();
    }
  };

  const shown = error ?? (plan.refusal && refusalText(plan.refusal));
  return (
    <div class="space-y-3">
      {!plan.refusal && held !== null && (
        <p class="text-sm text-muted leading-relaxed">
          {t('sessions.mergeAnalyses.message')}{' '}
          {t(held === 0 ? 'sessions.mergeAnalyses.soundless' : partial ? 'sessions.mergeAnalyses.partial' : 'sessions.mergeAnalyses.sound')}
        </p>
      )}
      <ul class="space-y-1 max-h-64 overflow-y-auto text-xs">
        {plan.parts.map((a, i) => (
          <li key={a.id}>
            {/* What passed since the one before, as the merged analysis will
                show it (gapText). */}
            {i > 0 && (plan.pausesS[i - 1] ?? 0) >= 1 && (
              <p class="text-dim py-0.5 text-center">{t('sessions.gapPaused', { d: fmtLongTime(plan.pausesS[i - 1]!) })}</p>
            )}
            <div class="flex items-baseline justify-between gap-3">
              <span class="name-wrap text-muted min-w-0">{a.name}</span>
              <span class="shrink-0 tabular-nums text-dim">{a.date ? `${fmtSessionDateTime(a.date)} · ` : ''}{fmtLongTime(a.duration)}</span>
            </div>
          </li>
        ))}
      </ul>
      {step && (
        <>
          <div class="knowledge-bar"><div class="knowledge-fill bg-accent transition-all" style={{ width: `${Math.round(step.ratio * 100)}%` }} /></div>
          <p class="text-xs text-dim">{step.label}</p>
        </>
      )}
      {shown && <p class="text-xs text-warn" role="alert">{shown}</p>}
      {!plan.refusal && asks && (
        <label class="flex items-center gap-2 cursor-pointer select-none text-sm text-primary">
          <input type="checkbox" class="card-checkbox" checked={drop} disabled={!!step} onChange={e => setDrop(e.currentTarget.checked)} />
          <span>{t(held === 1 ? 'sessions.mergeAnalyses.drop' : 'sessions.mergeAnalyses.dropPlural', { n: held! })}</span>
        </label>
      )}
      <div class="flex justify-end gap-2 pt-1">
        <button type="button" class="btn-ghost text-sm" disabled={run.writing} onClick={onClose}>{t(plan.refusal ? 'common.close' : 'common.cancel')}</button>
        {!plan.refusal && (
          <button type="button" class="btn-primary text-sm" disabled={!!step || held === null || (asks && !drop)} onClick={() => { void start(); }}>{t('sessions.mergeAnalyses.confirm')}</button>
        )}
      </div>
    </div>
  );
}

export function showMergeAnalyses(ctx: AppContext, analyses: Analysis[], onChanged: () => void): void {
  const run: Run = { stopped: false, writing: false, download: null };
  let el: HTMLElement | null = null;
  const close = () => { if (el) closeModalOf(el); cleanup(); };
  const rendered = renderModalBody(<MergeAnalysesBody ctx={ctx} analyses={analyses} run={run} onClose={() => close()} onChanged={onChanged} />);
  el = rendered.el;
  const cleanup = rendered.cleanup;
  showModal(t('sessions.mergeAnalyses.title'), el, [], { maxWidth: MODAL_W.m, onDismiss: cleanup, guardDismiss: () => run.writing });
}
