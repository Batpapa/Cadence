import { renameCardIdsInModule } from '../session/analysisIds';
import { TUNE_ANALYSER_MODULE_KEY } from '../session/model';

// ── The guid gives way to the id (2026-12-08) ────────────────────────────────
// A card carried two UUIDs, `id` and `guid`, born together and never apart:
// no path ever gave one a new value without the other (checked 2026-12-08). The
// guid came on 2026-06-12 "for cross-device references" — but the id already
// was the same on every device, the state travelling whole through Drive and an
// import keeping the sender's ids. So the id alone names a card since (the
// user's call): in references (resolveCardRef: id, then externalId) and in
// recognition ("card:<id>", recognition/cardIndex.ts).
//
// What a stored state needs, done once by the V11 → V12 step (migration.ts):
//   - realignCardGuids: the analyses' card ids, "card:<guid>…", renamed by the
//     id; a reference whose id finds no card but whose guid does, pointed back
//     at it by id — the one case where the two keys could ever answer apart;
//   - mirrorCardGuids: `guid := id` on every card and reference. A bundle from
//     before still reads the guid — to resolve a dangling reference, to name a
//     card's tune — and without one would write "card:undefined" into
//     analyses, and match `undefined === undefined` to the first card in sight:
//     silent, and synced. With the copy, it computes exactly what this build
//     does.
// stateNormalise runs both on every commit, for a card such a bundle creates
// after the step (a guid of its own), arriving by Drive into a state already
// labelled v12. Whatever a recording in progress kept on its device from
// before (session/db.ts's drafts) keeps its old ids: the guids are gone by the
// time it is read, and the detection then names its tune by its title — the
// user's call, a recording in progress across the update being that rare.
// Raw shapes: what is read may be anything an older version wrote.

type Raw = Record<string, unknown>;

const isRaw = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);

function cardsOf(state: Raw): Raw[] {
  const cards = state['cards'];
  return isRaw(cards) ? Object.values(cards).filter(isRaw) : [];
}

/** Every card reference a card stores: its mentions among its attachments, and
 *  a set's tunes (walked on any card, as stateNormalise's cardRefsOf does). */
function refsOf(card: Raw): Raw[] {
  const content = card['content'];
  const attachments = isRaw(content) && Array.isArray(content['attachments']) ? content['attachments'] : [];
  const tunes = Array.isArray(card['tunes']) ? card['tunes'] : [];
  return [...attachments.filter(a => isRaw(a) && a['type'] === 'card'), ...tunes].filter(isRaw);
}

/** Names by their id what a state still names by a guid: its analyses' card
 *  ids, and a reference whose id finds no card but whose guid does. Changes
 *  nothing once every guid is its id. In place. */
export function realignCardGuids(state: Raw): void {
  const cards = cardsOf(state);
  const byId = isRaw(state['cards']) ? state['cards'] : {};
  const idOfGuid = new Map<string, string>();
  let apart = false;
  for (const card of cards) {
    const { id, guid } = card;
    if (typeof id !== 'string' || typeof guid !== 'string' || !guid) continue;
    if (!idOfGuid.has(guid)) idOfGuid.set(guid, id);
    if (guid !== id) apart = true;
  }
  // A reference to a card since deleted keeps the pair it was given: its
  // card's detections are renamed by that id too, so that a card put back by
  // the repair (attachmentList.tsx's createMissingCard, which reuses the
  // reference's id) finds them again — as it found them by the guid before.
  const ofGone = new Map<string, string>();
  for (const card of cards) {
    for (const ref of refsOf(card)) {
      if (typeof ref['id'] === 'string' && Object.hasOwn(byId, ref['id'])) continue;
      const guid = ref['guid'];
      if (typeof guid !== 'string' || !guid) continue;
      const id = idOfGuid.get(guid);
      if (id !== undefined) ref['id'] = id;
      // No id at all (a package written by hand): the guid becomes it, which
      // the card's detections already name.
      else if (typeof ref['id'] !== 'string' || !ref['id']) ref['id'] = guid;
      else if (guid !== ref['id'] && !ofGone.has(guid)) ofGone.set(guid, ref['id']);
    }
  }
  for (const [guid, id] of ofGone) if (!idOfGuid.has(guid)) { idOfGuid.set(guid, id); apart = true; }
  if (idOfGuid.size === 0) return;
  // Every analysis walked only when a guid really differs: on every commit,
  // that is never.
  if (!apart) return;
  const modules = state['modules'];
  renameCardIdsInModule(isRaw(modules) ? modules[TUNE_ANALYSER_MODULE_KEY] : undefined, idOfGuid);
}

/** `guid := id` on every card and every card reference — for the bundles that
 *  still read it (see the top of this file). In place. */
export function mirrorCardGuids(state: Raw): void {
  for (const card of cardsOf(state)) {
    if (typeof card['id'] === 'string' && card['guid'] !== card['id']) card['guid'] = card['id'];
    for (const ref of refsOf(card)) {
      if (typeof ref['id'] === 'string' && ref['guid'] !== ref['id']) ref['guid'] = ref['id'];
    }
  }
}
