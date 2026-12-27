/**
 * What a PromQL text's syntax tells the converter (#888 M5): the labels its result keeps, whether it is one bare
 * selector or a scalar. Read with the editor's parser. Null, "not known", whenever a rule isn't certain.
 */
import type { SyntaxNode } from '@lezer/common';
import { parser } from '@prometheus-io/lezer-promql';
import { blanked, scan } from './refs';

export interface PromShape {
  /** The labels every series of the result can have; null when the text doesn't say. */
  readonly labels: readonly string[] | null;
  readonly bare: boolean;
  readonly scalar: boolean;
}

/** The text with each reference outside strings as a number of the same place, which the parser reads. */
function parseable(text: string): string {
  const refs = scan(text, 'promql').refs.filter((r) => r.place === 'top');
  let out = '';
  let from = 0;
  for (const r of refs) {
    out += `${text.slice(from, r.from)}1m`;
    from = r.to;
  }
  return out + text.slice(from);
}

/** Functions of one vector that keep its labels. */
const KEEPS_LABELS =
  /^(Abs|Ceil|Floor|Round|Sqrt|Ln|Log2|Log10|Exp|Sgn|Clamp|ClampMax|ClampMin|Sort|SortDesc|SortByLabel|SortByLabelDesc|Rad|Deg|A?(Sin|Cos|Tan)h?)$/;
const PICKS = new Set(['Topk', 'Bottomk', 'LimitK', 'LimitRatio']);

function kids(n: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let c = n.firstChild; c !== null; c = c.nextSibling)
    if (c.name !== 'LineComment') out.push(c);
  return out;
}

interface Kept {
  readonly labels: readonly string[] | null;
  readonly scalar: boolean;
}
const UNKNOWN: Kept = { labels: null, scalar: false };
const SCALAR: Kept = { labels: [], scalar: true };

const sorted = (xs: readonly string[]): string[] => [...new Set(xs)].sort();
export const sameLabels = (a: readonly string[], b: readonly string[]): boolean =>
  JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

class Reader {
  private readonly s: string;

  constructor(s: string) {
    this.s = s;
  }

  private text(n: SyntaxNode): string {
    return this.s.slice(n.from, n.to);
  }

  private names(n: SyntaxNode | undefined): string[] {
    return n === undefined
      ? []
      : kids(n)
          .filter((c) => c.name === 'LabelName')
          .map((c) => this.text(c));
  }

  private args(n: SyntaxNode): SyntaxNode[] {
    const body = kids(n).find((c) => c.name === 'FunctionCallBody');
    return body === undefined ? [] : kids(body);
  }

  private literal(n: SyntaxNode | undefined): string | null {
    if (n?.name !== 'StringLiteral') return null;
    const t = this.text(n).slice(1, -1);
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(t) ? t : null;
  }

  kept(n: SyntaxNode | undefined): Kept {
    if (n === undefined) return UNKNOWN;
    const c = kids(n);
    switch (n.name) {
      case 'NumberDurationLiteral':
        return SCALAR;
      case 'ParenExpr':
        return this.kept(c[0]);
      case 'UnaryExpr':
        return this.kept(c[c.length - 1]);
      case 'AggregateExpr': {
        const op = c.find((x) => x.name === 'AggregateOp')?.firstChild?.name ?? '';
        const args = this.args(n);
        if (PICKS.has(op))
          return { labels: this.kept(args[args.length - 1]).labels, scalar: false };
        const mod = c.find((x) => x.name === 'AggregateModifier');
        const labels =
          mod === undefined ? [] : this.names(kids(mod).find((x) => x.name === 'GroupingLabels'));
        if (op === 'CountValues') {
          const l = this.literal(args[0]);
          return l === null ? UNKNOWN : { labels: [...labels, l], scalar: false };
        }
        if (mod === undefined) return { labels: [], scalar: false };
        return mod.firstChild?.name === 'By' ? { labels, scalar: false } : UNKNOWN;
      }
      case 'FunctionCall':
        return this.call(
          c.find((x) => x.name === 'FunctionIdentifier')?.firstChild?.name ?? '',
          this.args(n),
        );
      case 'BinaryExpr':
        return this.binary(c);
      default:
        return UNKNOWN;
    }
  }

  private call(f: string, args: readonly SyntaxNode[]): Kept {
    if (KEEPS_LABELS.test(f)) return { labels: this.kept(args[0]).labels, scalar: false };
    if (f === 'Time' || f === 'Pi' || f === 'Scalar') return SCALAR;
    if (f === 'Vector') return { labels: [], scalar: false };
    if (f === 'HistogramQuantile') {
      const l = this.kept(args[1]).labels;
      return { labels: l?.filter((x) => x !== 'le') ?? null, scalar: false };
    }
    if (f === 'LabelReplace' || f === 'LabelJoin') {
      const l = this.kept(args[0]).labels;
      const to = this.literal(args[1]);
      return { labels: l === null || to === null ? null : [...l, to], scalar: false };
    }
    return UNKNOWN;
  }

  private binary(c: readonly SyntaxNode[]): Kept {
    const l = this.kept(c[0]);
    const r = this.kept(c[c.length - 1]);
    if (l.scalar && r.scalar) return SCALAR;
    if (l.scalar) return { labels: r.labels, scalar: false };
    if (r.scalar) return { labels: l.labels, scalar: false };
    const op = c[1]?.name ?? '';
    if (op === 'And' || op === 'Unless') return { labels: l.labels, scalar: false };
    if (op === 'Or') {
      if (l.labels === null || r.labels === null) return UNKNOWN;
      return { labels: sorted([...l.labels, ...r.labels]), scalar: false };
    }
    const m = c.find((x) => x.name === 'MatchingModifierClause');
    const parts = m === undefined ? [] : kids(m);
    const groups = parts.filter((x) => x.name === 'GroupingLabels');
    const left = parts.some((x) => x.name === 'GroupLeft');
    const right = parts.some((x) => x.name === 'GroupRight');
    const many = left ? l.labels : right ? r.labels : null;
    if (left || right) {
      return {
        labels: many === null ? null : sorted([...many, ...this.names(groups[1])]),
        scalar: false,
      };
    }
    if (parts.some((x) => x.name === 'On')) return { labels: this.names(groups[0]), scalar: false };
    // One to one on all labels: both sides have the same ones.
    if (m === undefined) return { labels: l.labels ?? r.labels, scalar: false };
    const without = new Set(this.names(groups[0]));
    return { labels: l.labels?.filter((x) => !without.has(x)) ?? null, scalar: false };
  }
}

const NOTHING: PromShape = { labels: null, bare: false, scalar: false };

export function promShape(text: string): PromShape {
  const s = parseable(text);
  const tree = parser.parse(s);
  const errors: number[] = [];
  tree.iterate({
    enter: (n) => {
      if (n.type.isError) errors.push(n.from);
    },
  });
  if (errors.length > 0) return NOTHING;
  const root = kids(tree.topNode)[0];
  if (root === undefined) return NOTHING;
  const k = new Reader(s).kept(root);
  // An offset or a time is a modifier of the selector, wherever the parser puts it.
  const plain = blanked(s, scan(s, 'promql'))
    .replace(/\{\s*[^}]*\}/, ' ')
    .trim();
  const bare =
    root.name === 'VectorSelector' ||
    ((root.name === 'OffsetExpr' || root.name === 'StepInvariantExpr') &&
      !/[()]/.test(plain) &&
      kids(root)[0]?.name === 'VectorSelector');
  return { labels: k.labels, bare, scalar: k.scalar };
}

/**
 * The functions around offsets of a text, in order: `increase` for one in `increase(x{…}[$__rate_interval])`. One
 * pass, however many offsets.
 */
export function functionsAround(text: string, offsets: readonly number[]): string[] {
  const s = blanked(text, scan(text, 'promql'));
  const out: string[] = [];
  /** The open brackets; the name before a round one. */
  const open: (string | null)[] = [];
  let word = '';
  let ended = false;
  let next = 0;
  for (let i = 0; i <= s.length && next < offsets.length; i++) {
    while (next < offsets.length && (offsets[next] ?? 0) <= i) {
      out.push(open.findLast((f) => f !== null)?.toLowerCase() ?? '');
      next++;
    }
    const c = s.charAt(i);
    if (/[A-Za-z0-9_]/.test(c)) {
      word = ended ? c : word + c;
      ended = false;
    } else if (/\s/.test(c)) ended = true;
    else {
      if (c === '(') open.push(/^[A-Za-z_]/.test(word) ? word : '');
      else if (c === '[' || c === '{') open.push(null);
      else if (c === ')' || c === ']' || c === '}') open.pop();
      word = '';
      ended = false;
    }
  }
  return out;
}
