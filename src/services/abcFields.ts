/** A field LINE inside the music: `M:12/8` on a line of its own. Upper-case
 *  letters, and the few lower-case ones ABC uses for fields; never followed
 *  by a bar or repeat mark, which is what tells `G:|` — a note and a repeat —
 *  from a field. In a file of its own for the workers, which have no use for
 *  the rest of abcService.ts. */
export const FIELD_LINE = /^([A-Zmrsw]):(?![|:])(.*)$/;
