import { describe, it, expect } from 'vitest';
import { migrateState, applyExternalData, stampTuneType, SCHEMA_VERSION, OLDEST_SCHEMA, MIGRATION_STEPS } from './migration';
import { parseCardPackageFromText } from './importExport';
import { typeTag, keyTag } from './tagGroups';
import { NewerVersionError } from './updateRequired';
import type { AppState } from '../types';

function card(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'c1', guid: 'g1', name: 'Cooley\'s', defaultImportance: 1, tags: [], content: { notes: '', attachments: [] }, ...over };
}
function stateWith(...cards: Array<Record<string, unknown>>): AppState {
  const byId: Record<string, unknown> = {};
  cards.forEach((c, i) => { byId[String(c['id'] ?? `c${i}`)] = c; });
  return { schemaVersion: 6, cards: byId } as unknown as AppState;
}

// ── What a backup edited by hand may lack (2026-12-29) ──
describe('applyExternalData', () => {
  it('gives back empty the lists every page reads, rather than crash at every launch', () => {
    const raw = {
      schemaVersion: SCHEMA_VERSION, profiles: { p: { id: 'p', name: 'P' } }, profileIds: ['p'], currentProfileId: 'p',
      cards: { c: { id: 'c', name: 'C', defaultImportance: 1 } }, decks: { d: { id: 'd', name: 'D' } },
      folders: { f: { id: 'f', name: 'F', deckIds: ['d'] } }, cardWorks: { w: { profileId: 'p', cardId: 'c' } },
      modules: { 'tune-analyser': {}, 'transcription': {} },
    };
    const s = applyExternalData(raw as never, 'me');
    expect(s.folders['f']).toMatchObject({ folderIds: [], deckIds: ['d'] });
    expect(s.decks['d']!.entries).toEqual([]);
    expect(s.cardWorks['w']!.history).toEqual([]);
    expect(s.cards['c']).toMatchObject({ tags: [], content: { attachments: [] } });
    expect(s.modules).toEqual({ 'tune-analyser': { sessions: {} }, 'transcription': { transcriptions: {} } });
  });
});

// ── The floor ───────────────────────────────────────────────────────────────
// Steps are removed six months after their format stopped being written; what
// is older than the oldest step left is refused, never half-migrated.
describe('the oldest version still read', () => {
  it('has a step from every version between the floor and the current one', () => {
    const expected = Array.from({ length: SCHEMA_VERSION - OLDEST_SCHEMA }, (_, i) => OLDEST_SCHEMA + i);
    expect([...MIGRATION_STEPS].sort((a, b) => a - b)).toEqual(expected);
  });

  it('refuses a state below it, and touches nothing', () => {
    const s = { schemaVersion: OLDEST_SCHEMA - 1, cards: { a: card({ id: 'a' }) } } as unknown as AppState;
    const before = JSON.stringify(s);
    expect(() => migrateState(s)).toThrow();
    expect(JSON.stringify(s)).toBe(before);
  });

  it('refuses the multi-user AppState of before 2026-06-01 by its version (it stopped at v4), rather than read it as one user', () => {
    const raw = { schemaVersion: 4, users: { u1: { language: 'fr' } }, currentUserId: 'u1', profiles: {}, cards: {} };
    const before = JSON.stringify(raw);
    expect(() => applyExternalData(raw, 'me')).toThrow();
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('reads a state with no version as v0 — refused', () => {
    const s = { cards: { a: card({ id: 'a', content: { notes: '', files: [] } }) } } as unknown as AppState;
    expect(() => migrateState(s)).toThrow();
    expect(s.schemaVersion).toBeUndefined();
  });
});

describe('stampTuneType', () => {
  it('types a TheSession card as a tune', () => {
    const c = card({ externalId: 'thesession:1197' });
    stampTuneType(c);
    expect(c['type']).toBe('tune');
  });

  it('types an IrishTuneInfo card as a tune', () => {
    const c = card({ externalId: 'irishtuneinfo:42' });
    stampTuneType(c);
    expect(c['type']).toBe('tune');
  });

  it('leaves a card with no external id untyped — a hand-made tune is unprovable', () => {
    const c = card();
    stampTuneType(c);
    expect('type' in c).toBe(false);
  });

  it('leaves an unknown source untyped', () => {
    const c = card({ externalId: 'spotify:xyz' });
    stampTuneType(c);
    expect('type' in c).toBe(false);
  });

  it('NEVER overwrites a type the user already chose', () => {
    const c = card({ externalId: 'thesession:1197', type: 'tuneset' });
    stampTuneType(c);
    expect(c['type']).toBe('tuneset');
  });

  it('is idempotent', () => {
    const c = card({ externalId: 'thesession:1197' });
    stampTuneType(c); stampTuneType(c);
    expect(c['type']).toBe('tune');
  });

  it('tolerates a non-string external id without throwing', () => {
    const c = card({ externalId: 1197 });
    expect(() => stampTuneType(c)).not.toThrow();
    expect('type' in c).toBe(false);
  });
});

describe('migrateState V6 → V7', () => {
  it('stamps the library and bumps the version', () => {
    const s = stateWith(
      card({ id: 'a', externalId: 'thesession:1' }),
      card({ id: 'b' }),
    );
    migrateState(s);
    expect(s.cards['a']!.type).toBe('tune');
    expect(s.cards['b']!.type).toBeUndefined();
    expect(s.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('touches nothing else on the card', () => {
    // A tag of the user's own: an import's "reel" would be grouped by V9 → V10.
    const s = stateWith(card({ id: 'a', externalId: 'thesession:1', tags: ['session favourite'] }));
    migrateState(s);
    const c = s.cards['a']!;
    expect(c.name).toBe('Cooley\'s');
    expect(c.tags).toEqual(['session favourite']);
    expect(c.defaultImportance).toBe(1);
    expect(c.content).toEqual({ notes: '', attachments: [] });
  });

  it('runs from the oldest version still read', () => {
    const s = { schemaVersion: OLDEST_SCHEMA, cards: { a: card({ id: 'a', externalId: 'thesession:1' }) } } as unknown as AppState;
    migrateState(s);
    expect(s.cards['a']!.type).toBe('tune');
  });

  it('survives a state with no cards at all', () => {
    const s = { schemaVersion: 6 } as unknown as AppState;
    expect(() => migrateState(s)).not.toThrow();
    expect(s.schemaVersion).toBe(SCHEMA_VERSION);
  });
});

describe('migrateState V7 → V8', () => {
  it('moves clip tags out of attachment names', () => {
    const s = stateWith(card({
      id: 'a',
      content: { notes: '', attachments: [{ type: 'file', name: 'Reel — S (0m00–1m00) [abcd1234·12].mp3', mimeType: 'audio/mpeg', data: '' }] },
    }));
    s.schemaVersion = 7;
    migrateState(s);
    expect(s.cards['a']!.content.attachments[0]).toMatchObject({ name: 'Reel — S (0m00–1m00).mp3', clipOf: 'abcd1234·12' });
    expect(s.schemaVersion).toBe(SCHEMA_VERSION);
  });
});

describe('migrateState V10 → V11', () => {
  // session/analysisIds.ts has the details; this is the step running it.
  it("gives the analyses' ids their index and their names as titles, and renames the cards' index", () => {
    const s = stateWith();
    s.schemaVersion = 10;
    s.modules = { 'tune-analyser': {
      sessions: { a: { id: 'a', annotations: [{ id: 'd', tuneId: '55', settingId: '9', displayName: 'kesh, the' }] } },
      recognitionIndexes: [{ id: 'cards', on: true }, { id: 'thesession', on: true }],
    } };
    migrateState(s);
    const mod = s.modules['tune-analyser'] as { sessions: Record<string, { annotations: unknown[] }>; recognitionIndexes: unknown[] };
    expect(mod.sessions['a']!.annotations[0]).toEqual({ id: 'd', tuneId: 'thesession:55', settingId: 'thesession:9', title: 'kesh, the' });
    expect(mod.recognitionIndexes).toEqual([{ id: 'card', on: true }, { id: 'thesession', on: true }]);
    expect(s.schemaVersion).toBe(SCHEMA_VERSION);
  });
});

describe('migrateState V11 → V12', () => {
  // services/cardGuid.ts has the details; this is the step running it.
  it("names cards by their id: the analyses' card ids, a reference found by its guid, and the guid itself", () => {
    const s = stateWith(
      card({ id: 'c1', guid: 'g1' }),
      card({ id: 's', guid: 'gs', type: 'tuneset', tunes: [{ id: 'stale', guid: 'g1', title: 'Cooley\'s' }] }),
    );
    s.schemaVersion = 11;
    s.modules = { 'tune-analyser': {
      sessions: { a: { id: 'a', annotations: [{ id: 'd', tuneId: 'card:g1', settingId: 'card:g1:h1' }], cardVersions: { 'card:g1:h1': 'X:1' } } },
    } };
    migrateState(s);
    const a = (s.modules['tune-analyser'] as { sessions: Record<string, { annotations: unknown[]; cardVersions: unknown }> }).sessions['a']!;
    expect(a.annotations[0]).toEqual({ id: 'd', tuneId: 'card:c1', settingId: 'card:c1:h1' });
    expect(a.cardVersions).toEqual({ 'card:c1:h1': 'X:1' });
    expect(s.cards['s']!.tunes![0]).toEqual({ id: 'c1', guid: 'c1', title: 'Cooley\'s' });
    expect(Object.values(s.cards).map(c => c.guid === c.id)).toEqual([true, true]);
    expect(s.schemaVersion).toBe(SCHEMA_VERSION);
  });
});

describe('migrateState V9 → V10', () => {
  it('drops the source tag and groups type and key on a card from a tune source', () => {
    const s = stateWith(card({ id: 'a', externalId: 'thesession:1', tags: ['TheSession', 'reel', 'Aminor', 'mine'] }));
    s.schemaVersion = 9;
    migrateState(s);
    expect(s.cards['a']!.tags).toEqual([typeTag('reel'), keyTag('Aminor'), 'mine']);
    expect(s.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('leaves a hand-made card\'s tags alone — its "reel" is the user\'s word', () => {
    const s = stateWith(card({ id: 'a', tags: ['TheSession', 'reel', 'Aminor'] }));
    s.schemaVersion = 9;
    migrateState(s);
    expect(s.cards['a']!.tags).toEqual(['TheSession', 'reel', 'Aminor']);
  });

  it('settles a package exported before it, like the state path', () => {
    const text = JSON.stringify({
      schemaVersion: 9,
      cards: [card({ id: 'a', externalId: 'irishtuneinfo:7', tags: ['IrishTuneInfo', 'jig', 'Dmajor'] })],
    });
    const cards = parseCardPackageFromText(text);
    expect(cards[0]!.tags).toEqual([typeTag('jig'), keyTag('Dmajor')]);
  });
});

describe('migrateState V8 → V9', () => {
  // A minimal audio-only WebM head — the shape of what audioSniff.ts reads is
  // covered by its own suite; this only checks the migration reaches it.
  const AUDIO_WEBM = btoa(String.fromCharCode(
    0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
    0x18, 0x53, 0x80, 0x67, 0xff,
    0x16, 0x54, 0xae, 0x6b, 0x85, 0xae, 0x83, 0x83, 0x81, 0x02,
  ));

  it('relabels an attachment the browser typed from its extension', () => {
    const s = stateWith(card({
      id: 'a',
      content: { notes: '', attachments: [{ type: 'file', name: 'session.webm', mimeType: 'video/webm', data: AUDIO_WEBM }] },
    }));
    s.schemaVersion = 8;
    migrateState(s);
    expect(s.cards['a']!.content.attachments[0]).toMatchObject({ mimeType: 'audio/webm' });
    expect(s.schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('runs from an old version too, through every step before it', () => {
    const s = stateWith(card({
      id: 'a', externalId: 'thesession:1',
      content: { notes: '', attachments: [{ type: 'file', name: 'rec.webm', mimeType: '', data: AUDIO_WEBM }] },
    }));
    s.schemaVersion = OLDEST_SCHEMA;
    migrateState(s);
    expect(s.cards['a']!.type).toBe('tune');
    expect(s.cards['a']!.content.attachments[0]).toMatchObject({ mimeType: 'audio/webm' });
  });

  it('relabels a pre-V9 package on import, like the state path', () => {
    const text = JSON.stringify({
      schemaVersion: 8,
      cards: [card({ id: 'a', content: { notes: '', attachments: [{ type: 'file', name: 'r.webm', mimeType: 'video/webm', data: AUDIO_WEBM }] } })],
    });
    expect(parseCardPackageFromText(text)[0]!.content.attachments[0]).toMatchObject({ mimeType: 'audio/webm' });
  });
});

describe('the .cdc path stamps identically', () => {
  // The trap this guards: importExport.ts carries its OWN partial migration
  // mirror, so a package exported before V7 would arrive untyped — and its
  // tunes would be invisible to the tuneset editor on the receiving device.
  it('types a pre-V7 package on import', () => {
    const text = JSON.stringify({
      schemaVersion: 6,
      cards: [card({ id: 'a', externalId: 'thesession:1' }), card({ id: 'b' })],
    });
    const [a, b] = parseCardPackageFromText(text);
    expect(a!.type).toBe('tune');
    expect(b!.type).toBeUndefined();
  });

  it('leaves a package already at the current version alone', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [card({ id: 'a', externalId: 'thesession:1', type: 'tuneset' })],
    });
    expect(parseCardPackageFromText(text)[0]!.type).toBe('tuneset');
  });
});

describe('card package carries type and tunes', () => {
  it('keeps a tuneset and its tune list through a round trip', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [card({
        id: 's', type: 'tuneset',
        tunes: [{ id: 'a', guid: 'ga', title: 'Cooley\'s' }, { id: 'b', guid: 'gb', title: 'The Wise Maid' }],
      })],
    });
    const set = parseCardPackageFromText(text)[0]!;
    expect(set.type).toBe('tuneset');
    expect(set.tunes?.map(r => r.title)).toEqual(['Cooley\'s', 'The Wise Maid']);
  });

  it('remaps placeholder ids inside tunes, not only inside attachments', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [
        card({ id: -1, name: 'Cooley\'s' }),
        card({ id: 's', type: 'tuneset', tunes: [{ id: -1, guid: '', title: 'Cooley\'s' }] }),
      ],
    });
    const [tune, set] = parseCardPackageFromText(text);
    expect(set!.tunes![0]!.id).toBe(tune!.id);
    expect(set!.tunes![0]!.guid).toBe(tune!.guid);
    expect(tune!.id).not.toBe('-1');
  });

  it('falls back to matching a tune by name when no id was given', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [
        card({ id: 'a', name: 'The Wise Maid' }),
        card({ id: 's', type: 'tuneset', tunes: [{ id: '', guid: '', title: 'The Wise Maid' }] }),
      ],
    });
    const [, set] = parseCardPackageFromText(text);
    expect(set!.tunes![0]!.id).toBe('a');
  });

  it('defends against a malformed tunes list rather than trusting it', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [card({ id: 's', type: 'tuneset', tunes: 'not a list' })],
    });
    expect(parseCardPackageFromText(text)[0]!.tunes).toEqual([]);
  });

  it('fills the missing fields of a half-written reference', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [card({ id: 's', type: 'tuneset', tunes: [{ title: 'Orphan' }] })],
    });
    expect(parseCardPackageFromText(text)[0]!.tunes).toEqual([{ id: '', title: 'Orphan' }]);
  });

  it('drops a type that is not a string', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [card({ id: 'a', type: 42 })],
    });
    expect(parseCardPackageFromText(text)[0]!.type).toBeUndefined();
  });
});

describe('a set imported without typed members is repaired, not trusted', () => {
  // An AI package that forgets `"type": "tune"` would otherwise import a set
  // whose members can never be edited back in — the picker only offers tunes.
  it('types the cards a tuneset lists as its tunes', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [
        card({ id: -1, name: 'Cooley\'s' }),
        card({ id: 's', type: 'tuneset', tunes: [{ id: -1, guid: '', title: 'Cooley\'s' }] }),
      ],
    });
    const [tune] = parseCardPackageFromText(text);
    expect(tune!.type).toBe('tune');
  });

  it('never overwrites a type the package states explicitly', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [
        card({ id: -1, name: 'Inner set', type: 'tuneset' }),
        card({ id: 's', type: 'tuneset', tunes: [{ id: -1, guid: '', title: 'Inner set' }] }),
      ],
    });
    // A set wrongly listed inside another set stays a set: repairing it into a
    // tune would silently destroy its own tune list.
    expect(parseCardPackageFromText(text)[0]!.type).toBe('tuneset');
  });

  it('leaves cards no set refers to untyped', () => {
    const text = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      cards: [card({ id: 'lonely', name: 'A note to self' })],
    });
    expect(parseCardPackageFromText(text)[0]!.type).toBeUndefined();
  });
});

// ── What a device still on the PREVIOUS build makes of an externalised state ─
// The worry worth answering before any of this ships: two devices, one
// updated and one not, syncing the same library through Drive. The updated
// one writes attachments carrying `external` and an empty `data`; the other
// has never heard of either.
//
// The answer is the schema version. Externalisation added a FIELD and did not
// change the shape, so SCHEMA_VERSION stayed at 9 and a state written by the
// new build is, to the old one, an ordinary current state: no migration runs
// on it at all. And neither migrateState nor normaliseState ever rebuilds a
// file attachment — they read the card refs among the attachments and write
// back nothing — so an unknown field survives being loaded, cloned, saved and
// pushed again.
//
// These two tests pin exactly that. They pass today because the files they
// exercise are byte for byte the ones already in production; the day either
// starts rebuilding attachments, or the version moves, this says so.
describe('a state carrying externalised attachments, through the current schema', () => {
  const externalised = () => stateWith(card({
    content: { notes: '', attachments: [
      { type: 'file', name: 'session.webm', mimeType: 'audio/webm', data: '',
        external: { id: 'ext-1', driveFileId: 'drive-1', bytes: 1_234_567 } },
      { type: 'file', name: 'Cooleys.abc', mimeType: 'text/vnd.abc', data: 'WDogMQo=' },
    ] },
  }));

  it('is already at the current version, so nothing migrates it', () => {
    const state = externalised();
    (state as unknown as Record<string, unknown>)['schemaVersion'] = SCHEMA_VERSION;
    const before = JSON.stringify(state);
    migrateState(state);
    expect(JSON.stringify(state)).toBe(before);
  });

  it('survives a migration from an older version with the field intact', () => {
    // The upgrade path of a device that was behind: V6 → 9 runs, and must not
    // touch bytes that are not there.
    const state = externalised();
    migrateState(state);
    const atts = (state.cards['c1'] as unknown as { content: { attachments: Array<Record<string, unknown>> } }).content.attachments;
    expect(atts[0]!['external']).toEqual({ id: 'ext-1', driveFileId: 'drive-1', bytes: 1_234_567 });
    expect(atts[0]!['data']).toBe('');
    // And the audio sniffing of V8 → V9 left the empty one alone rather than
    // reading a head that is not there.
    expect(atts[0]!['mimeType']).toBe('audio/webm');
  });
});

// ── A state from a build that does not exist yet ────────────────────────────
// Reading it is fine; RELABELLING it is not. `user.schemaVersion =
// SCHEMA_VERSION` used to run unconditionally, so a v10 state opened on a v9
// device came out saying v9 — and the device that understood v10 would read
// that and run the v9 → v10 migration over data already migrated.
describe('a state written by a LATER build', () => {
  // Refused since 2026-12-11: this code stops for the update, or the file is
  // refused with its reason (updateRequired.ts).
  it('is refused, carrying the version it was written in', () => {
    const state = stateWith(card());
    (state as unknown as Record<string, unknown>)['schemaVersion'] = SCHEMA_VERSION + 1;
    expect(() => migrateState(state)).toThrow(NewerVersionError);
    try { migrateState(state); } catch (e) { expect((e as NewerVersionError).found).toBe(SCHEMA_VERSION + 1); }
  });

  it('is left entirely alone — nothing is touched before the refusal', () => {
    const state = stateWith(card({
      content: { notes: '', attachments: [
        { type: 'file', name: 'x.webm', mimeType: 'video/webm', data: '', external: { id: 'e', bytes: 9 } }] },
    }));
    (state as unknown as Record<string, unknown>)['schemaVersion'] = SCHEMA_VERSION + 3;
    const before = JSON.stringify(state);
    expect(() => migrateState(state)).toThrow(NewerVersionError);
    expect(JSON.stringify(state)).toBe(before);
  });

  it('as a backup to import, is refused the same way', () => {
    const raw = { ...stateWith(card()), schemaVersion: SCHEMA_VERSION + 1 } as unknown as Record<string, unknown>;
    expect(() => applyExternalData(raw, 'me')).toThrow(NewerVersionError);
  });

  it('still migrates everything that is genuinely behind', () => {
    const state = stateWith(card());
    (state as unknown as Record<string, unknown>)['schemaVersion'] = 6;
    migrateState(state);
    expect(state.schemaVersion).toBe(SCHEMA_VERSION);
  });
});
