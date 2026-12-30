import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { showModal, renderModalBody, closeModal, closeModalOf, alertModal } from '../../components/modal';
import { describeFailure } from '../../services/networkRequest';
import { holdUpdate } from '../../services/updateRequired';
import { loadSessionMeta, loadLatestSessionAudio, probeSyncedAudio, downloadSyncedAudioOnce } from '../db';
import { IMPORT_MIN_S } from '../sessionConfig';
import type { ImportSession } from '../importSession';
import { reanalysisOf, recognitionRunning } from './sessionModule';
import { setBulkReanalysisRunning } from '../sessionStore';

// ── Re-analysing a selection (2026-12-17) ────────────────────────────────────
// What the explorer's selection bar opens (AnalysisBrowser): the analyses
// picked, folders with everything under them, re-analysed one after the other
// in this window — each exactly as one is from its own page (reanalysisOf: the
// same run, what the user put on it carried over), without the import screen.
//
// One at a time, like every recognition (recognitionRunning; and nothing else
// may start meanwhile — bulkReanalysisRunning). Each one is saved as soon as
// it is done: Stop keeps those, and drops only the one under way (the user,
// 2026-12-16 — the exception to "a bulk operation cancelled writes nothing",
// as stopping an analysis already was). Closing the window stops it too, once
// the question is answered: a tap beside it ended an hour's work unasked.
//
// The recording: the one here, or the one on Drive brought down for this run
// and not kept (as from the analysis's page). One to be had from neither is
// passed over, with the reason, and the next one goes on.

type Row =
  | { state: 'waiting' }
  | { state: 'fetching'; ratio: number }
  | { state: 'analyzing'; ratio: number }
  | { state: 'done' }
  | { state: 'passed'; reason: string }
  | { state: 'failed'; reason: string }
  | { state: 'stopped' };

/** The run's own handle on what it does now, for Stop — and for the window's
 *  own closing: whether it is under way, and the question put about it. */
interface Run { stopped: boolean; current: ImportSession | null; download: AbortController | null; running: boolean; question: HTMLElement | null }

/** Asked before the window closes on a run under way. True when it was. */
function askStop(run: Run, dismiss: () => void): boolean {
  if (!run.running || run.stopped) return false;
  const body = document.createElement('p');
  body.className = 'text-sm text-muted leading-relaxed';
  body.textContent = t('sessions.bulkReanalyze.stopHint');
  run.question = body;
  showModal(t('sessions.bulkReanalyze.stopTitle'), body, [
    { label: t('sessions.bulkReanalyze.goOn'), onClick: closeModal },
    { label: t('sessions.bulkReanalyze.stop'), danger: true, onClick: () => { closeModal(); dismiss(); } },
  ]);
  return true;
}

function failure(err: unknown): string {
  const msg = String(err);
  if (msg.includes('too-short')) return t('sessions.tooShort', { n: IMPORT_MIN_S });
  if (msg.includes('decod') || msg.includes('Decod') || msg.includes('EncodingError')) return t('sessions.cantDecode');
  return describeFailure(err, words => words);
}

function BulkReanalyzeBody({ analyses, run, onClose, onChanged }: {
  analyses: Array<{ id: string; name: string }>;
  run: Run;
  onClose: () => void;
  /** Some were re-analysed: the library re-reads its list. */
  onChanged: () => void;
}) {
  const [phase, setPhase] = useState<'confirm' | 'running' | 'finished'>('confirm');
  const [rows, setRows] = useState<Row[]>(() => analyses.map(() => ({ state: 'waiting' })));
  const rowsRef = useRef(rows);
  const setRow = (i: number, row: Row) => {
    const next = [...rowsRef.current];
    next[i] = row;
    rowsRef.current = next;
    setRows(next);
  };

  const start = async () => {
    if (recognitionRunning()) { alertModal(t('sessions.import'), t('sessions.alreadyRunning')); return; }
    setPhase('running');
    setBulkReanalysisRunning(true);
    // Not to be lost by leaving the page, nor by a required update's reload
    // (updateRequired.ts), as the blocking dialog does (batchRunner.tsx).
    const holdPage = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', holdPage);
    const releaseUpdate = holdUpdate();
    let changed = false;
    run.running = true;
    const one = async (i: number, a: { id: string }): Promise<void> => {
      if (run.stopped) { setRow(i, { state: 'stopped' }); return; }
      // As it stands now, not as it stood when the window opened.
      const session = await loadSessionMeta(a.id);
      if (!session) { setRow(i, { state: 'passed', reason: t('sessions.bulkReanalyze.gone') }); return; }
      let blob = await loadLatestSessionAudio(a.id) ?? null;
      const fromDrive = !blob;
      if (!blob) {
        const probe = await probeSyncedAudio(a.id);
        if (probe?.status !== 'ok') {
          const reason = probe?.status === 'needsAuth' ? 'sessions.bulkReanalyze.needsAuth'
            : probe?.status === 'offline' ? 'sessions.bulkReanalyze.offline' : 'sessions.bulkReanalyze.noAudio';
          setRow(i, { state: 'passed', reason: t(reason) });
          return;
        }
        setRow(i, { state: 'fetching', ratio: 0 });
        const download = run.download = new AbortController();
        try {
          blob = await downloadSyncedAudioOnce(a.id, f => setRow(i, { state: 'fetching', ratio: f }), download.signal);
        } catch (e) {
          if (run.stopped) { setRow(i, { state: 'stopped' }); return; }
          setRow(i, { state: 'failed', reason: describeFailure(e, words => words) });
          return;
        } finally {
          run.download = null;
        }
        if (!blob) { setRow(i, { state: 'passed', reason: t('sessions.bulkReanalyze.noAudio') }); return; }
      }
      if (run.stopped) { setRow(i, { state: 'stopped' }); return; }
      const imp = await reanalysisOf(session, blob, fromDrive);
      imp.setCallbacks({ onProgress: p => setRow(i, { state: 'analyzing', ratio: p.totalS > 0 ? p.analyzedS / p.totalS : 0 }) });
      run.current = imp;
      setRow(i, { state: 'analyzing', ratio: 0 });
      try {
        const saved = await imp.start();
        if (saved) { changed = true; setRow(i, { state: 'done' }); }
        else if (imp.gone) setRow(i, { state: 'passed', reason: t('sessions.bulkReanalyze.gone') });
        else setRow(i, { state: 'stopped' });
      } catch (e) {
        setRow(i, { state: 'failed', reason: failure(e) });
      } finally {
        run.current = null;
      }
    };
    try {
      for (const [i, a] of analyses.entries()) {
        // Whatever else fails (the recording not read here, the run not set
        // up) is this analysis's: the next ones go on.
        try { await one(i, a); } catch (e) { setRow(i, { state: 'failed', reason: failure(e) }); }
      }
    } finally {
      run.running = false;
      // Done while the question was up: nothing left to ask about.
      if (run.question) closeModalOf(run.question);
      window.removeEventListener('beforeunload', holdPage);
      releaseUpdate();
      setBulkReanalysisRunning(false);
      setPhase('finished');
      if (changed) onChanged();
    }
  };

  const stop = () => {
    run.stopped = true;
    run.download?.abort();
    // A run the user stops is not kept, not even in part: only finished ones
    // are (see the top of this file).
    run.current?.cancel({ discard: true });
  };

  // The window closed: the run stops with it.
  useEffect(() => () => { if (!run.stopped) stop(); }, []);

  const done = rows.filter(r => r.state === 'done').length;
  const within = rows.reduce((sum, r) => sum + (r.state === 'analyzing' ? r.ratio : 0), 0);
  const pct = Math.min(100, Math.round(((rows.filter(r => r.state !== 'waiting' && r.state !== 'fetching' && r.state !== 'analyzing').length + within) / Math.max(1, rows.length)) * 100));

  const label = (r: Row): string => {
    switch (r.state) {
      case 'waiting': return t('sessions.bulkReanalyze.waiting');
      case 'fetching': return t('sessions.bulkReanalyze.fetching', { pct: Math.round(r.ratio * 100) });
      case 'analyzing': return t('sessions.bulkReanalyze.analyzing', { pct: Math.round(r.ratio * 100) });
      case 'done': return t('sessions.bulkReanalyze.done');
      case 'stopped': return t('sessions.bulkReanalyze.stopped');
      default: return r.reason;
    }
  };
  const tone = (r: Row): string =>
    r.state === 'done' ? 'text-success' : r.state === 'failed' ? 'text-danger' : r.state === 'passed' ? 'text-warn' : 'text-dim';

  return (
    <div class="space-y-3">
      {phase === 'confirm' && <p class="text-sm text-muted leading-relaxed">{t('sessions.bulkReanalyze.message')}</p>}
      {phase !== 'confirm' && (
        <div class="knowledge-bar"><div class="knowledge-fill bg-accent transition-all" style={{ width: `${pct}%` }} /></div>
      )}
      <ul class="space-y-1 max-h-64 overflow-y-auto text-xs">
        {analyses.map((a, i) => (
          <li key={a.id} class="flex items-baseline justify-between gap-3">
            <span class="name-wrap text-muted min-w-0">{a.name}</span>
            {phase !== 'confirm' && <span class={`shrink-0 tabular-nums ${tone(rows[i]!)}`}>{label(rows[i]!)}</span>}
          </li>
        ))}
      </ul>
      {phase === 'running' && <p class="text-xs text-dim">{t('sessions.bulkReanalyze.stopHint')}</p>}
      {phase === 'finished' && (
        <p class="text-xs text-muted">{t(done === 0 ? 'sessions.bulkReanalyze.tallyNone' : done === 1 ? 'sessions.bulkReanalyze.tally' : 'sessions.bulkReanalyze.tallyPlural', { n: done })}</p>
      )}
      <div class="flex justify-end gap-2 pt-1">
        {phase === 'confirm' && (
          <>
            <button type="button" class="btn-ghost text-sm" onClick={onClose}>{t('common.cancel')}</button>
            <button type="button" class="btn-primary text-sm" onClick={() => { void start(); }}>{t('sessions.reanalyze.confirm')}</button>
          </>
        )}
        {phase === 'running' && (
          <button type="button" class="btn-ghost text-sm" disabled={run.stopped} onClick={stop}>{t('sessions.bulkReanalyze.stop')}</button>
        )}
        {phase === 'finished' && <button type="button" class="btn-primary text-sm" onClick={onClose}>{t('common.close')}</button>}
      </div>
    </div>
  );
}

/** `onChanged`: some were re-analysed — the library re-reads its list. */
export function showBulkReanalyze(analyses: Array<{ id: string; name: string }>, onChanged: () => void): void {
  const run: Run = { stopped: false, current: null, download: null, running: false, question: null };
  let el: HTMLElement | null = null;
  const close = () => { if (el) closeModalOf(el); cleanup(); };
  const rendered = renderModalBody(<BulkReanalyzeBody analyses={analyses} run={run} onClose={() => close()} onChanged={onChanged} />);
  el = rendered.el;
  const cleanup = rendered.cleanup;
  // Titled as one analysis's re-analysis is, as its menu entry is (the user).
  showModal(t('sessions.reanalyze.title'), el, [], { onDismiss: cleanup, guardDismiss: dismiss => askStop(run, dismiss) });
}
