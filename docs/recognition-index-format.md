# Recognition index format

Cadence's tune analyser recognises tunes against **recognition indexes**: TheSession's, which every
user has, the user's own tune cards, and any index added by its address in the analyser's settings
(*Recognition indexes → Add*). This page is for whoever publishes such an index.

An index is **one JSON file**, in [FolkFriend](https://github.com/TomWyllie/folkfriend)'s index format
(the one TheSession's index is built in), with a few fields of its own at the top.

TheSession's index is not downloaded ready-made: Cadence **builds it on each device** from
[TheSession-data](https://github.com/adactio/TheSession-data) (`json/tunes.json` and
`json/aliases.json`), read from the copy Cadence's deploy publishes next to the app
(`data/thesession/`, with a `meta.json` saying which commit of each file it is) rather than from
that repository's Git LFS. Every setting of `tunes.json`, once each, with its contour made by the same
reader of ABC as below, and each tune named as TheSession writes it ("Kesh, The", shown "The Kesh"),
then its aliases. The device looks for a newer copy once a week, in the background when the app
opens, and makes again only the contours of settings whose ABC changed. An import or a re-analysis
waits for that update when one is under way or due; a live recording never waits, and keeps the
index it started with to its end.

## Where to publish it

At a stable address that returns **the file itself**, not a web page about it: on GitHub, the *Raw*
address (`https://raw.githubusercontent.com/…`), or GitHub Pages. The server must allow the file to be
read from another site (CORS): GitHub's raw files and GitHub Pages do.

**On Google Drive**, too: share the file with *Anyone with the link* and give Cadence its share link
(`https://drive.google.com/file/d/…/view?usp=sharing`, the *Copy link* of Drive's *Share*). Cadence
reads the file through Drive's API, which needs no sign-in for a public file. Replacing the file's
content in Drive (*Manage versions → Upload new version*) keeps its link; uploading a new file gives a
new link, to be added again. A file not shared publicly is refused when the index is added, with that
reason.

| Host | Works | Note |
|---|---|---|
| GitHub, *Raw* address | yes | not the file's page on github.com |
| GitHub Pages | yes | |
| Google Drive, share link | yes | shared with *Anyone with the link*; `aliasesUrl` must be a share link too |
| A server of one's own | if it allows CORS | `Access-Control-Allow-Origin: *` |

Cadence downloads the index at the user's first analysis after adding it, keeps a copy on the device,
and looks at the address again **once a day**, at the next analysis (a file that has not changed costs
the server's "not modified").

## Top level

| Field | Required | What it is |
|---|---|---|
| `id` | **yes** | The index's identifier. Letters, digits, `.`, `-`, `_`; starts with a letter or a digit; at most 40 characters; **no `:`**. Every tune of the index is known in Cadence as `<id>:<tune_id>`, and **analyses store these ids**: never change it. `card`, `set` and `thesession` are taken. |
| `name` | **yes** | The name shown in Cadence: in the settings, in the loading line, beside a tune ("Bal (Bédou)"). Can change. |
| `settings` | **yes** | The versions of the tunes (below): an object, setting id → setting. At least one. |
| `aliases` | no | The tunes' names: an object, tune id → list of names, **the first one shown**, the others searched too. A tune with no name is shown as "*name* n° *tune id*". |
| `aliasesUrl` | no | A file of names apart from the index (below), absolute or relative to the index's address (`"aliases.json"`) — on Google Drive, its own share link (Drive has no "beside"). Its names come after those of `aliases`, when there are both. |
| `tuneUrl` | no | A tune's page: `{tune}` is replaced by the tune id. Without it, no link. |
| `settingUrl` | no | A version's page: `{tune}` and `{setting}` replaced. Without it, the tune's page (`tuneUrl`) is used. |

## A setting

The object's keys are the **setting ids**: unique within the index, and, like tune ids, **stored by
analyses — never reuse one for another version**. Any string; numbers are fine (`"1"`).

| Field | Required | What it is |
|---|---|---|
| `tune_id` | **yes** | The tune this version is of (a string or a number). Several settings can share it. |
| `abc` | **yes**, unless `contour` is given | The tune's **ABC body only** — the notes, without the `X:`, `T:`, `M:`, `L:`, `K:` lines, which Cadence writes from the fields below. |
| `meter` | no, recommended | The `M:` ("6/8", "3/4"). |
| `unit` | no | The `L:` ("1/8", "1/16"). `1/8` when absent. |
| `mode` | no, recommended | The key as FolkFriend spells it: tonic then mode in full — "Dmajor", "Eminor", "Edorian", "Amixolydian". |
| `dance` | no | The tune type ("reel", "bourrée", "mazurka"), shown beside the name. |
| `contour` | no | The melody, one symbol per quaver, as FolkFriend's index builder writes it. **Leave it out**: Cadence makes it from the ABC when it downloads the index, with its own reader of ABC (the one it uses for the tune cards; how it reads, in French: [abc-reading.md](abc-reading.md)) — the melody as it is played: repeats unfolded, the first voice, the highest note of a chord, without the ornaments (rolls `~`, grace notes `{…}`, decorations `!…!`), as the notes are heard. A contour given here is used as it is. |

A field left out is read as empty. Settings without a `tune_id` are left out.

## A file of names apart (`aliasesUrl`)

Either of two shapes:

- FolkFriend's, as in `aliases`: `{ "1": ["Huriondo", "Fandango de …"] }`;
- TheSession-data's `aliases.json`: rows `[{ "tune_id": "1", "alias": "Huriondo" }, …]` (`name` is read
  when a row has no `alias`).

## Examples

The least an index can be:

```json
{
  "id": "bede",
  "name": "Bal (Bédou)",
  "settings": {
    "1": { "tune_id": "1", "abc": "z2 E4|:e3 d c2|d2 c2 B2|AB cB A2-|A2 E2 A2|" }
  }
}
```

Everything it can say:

```json
{
  "id": "bede",
  "name": "Bal (Bédou)",
  "tuneUrl": "https://example.org/tunes/{tune}",
  "settingUrl": "https://example.org/tunes/{tune}#setting{setting}",
  "aliasesUrl": "aliases.json",
  "settings": {
    "1": { "tune_id": "1", "meter": "3/4", "unit": "1/8", "mode": "Eminor", "dance": "fandango",
           "abc": "z2 E4|:e3 d c2|d2 c2 B2|AB cB A2-|A2 E2 A2|" },
    "2": { "tune_id": "1", "meter": "3/4", "mode": "Eminor", "dance": "fandango", "abc": "…" }
  },
  "aliases": { "1": ["Huriondo"] }
}
```

## When the address is refused

When the index is added, Cadence reads the file once and says what is wrong: an address that is a
web page rather than the file, a file that is not JSON (an archive, a recording), a Google Drive file
not shared publicly, a file with no `settings`, an `id` missing or not an identifier, an `id` already
installed, a `name` missing, a relative `aliasesUrl` in a file kept on Google Drive.

## What Cadence does with it

- Recognises its tunes alongside the other indexes; on equal scores, the index higher in the user's
  list wins.
- Shows a detection under the tune's name, with a link to its page when the index gives one, and its
  score, drawn from the ABC.
- Searches its names when the user names a tune by hand — once the device has downloaded it, at an
  analysis. A tune named by hand points at its first setting (numbers in order, then the others).
- Carries the versions a shared analysis names, with the index's name and pages, so that whoever
  receives it sees them without having added the index.
- Shows, when a detection is opened, the tunes the indexes switched on hold for the same tune as the
  version detected ("same tune as …"): the same melody posted twice under two names or numbers, or
  held by two indexes. Found by the search itself, from the setting the detection names: another
  tune is shown when at least a third of its settings and that one are each found in the other,
  among tunes of the same meter class (6/8, 12/8, 3/4 together; 2/4, 4/4 together): a meter in the
  setting helps, and so do settings each of one whole tune. Nothing is merged; nothing is stored on
  the detection (`src/session/recognition/twins.ts`).
