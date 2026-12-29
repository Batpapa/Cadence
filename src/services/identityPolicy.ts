// ── Who a user is, across devices: the decision table ───────────────────────
// Since 2026-12 a user's id is the same on every device that syncs them: the
// Drive holds `cadence/{id}/cadence-data.json` and `cadence/{id}/cadence-data-ext/`,
// and a device whose local id differs takes the Drive's (identityRename.ts).
// Before, the id was drawn on each device and stripped from the synced file,
// so one person had as many ids as devices.
//
// PURE, like reconcilePolicy.ts: driveLayout.ts and driveService.ts gather the
// facts, these functions decide, and the tests below walk every case. Nothing
// here performs I/O.
//
// The identity is read from the Drive's own metadata (`properties` on the
// folder, which only Cadence writes), never from a folder name a person can
// edit — a renamed folder must not hand the data a new identity.

/** One identity, the same everywhere its data syncs to — until other
 *  identities can share a Google account. Lifting this needs the old code
 *  gone first: it finds the data file by its NAME anywhere in the Drive, so
 *  with two identities it could bind to someone else's (and « Garder local »
 *  would then overwrite it). The version that lifts it must come after one
 *  that makes a minimum version compulsory (DRIVE_FORMAT, driveFormat.ts). */
export const ONE_IDENTITY_PER_ACCOUNT = true;

/** An id as Cadence draws them (`crypto.randomUUID()`), or close enough: it
 *  names databases and localStorage keys on every device that takes it, and
 *  is quoted into Drive queries, so nothing but letters, digits and dashes. */
export function isValidUserId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(id);
}

/** Where the data file this device is bound to lives on the Drive. */
export type DriveLocation =
  /** At the Drive's root: the layout from before identities. */
  | { kind: 'root' }
  /** In an identity folder of Cadence's — `id` is its identity. */
  | { kind: 'identity'; id: string; folderId: string }
  /** Anywhere else: a folder of the person's own, or one whose metadata is
   *  not ours. Synced by its id as ever; no identity is read from it. */
  | { kind: 'elsewhere' };

export type LayoutDecision =
  /** Nothing to do. */
  | { action: 'none' }
  /** This device takes the file into the new layout, under its own id. */
  | { action: 'migrate' }
  /** Already under this device's id: make sure the companion folder is
   *  beside the data file. */
  | { action: 'converge'; folderId: string }
  /** Another device moved it first: this device's local id becomes `id`,
   *  at the next cold start (identityRename.ts). */
  | { action: 'rename'; id: string }
  /** That identity is already ANOTHER local user of this device — two local
   *  users bound to one file, which « Connecter quand même » used to allow.
   *  Nothing automatic: this one keeps syncing by the file's id. */
  | { action: 'duplicate'; id: string };

export interface LayoutInputs {
  location: DriveLocation;
  /** The user this device has open. */
  localId: string;
  /** Every user stored on this device. */
  localUserIds: readonly string[];
}

export function decideLayout({ location, localId, localUserIds }: LayoutInputs): LayoutDecision {
  switch (location.kind) {
    case 'root':      return { action: 'migrate' };
    case 'elsewhere': return { action: 'none' };
    case 'identity':
      if (location.id === localId) return { action: 'converge', folderId: location.folderId };
      if (localUserIds.includes(location.id)) return { action: 'duplicate', id: location.id };
      return { action: 'rename', id: location.id };
  }
}

/** Before migrating: may this device create an identity on this account? Not
 *  when one already exists (the lock above), nor when another data file is
 *  around — accounts on which a failed search made a second
 *  `cadence-data.json` (fixed 2026-12-06): migrating ours would leave the
 *  other one for old code to find by name. Both are for a person to settle. */
export function mayMigrate({ identities, otherDataFiles }: { identities: number; otherDataFiles: number }): boolean {
  if (otherDataFiles > 0) return false;
  return !(ONE_IDENTITY_PER_ACCOUNT && identities > 0);
}

/** What a Google account holds, for a first connection. */
export interface AccountContents {
  /** Identity folders, with the data file each holds (null when the folder
   *  has none — never written to, or emptied by hand). */
  identities: ReadonlyArray<{ id: string; fileId: string | null }>;
  /** `cadence-data.json` files still at the Drive's root (not migrated). */
  rootFiles: readonly string[];
}

export type FirstConnectDecision =
  /** Nothing on the account: create this user's identity there. */
  | { action: 'create' }
  /** Bind to this file. `identity` is the identity it carries (null for a
   *  file still at the root: the user keeps their id, and the layout check
   *  migrates the file under it afterwards). */
  | { action: 'bind'; fileId: string; identity: string | null }
  /** These data are already a user of this device: refused, nothing bound. */
  | { action: 'on_device'; userId: string }
  /** More than one candidate (duplicates from an old bug): the person picks. */
  | { action: 'choose'; fileIds: string[] };

export interface FirstConnectInputs {
  account: AccountContents;
  /** The local user connecting (a blank one, on the welcome screen's restore). */
  localId: string;
  /** Every OTHER user stored on this device. */
  otherLocalUserIds: readonly string[];
  /** Other local users bound, by their bookkeeping, to each file id — a user
   *  bound to a file still at the root has no identity to recognise it by. */
  localUsersByFileId: Readonly<Record<string, string>>;
  /** Other local users who were connected to THIS Google account and have
   *  disconnected since: their file id is gone, their owner stays. On an
   *  account holding one data set, that set is theirs (the 2026-09-14
   *  duplicate: a restore made a second user beside one who had disconnected). */
  disconnectedSameAccount?: readonly string[];
}

export function decideFirstConnect({ account, localId, otherLocalUserIds, localUsersByFileId, disconnectedSameAccount = [] }: FirstConnectInputs): FirstConnectDecision {
  const withFile = account.identities.filter((i): i is { id: string; fileId: string } => i.fileId !== null);
  // The account's one data set: its identity, else its single root file.
  const single = withFile.length === 1 ? withFile[0]!
    : withFile.length === 0 && account.rootFiles.length === 1 ? { id: null, fileId: account.rootFiles[0]! } : null;
  const disconnected = disconnectedSameAccount.find(uid => uid !== localId);
  if (single && disconnected && single.id !== localId) {
    // A connected user bound to it is named first (it is theirs for sure).
    return { action: 'on_device', userId: localUsersByFileId[single.fileId] ?? disconnected };
  }
  // An identity of the account is the data: the files still at the root are
  // leftovers of devices that never migrated, or duplicates, and stay as they are.
  if (withFile.length === 1) {
    const { id, fileId } = withFile[0]!;
    if (id !== localId && otherLocalUserIds.includes(id)) return { action: 'on_device', userId: id };
    const boundBy = localUsersByFileId[fileId];
    if (boundBy && boundBy !== localId) return { action: 'on_device', userId: boundBy };
    return { action: 'bind', fileId, identity: id };
  }
  if (withFile.length > 1) return { action: 'choose', fileIds: withFile.map(i => i.fileId) };
  if (account.rootFiles.length === 1) {
    const fileId = account.rootFiles[0]!;
    const boundBy = localUsersByFileId[fileId];
    if (boundBy && boundBy !== localId) return { action: 'on_device', userId: boundBy };
    return { action: 'bind', fileId, identity: null };
  }
  if (account.rootFiles.length > 1) return { action: 'choose', fileIds: [...account.rootFiles] };
  return { action: 'create' };
}

/** After the person picked one of several candidates: the same checks as for
 *  a single one. */
export function decideChosen(fileId: string, inputs: FirstConnectInputs): FirstConnectDecision {
  const identity = inputs.account.identities.find(i => i.fileId === fileId)?.id ?? null;
  if (identity !== null && identity !== inputs.localId && inputs.otherLocalUserIds.includes(identity)) {
    return { action: 'on_device', userId: identity };
  }
  const boundBy = inputs.localUsersByFileId[fileId];
  if (boundBy && boundBy !== inputs.localId) return { action: 'on_device', userId: boundBy };
  return { action: 'bind', fileId, identity };
}
