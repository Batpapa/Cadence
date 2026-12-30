# transcriptor

Cadence's note decoder: it listens to a recording and writes down the notes that are played.
Everything in Cadence that listens uses it:
- the **recognition** of tunes in recordings, live or imported. FolkFriend's own decoder, which did
  this job before, is no longer in the app: the two are compared in the benches;
- the **transcription** (audio to ABC);
- the **Play-along** and the **audio sync** of a score with its recording.

Its WebAssembly module also holds Cadence's **index search** (`rust/src/search/`, derived from
FolkFriend's; see [The index search](#the-index-search)), which finds the tunes a recording's notes
belong to.

Nothing in it is specific to one musical style.

## How it hears

1. **Spectral analysis** (`src/spectrum.ts`, and the same steps in Rust under `rust/`). Two
   short-time Fourier transforms, each with its own job:
   - **for time**: a short window every 5 ms gives the onset function (SuperFlux). From the same
     window, an enhanced autocorrelation also gives pitch evidence;
   - **for pitch**: a long window gives spectral peaks with their instantaneous frequencies. Each
     peak is kept only where the harmonic/percussive separation calls it harmonic.
2. **Salience** (`src/salience.ts`): every peak votes for the fundamentals it could be a harmonic
   of. The votes are folded into the 12 pitch classes, so instruments playing the tune in
   different registers add up instead of competing. A sustained background (drone,
   accompaniment) is subtracted, note by note.
3. **Segmental decoding** (`src/decoder.ts`). The onset peaks propose dense candidate note
   boundaries. A dynamic programme then chooses which candidates are real boundaries, and what
   each segment is: one of the 12 classes, or a rest. It scores:
   - each segment by the salience of its class over the whole note;
   - each boundary by the strength of the onset there;
   - a repeated class only when it has a real attack.

   Each note keeps the energy of its class at every octave, which the caller uses to place it in
   its register.
4. **Optional extra view.** The decoder can read one more per-frame view of the 12 classes
   (`ClassView`): FolkFriend's cleaned energies, folded by `src/folkfriendView.ts`, in the
   benches and experiments. The decoder itself knows nothing of FolkFriend.

Since 2026-12-08 Cadence hears with the **unified decoder** (`src/unified/`): one incremental
decoder built from these pieces, one parameter set (`src/unified/recipe.ts`), FolkFriend-free.
It reads the sound one way for every use: nothing past the frame, every running statistic since
the start (but the tuning, which follows the last minute, and the level music is told from silence
by, which goes down when the music does). A live recording and the same audio imported as a file give the same notes, whatever
the chunks they come in.

`src/recognition.ts` turns a 10-second window's notes into the index search's query (FolkFriend's
form): one pitch class per quaver, with the tempo chosen per window.

## Layout

| | |
|---|---|
| `src/fft.ts`, `src/spectrum.ts` | FFT and the two analyses (peaks, onset function, autocorrelation, tuning) |
| `src/salience.ts`, `src/onsets.ts` | harmonic summation into pitch classes; onset helpers |
| `src/decoder.ts` | `analyseAudio`, `decode`, `hear`, `transcribeNotes`, `resample` |
| `src/unified/` | the unified decoder Cadence runs: incremental, live or from a file (`recipe.ts`: its settings) |
| `src/recognition.ts` | `contourOf`: a window's notes as the recogniser's query |
| `src/folkfriendView.ts` | FolkFriend's cleaned energies folded into a class view (`classView`, `CLEAN_VIEW`), for the benches |
| `src/*.test.ts`, `src/golden.ts` | tests, run with Cadence's (`npm test`); `golden.test.ts` freezes what a reference signal is heard as |
| `rust/` | `spectrum.ts`'s analysis in Rust, the index search (`rust/src/search/`) and the score's alignment (`rust/src/align.rs`, what Cadence's `followScore.ts` runs), built to WebAssembly (scalar and SIMD) |
| `abccontour/` | Cadence's reader of ABC: a tune's contour in the index's form, for TheSession's index, built on the device, the user's cards and the settings an index file gives none for (a crate of its own, GPL-2.0-or-later as a port of abc2midi; built to `vendor/abccontour/`; its `README.md`, and how it reads: `docs/abc-reading.md`) |
| `bench/` | measurement scripts (see below) |

## Using it from Cadence

Cadence imports `src/` as it is. Imports here carry their `.ts` extension, so that Node can run
the files directly. TypeScript rewrites them to `.js` (`rewriteRelativeImportExtensions` in
Cadence's `tsconfig.json`), and webpack resolves them back to the `.ts` files (`extensionAlias`
in `webpack.config.js`). `ts-prune` cannot follow these imports, so it skips this folder
(`.ts-prunerc`).

In Cadence:
- `src/session/recognition/unifiedRecognition.ts` is the recognition (live, imports, the BPM),
  querying the tune index (`folkfriendQuery.ts`, on the index search below);
- `src/session/recognition/playAlongPipeline.ts` feeds the Play-along;
- `src/session/recognition/transcribeAudio.ts` and `syncNotes.ts` write the transcription and
  the audio sync (run by `scoreFollowWorker.ts`).

The WebAssembly analysis is loaded by `src/session/recognition/transcriptorInit.ts`. It uses the
SIMD build where the browser supports it, then the scalar build, then the TypeScript analysis if
neither loads. Results are the same within float rounding. The index search has no TypeScript
version: where neither build loads, nothing is recognised (as when FolkFriend's module, which
searched the index before, failed to load).

## The index search

`rust/src/search/`, exported as `TuneSearch`: a query contour (one pitch class per quaver) against
every setting of the loaded indexes, in every key. It reads FolkFriend's index format
(`docs/recognition-index-format.md`) and answers FolkFriend's JSON, so that what reads the answers
(`folkfriendQuery.ts`, `playedPitch.ts`) did not change when it replaced FolkFriend's module
(2026-12-09).

It is derived from the query engine of [FolkFriend](https://github.com/TomWyllie/folkfriend) by
Tom Wyllie (GPL-3.0), as Cadence's fork of it ([github.com/Batpapa/folkfriend](https://github.com/Batpapa/folkfriend))
configured it, and, the loop off (below), gives that engine's answers byte for byte: the same
candidates, order, scores, keys and names. `src/session/recognition/indexSearchGolden.test.ts` holds it to the answers
FolkFriend's last module gave (the slim build of the fork's commit `120f004` plus its uncommitted
"slim build" change; `folkfriend_bg.wasm` MD5 `b0a4df9c4e5c129c7c7dbfbc8d3d2034`,
`folkfriend_bg_simd.wasm` MD5 `e8954f445c51095c9c08df0bd5ecb111`), recorded before that module
was removed. A change to the search that moves one byte there moves the recognition.

What it does, as FolkFriend did with Cadence's settings (`set_num_repass(4000)`,
`set_min_query_length(20)`, from `src/session/sessionConfig.ts`, with the measurements behind
them):
1. Every setting's contour is folded onto the 12 pitch classes as it is added (a symbol outside
   FolkFriend's 48-letter alphabet is dropped). A tune's settings are kept in the order of the
   number after the first colon of their ids (TheSession's first setting first), other ids after
   them by string.
2. A query shorter than the minimum length finds nothing. Otherwise its 4-grams, moved through
   the 12 keys, are counted against the index's (duplicates count: occurrences in the query times
   occurrences in the setting). The written key keeps its best 4000 settings, the other keys their
   best 1000 (setting, key) pairs.
3. Each pair is aligned with FolkFriend's Needleman-Wunsch variant (match +2, mismatch -2, gap -1,
   free start, the last column read as a running maximum: an order-dependent quirk, reproduced,
   which must not be "simplified"), scored `0.5 * best / n` in f32, n the shorter length.
4. Ranked by score (stable: equal scores keep the n-gram pass's order), ties among equal scores
   won by the earlier source of `set_source_order` (a setting with no source, or one not named,
   after them); one result per tune, its other aligned keys besides (`other_keys`, at most 24, for
   the played pitch); the first 20 tunes in the JSON.

What differs from FolkFriend's engine: nothing panics (an unknown tune, a missing field, a tune
without names, a contour with no note: FolkFriend's panic left its module dead for the rest of
the session); the n-gram pass reads an inverted list of the index's grams instead of scanning the
index; the alignment runs sixteen settings per SIMD vector on 8-bit cells for queries of up to 84
symbols (FolkFriend's eight-lane 16-bit layout beyond, the scalar path for settings shorter than
the query, as FolkFriend); the shortlist (a window's contour against a few tunes alone) is answered
by the same index rather than a second one; the index is added a setting at a time (the module's
memory never shrinks: never the whole index as one JSON text). `contour_to_abc` (a window's notes
as ABC for the screen) is FolkFriend's abc module, copied. `query_weighted` (one weight per query
symbol, the same answer with every weight 1) is for research; the app does not call it.

The LOOP (`set_circular(true)`, which the app sets: `INDEX_SEARCH_LOOPS` in
`src/session/sessionConfig.ts`, with the measurements), not FolkFriend's: a setting is read again
from its start after its end, as the tune is played round. FolkFriend read each setting once, so a
window over the end of a tune and its repeat (the end of B, then A again) matched nowhere. Past a
setting's end the alignment reads its beginning again for `LOOP_MIN` (96) symbols, more for a
longer query (`nw::score_loop`, exactly FolkFriend's score against the contour followed by its
beginning; the SIMD kernels read each lane's contour modulo its length), and the n-gram pass
counts the grams of those same symbols (only the grams over the end gained the windows, not the
detections). Nothing is stored for it: the index takes the same memory.

History of the FolkFriend engine in Cadence (the fork's README and commits hold the details):
- 2026-07-15: FolkFriend's module vendored as built from upstream (v1.3.0).
- 2026-09-01: the fork's alignment rewritten (exact: the last column's accumulator is
  order-dependent, see `nw.rs`), the n-gram pass without an automaton, alignments batched in SIMD
  vectors; two builds shipped since, a SIMD module failing to validate where SIMD is missing.
- 2026-09-13: the search's parameters set by Cadence (shortlist 4000, minimum query length 20).
  A smaller shortlist loses detections: a tune is reported with its best setting, so aligning
  fewer settings lowers it.
- 2026-11-07: pitch classes (the index folded to 12 classes, the octave forgotten) and every key
  (the written key's shortlist, plus the best 1000 transposed pairs; each result says its key).
- 2026-11-08: `other_keys`, for the played pitch.
- 2026-11-15/16: non-numeric setting ids; several indexes merged, each setting tagged with its
  source, and the source order that wins ties.
- 2026-12-06: ids prefixed with their index (`thesession:123`), tunes without names.
- 2026-12-08: the vendored module reduced to the search (the decoder unification).
- 2026-12-09: replaced by this search; FolkFriend's module removed from the app.
- 2026-12-16: settings read in a loop (`set_circular`), on in the app.

## Building the WebAssembly analysis

You need Rust and `wasm-pack`. From `transcriptor/rust`:

```
wasm-pack build --target web --release --out-dir pkg-web
RUSTFLAGS="-C target-feature=+simd128" wasm-pack build --target web --release --out-dir pkg-web-simd
```

Then copy into `vendor/cadence-transcriptor/`:
- from `pkg-web`: `cadence_transcriptor.js`, `cadence_transcriptor.d.ts`,
  `cadence_transcriptor_bg.wasm` and `cadence_transcriptor_bg.wasm.d.ts`;
- from `pkg-web-simd`: `cadence_transcriptor_bg.wasm`, renamed `cadence_transcriptor_bg_simd.wasm`.

The JavaScript glue is the same for both builds.

The Rust tests (`cargo test`, from `transcriptor/rust`) cover the analysis's chunking, the
index search's scalar alignment and edge cases, and the score's alignment against the TypeScript
it replaced (bit for bit); the SIMD kernels are covered by Cadence's tests
(`indexSearchGolden.test.ts`, run on both builds; the analysis by `spectrumStreamWasm.test.ts`,
the SIMD build against the scalar one, bit for bit; the score's alignment by
`scoreFollow.test.ts`, `syncNotes.test.ts` and `transcribeAudio.test.ts`, on the SIMD build).

The benches use a Node build:

```
RUSTFLAGS="-C target-feature=+simd128" wasm-pack build --target nodejs --release --out-dir pkg-node-simd
```

`rust/target/` and every `rust/pkg-*/` folder are build outputs, ignored by git.

## Running it in Node

The sources run as they are under Node 23.6 or later, which strips types itself (22.6 needs
`--experimental-strip-types`). `src/package.json` declares ES modules, and imports carry their
`.ts` extension. For example:

```js
const D = await import('./transcriptor/src/decoder.ts');
const notes = D.transcribeNotes(pcm48k, 48000);
```

## Benches

The scripts in `bench/` measure the decoder against annotated recordings, transcriptions and
FolkFriend. They need audio, ground truth and FolkFriend's fork, which live outside this repository, in
the folder around it (`bench/paths.js`: `transcription-bench/`, `folkfriend-src/`). They
do not run from a fresh clone alone. Their caches go to `out/`, which git ignores.

## Licence

AGPL-3.0, like the rest of Cadence (see `LICENSE` at the root of the repository). These pieces come
from FolkFriend by Tom Wyllie (GPL-3.0, github.com/TomWyllie/folkfriend; the GNU AGPL allows GPL-3.0
code to be combined with it, section 13 of both):
- the interval model in `decoder.ts`;
- the tempo choice of `recognition.ts`, ported from its `contour.rs`;
- the index search, `rust/src/search/`: derived from its query engine, its abc module copied. The
  files that come from it say so; the GPL-3.0 text is `rust/src/search/LICENSE-GPL-3.0`.
