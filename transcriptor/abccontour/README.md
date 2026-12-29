# abccontour — Cadence's reader of ABC for the recognition index

Turns an ABC tune into a recognition contour: one symbol per quaver (FolkFriend's index format), the
melody as it is played — repeats unfolded, the first voice, the highest note of a chord, the ornaments
out. Cadence makes with it the contours of TheSession's index, built on the device, of the user's
cards and of the settings a downloaded index gives no contour for (`src/session/recognition/abcContour.ts`, in the recognition worker).

How it reads ABC, case by case, and where it departs from abc2midi and from abcjs (in French):
[`docs/abc-reading.md`](../../docs/abc-reading.md).

## What it is made of

- `src/parse.rs`, `src/store.rs`, `src/genmidi.rs`, `src/abc.rs`: a port to Rust of the parts of
  abcMIDI's abc2midi 4.84 ([github.com/sshlien/abcmidi](https://github.com/sshlien/abcmidi), tag
  2023.01.21) that decide the notes, its MIDI file left out (the note events are kept as a reader of
  the file would find them). Its own handling of repeats is not used.
- `src/repeats.rs`: the order the notes are played in, as abcjs reads repeats (`src/synth/repeats.js`
  with Cadence's patch), with the corrections listed in the reading document.
- `src/midipy.rs`: the quantiser of FolkFriend's index builder (`midi.py`, `to_midi_contour`).
- `src/text.rs`: the ornaments taken out, and the header an index's setting is given.
- `src/lib.rs`: `contour(body, meter, mode, unit)` (an index's setting) and `contour_of_abc(abc)` (a
  whole ABC text, its first tune), and the same two for JavaScript (`contour`, `contourOfAbc`). The ornaments
  abcjs plays as notes (R, T, M, P, t and their `!...!` forms) are an option, `Ornaments` (`contour_with`,
  `contour_of_abc_with`; in JavaScript a last argument, `"played"`): plain by default, the index's reading;
  played as Cadence's patched abcjs plays them otherwise. `notes_of_abc` gives the notes before the quantiser, for
  measuring this reader against abcjs; a build with the `notes` feature exports it to JavaScript (`notesOfAbc`), not
  the one in `vendor/`.

## Licence

abcMIDI is Copyright (C) 1999 James Allwright, Seymour Shlien and contributors, under the GNU General
Public License version 2 or later. This crate is a derivative work of it and is distributed under the
same terms, **GPL-2.0-or-later** (which Cadence's AGPL-3.0 can include). The parts taken from abcjs
(Paul Rosen and Gregory Dyke) and from FolkFriend's `midi.py` (Tom Wyllie) are under the MIT licence.

## Building

You need Rust and `wasm-pack`. From `transcriptor/abccontour`:

```
cargo test
wasm-pack build --target web --release --out-dir pkg-web
```

Then copy from `pkg-web` into `vendor/abccontour/`: `abccontour.js`, `abccontour.d.ts`,
`abccontour_bg.wasm` and `abccontour_bg.wasm.d.ts`.

`cargo test` reads real settings of TheSession (`tests/thesession-settings.json`) against the contours
this source gives them, and small cases of each reading; Cadence's `abcContour.test.ts` reads the same
file through the WebAssembly shipped, so a `vendor/` left behind its source fails there. A change of
reading changes contours: write the new ones into that file, give the cards' contour cache a new
key (`KV_CARD_CONTOURS`, `src/session/recognition/indexStore.ts`), or the cards keep the old ones, and
bump `ABC_READER_VERSION` (`src/session/recognition/abcContour.ts`), or TheSession's index, built on
each device, keeps the old ones of every setting whose ABC did not change.

`target/` and `pkg-*/` are build outputs, ignored by git.
