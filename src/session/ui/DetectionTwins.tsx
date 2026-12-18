import { useEffect, useState } from 'preact/hooks';
import { t } from '../../services/i18nService';
import { PlusIcon } from '../../components/icons';
import { IconButton } from '../../components/ui';
import { AbcPreview, TuneFacts } from './abcPreview';
import { tuneName } from './tuneNames';
import { lineSource } from './indexSource';
import { twinsOf } from '../twinsClient';
import type { Twin } from '../recognition/twins';
import type { DetectionAlternate } from '../model';

// ── "Same tune as …" in the detection confirmation modal (twins.ts) ──────────
// Under the variants: the tunes the indexes switched on hold for the same tune
// as the version the detection names — the one the modal shows: another id,
// another name, maybe another index. Worked out when the modal opens, and
// again for another version picked (twinsClient.ts), shown when they come:
// nothing at all until then, and nothing when there are none.
//
// Each line as a variant's: its score button, on the twin's version that
// matches the detection's best, its name as every line names a tune
// (tuneName: a card's, else the index's put in natural order), and under it
// its type, meter and key, and its index when more than one is searched, as
// every line of the modal (indexSource.ts). No number: how alike two
// tunes are is not the certainty the variants show beside them. One act, the
// one the modal has for a tune it did not propose: "Add", as "Another tune…"
// adds — the tune joins the variants and is ticked from there. A twin already
// among them has nothing to add.

/** The twins of the version `settingId` of `tuneId`, none until they come. */
function useTwins(tuneId: string, settingId: string): Twin[] {
  const [found, setFound] = useState<{ settingId: string; twins: Twin[] } | null>(null);
  useEffect(() => {
    const asking = new AbortController();
    void twinsOf(tuneId, settingId, asking.signal).then(
      twins => { if (!asking.signal.aborted) setFound({ settingId, twins }); },
      () => { /* none shown */ },
    );
    return () => asking.abort();
  }, [tuneId, settingId]);
  return found?.settingId === settingId ? found.twins : [];
}

/** A twin as a tune named by hand (ManualTunePick): never scored by the
 *  recognition, so no score of its own. */
const asAlternate = (tw: Twin): DetectionAlternate => ({
  tuneId: tw.tuneId, settingId: tw.settingId, ...(tw.title ? { title: tw.title } : {}),
  dance: tw.dance, meter: tw.meter, meanScore: 0,
});

export function DetectionTwins({ tuneId, settingId, name, listed, onAdd }: {
  /** The tune the detection names now. */
  tuneId: string;
  /** Its version the detection names now: what the twins are found from. */
  settingId: string;
  /** Its name as the modal shows it. */
  name: string;
  /** The tunes already among the variants. */
  listed: readonly string[];
  /** Absent where the modal cannot add a variant. */
  onAdd?: (tune: DetectionAlternate) => void;
}) {
  const twins = useTwins(tuneId, settingId);
  if (twins.length === 0) return null;
  return (
    <div class="border-t border-border/50 pb-1">
      <p class="text-xs text-dim px-5 pt-2.5 pb-1 name-wrap">{t('sessions.twins.title', { name })}</p>
      {twins.map(tw => {
        const shown = tuneName(tw).text;
        return (
          <div key={tw.tuneId} class="w-full flex items-center gap-3 px-5 py-2">
            <span class="w-4 shrink-0" />
            <AbcPreview settingId={tw.settingId} name={shown} />
            <div class="flex-1 min-w-0">
              <div class="text-sm text-primary name-wrap">{shown}</div>
              <div class="text-xs text-dim truncate">
                <TuneFacts dance={tw.dance} meter={tw.meter} settingId={tw.settingId} />{lineSource(tw.tuneId, tw.settingId)}
              </div>
            </div>
            {onAdd && !listed.includes(tw.tuneId) && (
              <IconButton label={t('sessions.twins.add')} onClick={() => onAdd(asAlternate(tw))}>
                <PlusIcon size={12} />
              </IconButton>
            )}
          </div>
        );
      })}
    </div>
  );
}
