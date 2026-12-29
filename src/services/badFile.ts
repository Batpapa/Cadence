/** A file picked to be imported that cannot be: of another kind, unreadable
 *  (damaged, or not Cadence's), or zipped again by another program, which
 *  compresses what Cadence stores as it is. `message` is for the console;
 *  describeFailure (networkRequest.ts) words it for the user. */
export class BadFileError extends Error {
  constructor(readonly reason: 'kind' | 'unreadable' | 'recompressed', message: string, readonly expected = '') {
    super(message);
    this.name = 'BadFileError';
  }
}
