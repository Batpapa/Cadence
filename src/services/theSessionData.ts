// ── adactio/TheSession-data's files, wherever GitHub keeps them ───────────────
// Since 2026-12-13 the repository keeps its .json (and .csv, .db) in Git LFS
// (its .gitattributes). For a commit made since, raw.githubusercontent.com
// answers with the LFS pointer — three lines of text, not the file — and the
// file itself is at media.githubusercontent.com (which also sends
// `Access-Control-Allow-Origin: *`). For a commit made before, it is the other
// way round: media answers 404, raw has the file. So raw first, as ever, and a
// pointer sends the read on to media. Measured on the day: the deploy's
// popularity build died on JSON.parse("version https://git-lfs…").
//
// scripts/build-popularity.mjs does the same in plain Node: keep the two in
// step.

export const DATA_OWNER = 'adactio';
export const DATA_REPO = 'TheSession-data';

/** `path` at `ref` (a commit's sha, or a branch), as raw.githubusercontent.com serves it. */
export function rawDataUrl(ref: string, path: string): string {
  return `https://raw.githubusercontent.com/${DATA_OWNER}/${DATA_REPO}/${ref}/${path}`;
}

/** The same file when raw gave its LFS pointer. */
export function lfsDataUrl(ref: string, path: string): string {
  return `https://media.githubusercontent.com/media/${DATA_OWNER}/${DATA_REPO}/${ref}/${path}`;
}

const POINTER_HEAD = 'version https://git-lfs.github.com/spec/';

/** Whether what was read is an LFS pointer rather than the file. A pointer
 *  is ~130 bytes: only a small answer is looked at. */
export function isLfsPointer(content: string | Uint8Array): boolean {
  if (content.length > 1024) return false;
  const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
  return text.startsWith(POINTER_HEAD);
}
