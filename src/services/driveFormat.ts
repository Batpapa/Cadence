/** What this code understands of the Drive, as a number. 2 since the identity
 *  layout (2026-12, driveLayout.ts); 3 since the notes became a list
 *  (2026-12-15, services/notes.ts).
 *
 *  A deployed version.json that asks for more (`minDriveFormat`) means this
 *  code is too old to touch the Drive safely: it stops (driveService's
 *  blockDriveForUpdate) until updated — the header's pill offers the update.
 *
 *  First used for the notes (webpack.config.js's MIN_DRIVE_FORMAT): the
 *  builds from 2026-12-06 to 2026-12-11 have this check but not the forced
 *  update (updateRequired.ts), and would read the state as it is. Planned
 *  next: before lifting identityPolicy's ONE_IDENTITY_PER_ACCOUNT — old code
 *  finds the data file by name anywhere in the Drive, and with several
 *  identities on one account would bind to someone else's.
 *
 *  Its own module: updateService reads it at its start, and driveService
 *  reads localStorage at its evaluation. */
export const DRIVE_FORMAT = 3;

/** The last `minDriveFormat` a deployed version.json asked for, kept: the
 *  check holds offline, and from the very first Drive request of the next
 *  start — before version.json has answered. */
export const LS_MIN_DRIVE_FORMAT = 'cadence_drive_min_format';

/** This code is too old for the Drive, as far as this device knows. */
export function driveFormatTooOld(): boolean {
  try { return Number(localStorage.getItem(LS_MIN_DRIVE_FORMAT) ?? 0) > DRIVE_FORMAT; } catch { return false; }
}
