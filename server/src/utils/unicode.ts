import { badRequest } from './errors.js';

/**
 * Longest run of combining marks text may hold. Normalization sorts each run, which
 * takes quadratic time in its length and can't be interrupted, so one very long run in
 * a request would stall every other request. Real text stays far below this: Unicode's
 * stream-safe format (UAX #15) allows 30.
 */
export const MAX_COMBINING_RUN = 256;

// Every character with a non-zero combining class is a mark. Matched run by run, since
// /\p{M}{257,}/ would rescan each run from every starting point.
const COMBINING_RUN = /\p{M}+/gu;

// In Unicode mode a paired surrogate is one astral character, so this matches only halves.
const LONE_SURROGATE = /\p{Cs}/gu;

/**
 * Text with every unpaired surrogate replaced by U+FFFD. A regex without the u flag can
 * split an astral character, and PostgreSQL refuses such text in jsonb, while a text
 * column silently stores U+FFFD in its place. This makes values match what is stored.
 */
export function toWellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, '�');
}

/** NFC, the form text is stored and compared in. Throws on text it would stall on. */
export function toNfc(text: string): string {
  if (text.length > MAX_COMBINING_RUN) {
    for (const [run] of text.matchAll(COMBINING_RUN)) {
      if (run.length > MAX_COMBINING_RUN) {
        throw badRequest(`Text has more than ${MAX_COMBINING_RUN} combining marks in a row`);
      }
    }
  }
  return toWellFormed(text).normalize('NFC');
}
