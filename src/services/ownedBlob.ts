// ── A Blob that holds its own bytes, for writing into IndexedDB ──────────────
// Before a Blob that came OUT of IndexedDB goes back in — elsewhere, under
// another key, into another database — when the row it came from is about to
// be deleted. Nowhere else: a Blob read from the network or from a file the
// user chose is not concerned, and the copy costs its whole size in memory.
//
// Why (2026-11-29, an iPhone's recordings dead one stop in four: 0:00 / 0:00,
// no upload, no download, "The object can not be found here"). In WebKit, a
// Blob read back from IndexedDB takes the data of the Blob that was WRITTEN
// for as long as that one is still alive in the page, rather than its own
// stored file (Blob's DeserializationContructor → BlobRegistryImpl::
// registerBlobURLOptionallyFileBacked: `if (RefPtr src =
// blobDataFromURL(srcURL)) { addBlobData(url, src); return; }`, read
// 2026-11-29). A Blob read from IndexedDB is itself only a pointer to its
// row's file, and so is anything built of it (`new Blob(parts)` lists its
// parts). Write such a Blob, delete the rows it came from — WebKit deletes
// their files at once, whoever still points at them, where Chromium keeps
// them while in use (ActiveBlobRegistry: "the blob file still needs to stay
// alive while it is still active") — and the new row, read back before the
// garbage collector came by, points at nothing. Its own stored file is right:
// the app closed and opened again, the very recording played (the tester,
// same day). The same class of failure as WebKit bugs 216298, 235687, 240216.
//
// Copied, the written Blob holds its bytes itself, and whichever WebKit then
// reads — those, or the stored file — is there.

/** `blob`'s bytes in a Blob of their own, its type kept. */
export async function ownedCopy(blob: Blob): Promise<Blob> {
  return new Blob([await blob.arrayBuffer()], { type: blob.type });
}
