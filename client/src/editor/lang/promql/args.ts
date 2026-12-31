/** What a person may choose of a step, and how it is written (T09 §4.9). */
import { quote } from '../strings';
import type { MatchOp } from './read';
import { refuse } from './work';

/** An entry of `prom/joins`: how two metrics pair. */
export interface Join {
  readonly metric: string;
  readonly on: readonly string[];
  readonly dropped: readonly string[];
  readonly left: number;
  readonly paired: number;
  readonly many: 'none' | 'left' | 'right' | 'both';
  /** Labels of the other metric with one value for every pair, though it may have several series there. */
  readonly brings?: readonly string[] | null;
  /** The values of each label that they have in common, and that each has. */
  readonly shared?: readonly {
    readonly label: string;
    readonly both: number;
    readonly left: number;
    readonly right: number;
  }[];
}

export interface FnArg {
  /** As written: `0.95`, `1e3`, `-1`. */
  readonly numbers?: readonly string[];
  /** `5m`, or a time macro. */
  readonly window?: string;
  /** How often a subquery looks; '' for by itself. */
  readonly step?: string;
  /** The label of `count_values`, the limit of a share, the moment of `@`. */
  readonly text?: string;
  /** To group by, "of each" for a top, or the labels brought over. */
  readonly labels?: readonly string[];
  readonly how?: 'by' | 'without';
  readonly unit?: 'second' | 'minute' | 'hour';
  readonly bool?: boolean;
  /** The second of two metrics, with its filters. */
  readonly metric?: string;
  readonly filters?: readonly {
    readonly label: string;
    readonly op: MatchOp;
    readonly value: string;
  }[];
  /** … or another query. */
  readonly query?: string;
  /** Round what is added up already, instead of the word there. */
  readonly again?: boolean;
  /** Both sides are added up by the labels that pair them. */
  readonly addUp?: boolean;
  readonly replace?: {
    readonly from: string;
    readonly pattern: string;
    readonly to: string;
    readonly with: string;
  };
  readonly join?: {
    readonly from: readonly string[];
    readonly separator: string;
    readonly to: string;
  };
}

/** `1h30m`: each unit once, the longest first, as the database reads it; and not nothing. */
const LONG = String.raw`(?=\d)(?!(?:0+(?:ms|[smhdwy]))+$)(?:\d+y)?(?:\d+w)?(?:\d+d)?(?:\d+h)?(?:\d+m(?!s))?(?:\d+s)?(?:\d+ms)?`;
export const WINDOW = new RegExp(`^(?:${LONG}|\\$__(?:interval|rate_interval|range))$`);
export const SHIFT = new RegExp(`^-?${LONG}$`);
export const NUMBER = /^[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|[iI]nf|[nN]a[nN])$/;
export const checked = (v: string, rule: RegExp): string =>
  rule.test(v) ? v : refuse('wouldChange');

export const shiftText = (arg: FnArg) => `offset ${checked(arg.window ?? '1d', SHIFT)}`;

export function momentText(arg: FnArg): string {
  const text = arg.text ?? 'end';
  return text === 'end' || text === 'start' ? `@ ${text}()` : `@ ${checked(text, NUMBER)}`;
}

const string = (v: string) => `, ${quote(v)}`;

export function relabelText(id: string, arg: FnArg): string {
  if (id === 'label_replace') {
    const r = arg.replace ?? refuse('noLabel');
    return string(r.to) + string(r.with) + string(r.from) + string(r.pattern);
  }
  const j = arg.join ?? refuse('noLabel');
  return string(j.to) + string(j.separator) + j.from.map(string).join('');
}
