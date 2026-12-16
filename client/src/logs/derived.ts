/**
 * The derived list's bound and footer notes (T26-020, T26-022; #288, #372, #373): the shown list is
 * the held rows, then Filter lines' matches when it has text, then the context rows around them
 * when Context is not None, then dedupe when it is not Off. With any
 * stage active the derived list shows the result, at most `DERIVED_ROWS` rows.
 */
import { t } from '../i18n/t';

/** Shown rows listed at most by the derived list (was `FILTER_ROWS`; 10⁶ from L4). */
export const DERIVED_ROWS = 100_000;

const COUNT = new Intl.NumberFormat('en-GB');

export interface DerivedState {
  /** Filter lines has text. */
  readonly filter: boolean;
  /** Context lines show around the filter's matches (T26-023). */
  readonly context: boolean;
  /** Dedupe is not Off. */
  readonly dedupe: boolean;
  /** Every stage has scanned every held line. */
  readonly complete: boolean;
  /** `DERIVED_ROWS` (or the pixel bound) stopped the list. */
  readonly capped: boolean;
  /** Input lines dedupe folded away. */
  readonly hidden: number;
  /** Filter lines' matches. */
  readonly matches: number;
  /** The filter text. */
  readonly text: string;
}

/**
 * The footer's notes, in order: while a stage scans, "Filtering…" or "Deduplicating…"; once done,
 * "1,234 duplicate lines hidden" (none when 0), then the cap note ("Showing the first 100,000
 * rows." and, without a filter, "Turn dedupe off to see the rest."; Filter lines alone keeps
 * #288's, with context "Showing the first 100,000 rows."), or Filter lines' no-match note.
 */
export function derivedNotes(s: DerivedState): string[] {
  if (!s.complete) return [t(s.dedupe ? 'logs.dedupe.scanning' : 'logs.filter.scanning')];
  const notes: string[] = [];
  if (s.dedupe && s.hidden > 0) {
    notes.push(
      t(s.hidden === 1 ? 'logs.dedupe.hidden.one' : 'logs.dedupe.hidden', {
        n: COUNT.format(s.hidden),
      }),
    );
  }
  const n = COUNT.format(DERIVED_ROWS);
  if (s.capped) {
    if (!s.dedupe && !s.context) notes.push(t('logs.filter.capped', { n }));
    else notes.push(t(s.filter ? 'logs.derived.capped' : 'logs.derived.cappedDedupe', { n }));
  } else if (s.filter && s.matches === 0) {
    notes.push(t('logs.filter.none', { q: s.text }));
  }
  return notes;
}
