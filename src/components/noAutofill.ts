/** The `autocomplete` of every text field of the app: no bank card offered.
 *
 *  Google's servers file "a text field with no name, alone on its page" as the
 *  first name on a bank card, and Chrome believes them whatever the label says
 *  (measured on the live site, 2026-12-29: the profile's name, the library's
 *  search). `off` changes nothing there. A standard value does: it wins over
 *  the servers' guess, and Chrome has nothing to offer for this one. */
export const NO_AUTOFILL = 'transaction-currency';
