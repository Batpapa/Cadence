/** The version of the state this build writes, and the newest it can read —
 *  migration.ts holds the steps that bring an older state up to it.
 *
 *  Its own module, and nothing else in it: webpack.config.js reads the number
 *  out of this file for version.json (`schemaVersion`), and updateRequired.ts
 *  compares against it — neither may pull in migration.ts and what it imports.
 *  Keep the line below exactly as it is written: a plain number. */
export const SCHEMA_VERSION = 12;
