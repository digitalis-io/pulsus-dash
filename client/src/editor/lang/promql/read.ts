/**
 * A PromQL text as a tree of pieces, each with its place (T09 §4.9): what the lists and steps of the query page show, and
 * what an edit changes. The text is the only query; nothing here changes it. Whatever the reader has no name for is a
 * `Hand` piece, and what is inside it is still read.
 */
import type { SyntaxNode, Tree } from '@lezer/common';
import { parser } from '@prometheus-io/lezer-promql';
import type { Span } from '../change';
import { listOf, unquote } from '../strings';

export type { Span } from '../change';

export type MatchOp = '=' | '!=' | '=~' | '!~';

/** One condition of a selector, such as `x=~"a|b"`. */
export interface Matcher extends Span {
  readonly label: string;
  readonly labelAt: Span;
  readonly op: MatchOp;
  readonly opAt: Span;
  readonly valueAt: Span;
  /** What the string says; null when the database would refuse it. */
  readonly value: string | null;
  /** The plain values it lists; null for any other pattern, or with a variable. */
  readonly values: readonly string[] | null;
  /** It has a variable of a board in it, so nobody knows here what it stands for. */
  readonly variable: boolean;
}

/** Labels in brackets, such as `by (a, b)`. */
export interface Labels extends Span {
  readonly names: readonly string[];
  /** The places of the names. */
  readonly items: readonly Span[];
}

interface Base extends Span {
  /** With the brackets written round it. */
  readonly outer: Span;
  /** A variable of a board stands in its own part (`[$w]`, `by ($l)`): shown as written by hand. */
  readonly byHand: boolean;
}

export interface Selector extends Base {
  readonly kind: 'selector';
  /** Its place in `PromReading.selectors`. */
  readonly index: number;
  readonly metric: string | null;
  /** The name as written: bare, or the string in the curly brackets. */
  readonly nameAt: Span | null;
  /** Name and curly brackets, without a window, a shift or a moment. */
  readonly core: Span;
  readonly braces: Span | null;
  readonly matchers: readonly Matcher[];
  /** With its square brackets. */
  readonly window: Span | null;
  readonly offset: Span | null;
  readonly at: Span | null;
}

/** A function of the samples in a window: of a selector, or of anything (`(…)[1h:1m]`). */
export interface RangeFn extends Base {
  readonly kind: 'range';
  readonly fn: string;
  readonly nameAt: Span;
  readonly of: PromNode;
  readonly args: readonly PromNode[];
  /** The window as written, without brackets. */
  readonly window: Span;
  /** Of a subquery, from `[` on. */
  readonly sub: (Span & { readonly step: Span | null; readonly mods: Span | null }) | null;
}

export interface Aggregate extends Base {
  readonly kind: 'aggregate';
  readonly fn: string;
  readonly nameAt: Span;
  readonly grouping: (Labels & { readonly how: 'by' | 'without'; readonly after: boolean }) | null;
  readonly param: PromNode | null;
  readonly of: PromNode;
  /** The round brackets with what is added up. */
  readonly body: Span;
}

export interface Call extends Base {
  readonly kind: 'call';
  readonly fn: string;
  readonly nameAt: Span;
  readonly args: readonly PromNode[];
}

export interface Binary extends Base {
  readonly kind: 'binary';
  readonly fn: string;
  readonly nameAt: Span;
  readonly bool: Span | null;
  readonly match: (Labels & { readonly how: 'on' | 'ignoring' }) | null;
  /** `group_left` or `group_right`: the side that has many, and the labels brought over from the other. */
  readonly group:
    (Span & { readonly many: 'left' | 'right'; readonly labels: Labels | null }) | null;
  readonly left: PromNode;
  readonly right: PromNode;
}

/** A number or a text alone. */
export interface NumberNode extends Base {
  readonly kind: 'number';
  readonly text: string;
}

export interface Hand extends Base {
  readonly kind: 'hand';
  /** `minus`: a sign in front. `variable`: a variable of a board. */
  readonly why: 'minus' | 'variable' | 'other';
  readonly inner: readonly PromNode[];
}

export type PromNode = Selector | RangeFn | Aggregate | Call | Binary | NumberNode | Hand;

export type StepNode = Exclude<PromNode, NumberNode>;

/** What Functions shows as one step. A shift or a moment of a selector is a step too. */
export interface Step {
  readonly index: number;
  readonly what: 'piece' | 'offset' | 'at';
  readonly node: StepNode;
  /** The name of the function, the sign, `offset` or `@`; '' for a piece written by hand. */
  readonly fn: string;
  readonly byHand: boolean;
  /** Which sides of two-sided steps it stands in, from the outside in. */
  readonly sides: readonly ('left' | 'right')[];
}

export interface PromReading {
  readonly text: string;
  /** null: empty, or it doesn't parse. */
  readonly root: PromNode | null;
  readonly error: Span | null;
  /** The brackets that, written at the end, make it parse; null when that isn't all that is missing. */
  readonly closing: string | null;
  readonly selectors: readonly Selector[];
  readonly steps: readonly Step[];
  readonly comments: readonly Span[];
  /** Variables of a board outside strings. */
  readonly variables: readonly Span[];
  /** The syntax tree of the text, for the check of edits; a node of it is asked for its real one with `resolve`. */
  readonly top: SyntaxNode | null;
  readonly resolve: (n: SyntaxNode) => SyntaxNode;
  /** It parses, but has too many parts one in another to be taken apart: one piece, and its selectors aren't known. */
  readonly deep: boolean;
}

/** The functions that take a window. */
export const RANGE_FNS: ReadonlySet<string> = new Set(
  (
    'rate irate increase resets changes delta idelta deriv predict_linear absent_over_time avg_over_time min_over_time ' +
    'max_over_time sum_over_time count_over_time last_over_time present_over_time stddev_over_time stdvar_over_time ' +
    'quantile_over_time first_over_time mad_over_time ts_of_first_over_time ts_of_last_over_time ts_of_max_over_time ' +
    'ts_of_min_over_time double_exponential_smoothing integral'
  ).split(' '),
);
const WITH_PARAM = new Set([
  'topk',
  'bottomk',
  'quantile',
  'count_values',
  'limitk',
  'limit_ratio',
]);
/** The time macros, which the server fills in. */
const MACROS = new Set(['__interval', '__rate_interval', '__range', '__range_s', '__range_ms']);
/** Deeper than this nothing is taken apart. */
const DEEPEST = 200;

const VARIABLE = /\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*(?::\w+)?\})/;
const TOKENS =
  /"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?|`[^`]*`?|#[^\n]*|\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?::\w+)?\})/g;

/**
 * The text with a stand-in of equal length for each variable outside strings, since the grammar has none: a time for one
 * in square brackets or after `offset`, else a name, which reads as a piece written by hand.
 */
function standIn(text: string): { text: string; variables: Span[] } {
  if (!text.includes('$')) return { text, variables: [] };
  const variables: Span[] = [];
  const out = text.replace(TOKENS, (token, bare?: string, curly?: string, ...rest: unknown[]) => {
    const name = bare ?? curly;
    if (name === undefined) return token;
    const from = rest[0] as number;
    const macro = MACROS.has(name);
    if (!macro) variables.push({ from, to: from + token.length });
    if (macro && /_m?s$/.test(name)) return '1'.padStart(token.length, '0');
    return macro ||
      /(?:[[:]|\boffset|[[:][^\]"'`(]*-)\s*$/i.test(text.slice(Math.max(0, from - 40), from))
      ? '1m'.padStart(token.length, '0')
      : '_'.repeat(token.length);
  });
  return { text: out, variables };
}

const inside = (a: Span, b: Span) => a.from >= b.from && a.to <= b.to;

/** Brackets still open at the end, closed in turn; null when one closes that was never opened. */
function closers(text: string): string | null {
  const open: string[] = [];
  for (const [c] of text.matchAll(
    /"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?|`[^`]*`?|#[^\n]*|[()[\]{}]/g,
  )) {
    if (c === '(') open.push(')');
    else if (c === '[') open.push(']');
    else if (c === '{') open.push('}');
    else if (/^[)\]}]$/.test(c) && open.pop() !== c) return null;
  }
  return open.reverse().join('');
}

const isClosed = (token: string) => {
  const mark = token.charAt(0);
  if (token.length < 2 || !token.endsWith(mark)) return false;
  if (mark === '`') return true;
  return /^(?:\\[^]|[^\\])*$/.test(token.slice(1, -1));
};

const isBehind = (n: SyntaxNode) =>
  n.name === 'OffsetExpr' ||
  n.name === 'StepInvariantExpr' ||
  n.name === 'MatrixSelector' ||
  n.name === 'SubqueryExpr';
const isSigned = (n: SyntaxNode) => n.name === 'BinaryExpr' || n.name === 'UnaryExpr';

interface Parsed {
  /** The outermost expression. */
  readonly top: SyntaxNode | null;
  readonly error: Span | null;
  readonly comments: readonly Span[];
  readonly variables: readonly Span[];
  readonly deep: boolean;
  /** The node to take for one of the tree, see `operandsOf`. */
  readonly resolve: (n: SyntaxNode) => SyntaxNode;
}

/**
 * The grammar takes `a / b offset 1d` for `(a / b) offset 1d`, the database for `a / (b offset 1d)`, and the same with `@` and
 * windows. These are the operands that such a shift belongs to, with it.
 */
function operandsOf(tree: Tree): Span[] {
  const out: Span[] = [];
  tree.iterate({
    enter: ({ node }) => {
      if (!isBehind(node)) return true;
      let n: SyntaxNode | null = node;
      while (n !== null && isBehind(n)) n = n.getChild('Expr');
      if (n === null || !isSigned(n)) return true;
      while (n !== null && (isSigned(n) || isBehind(n))) n = n.getChildren('Expr').at(-1) ?? null;
      const from = n?.from ?? node.from;
      if (!out.some((s) => s.from <= from && node.to <= s.to)) out.push({ from, to: node.to });
      return true;
    },
  });
  return out;
}

const keyOf = (s: Span) => `${s.from}:${s.to}`;

/** The syntax tree of a text that has no errors and nothing before `from`, with shifts where they belong. */
function bind(text: string, tree: Tree, known: Map<string, SyntaxNode>, depth: number): Tree {
  const operands = operandsOf(tree);
  if (operands.length === 0 || depth > DEEPEST) return tree;
  let masked = text;
  for (const s of operands) {
    masked = masked.slice(0, s.from) + '_'.repeat(s.to - s.from) + masked.slice(s.to);
    // Behind as much space as stands before it, so that its places are those of the text.
    const alone = ' '.repeat(s.from) + text.slice(s.from, s.to);
    const top = bind(alone, parser.parse(alone), known, depth + 1).topNode.getChild('Expr');
    if (top !== null) known.set(keyOf(s), top);
  }
  return parser.parse(masked);
}

function parse(text: string): Parsed {
  const s = standIn(text);
  const tree = parser.parse(s.text);
  const comments: Span[] = [];
  let error: Span | null = null;
  let deep = false;
  let depth = 0;
  let shifts = 0;
  const c = tree.cursor();
  for (let more = true; more;) {
    if (error === null) {
      if (c.type.isError) {
        // What is missing at the end is marked on the last character.
        const from = Math.min(c.from, Math.max(0, text.trimEnd().length - 1));
        error = { from, to: Math.min(text.length, Math.max(c.to, from + 1)) };
      }
      if (c.name === 'StringLiteral' && !isClosed(text.slice(c.from, c.to)))
        error = { from: c.from, to: c.to };
    }
    if (c.name === 'LineComment') comments.push({ from: c.from, to: c.to });
    if (c.name === 'OffsetExpr' || c.name === 'StepInvariantExpr') shifts++;
    if (c.firstChild()) {
      if (++depth > 2 * DEEPEST) deep = true;
      continue;
    }
    while (!c.nextSibling()) {
      if (!c.parent()) {
        more = false;
        break;
      }
      depth--;
    }
  }
  deep ||= shifts > DEEPEST;
  const known = new Map<string, SyntaxNode>();
  const bound = error !== null || deep ? tree : bind(s.text, tree, known, 0);
  return {
    top: bound.topNode.getChild('Expr'),
    error,
    comments,
    variables: s.variables,
    deep,
    resolve: (n) => (n.name === 'VectorSelector' && known.get(keyOf(n))) || n,
  };
}

/** Whether an expression is `x[5m]` or `(…)[1h:]`, also with a shift or a moment behind it. */
function hasWindow(e: SyntaxNode): boolean {
  let n: SyntaxNode | null = e;
  while (
    n !== null &&
    (n.name === 'OffsetExpr' || n.name === 'StepInvariantExpr' || n.name === 'ParenExpr')
  )
    n = n.getChild('Expr');
  return n?.name === 'MatrixSelector' || n?.name === 'SubqueryExpr';
}

type Subquery = Pick<RangeFn, 'of' | 'window' | 'sub'>;

class Reader {
  readonly selectors: Selector[] = [];
  readonly #text: string;
  readonly #parsed: Parsed;

  constructor(text: string, parsed: Parsed) {
    this.#text = text;
    this.#parsed = parsed;
  }

  #slice(s: Span): string {
    return this.#text.slice(s.from, s.to);
  }

  /** The place of the character `c` from `from` on, comments passed over. */
  #find(c: string, from: number): number {
    for (let i = from; ; i++) {
      const comment = this.#parsed.comments.find((k) => k.from <= i && i < k.to);
      if (comment !== undefined) i = comment.to;
      if (i >= this.#text.length || this.#text[i] === c) return i;
    }
  }

  #hasVariable(s: Span | null): boolean {
    return s !== null && this.#parsed.variables.some((v) => inside(v, s));
  }

  /** Whether a variable stands in `s` outside all of `children`. */
  #byHand(s: Span, children: readonly PromNode[]): boolean {
    return this.#parsed.variables.some(
      (v) => inside(v, s) && !children.some((c) => inside(v, c.outer)),
    );
  }

  node(found: SyntaxNode, outer: Span = { from: found.from, to: found.to }): PromNode {
    const n = this.#parsed.resolve(found);
    switch (n.name) {
      case 'ParenExpr': {
        const inner = n.getChild('Expr');
        return inner === null ? this.#hand(n, outer, 'other') : this.node(inner, outer);
      }
      case 'VectorSelector':
      case 'MatrixSelector':
      case 'OffsetExpr':
      case 'StepInvariantExpr':
        return this.#selector(n, outer) ?? this.#hand(n, outer, 'other');
      case 'NumberDurationLiteral':
      case 'StringLiteral':
        return {
          kind: 'number',
          from: n.from,
          to: n.to,
          outer,
          byHand: false,
          text: this.#slice(n),
        };
      case 'AggregateExpr':
        return this.#aggregate(n, outer) ?? this.#hand(n, outer, 'other');
      case 'FunctionCall':
        return this.#call(n, outer);
      case 'BinaryExpr':
        return this.#binary(n, outer) ?? this.#hand(n, outer, 'other');
      default:
        return this.#hand(n, outer, n.name === 'UnaryExpr' ? 'minus' : 'other');
    }
  }

  /** The expressions directly under a node that is taken apart no further. */
  #hand(n: SyntaxNode, outer: Span, why: Hand['why']): Hand {
    const inner: PromNode[] = [];
    const walk = (p: SyntaxNode) => {
      for (let c = p.firstChild; c !== null; c = c.nextSibling) {
        if (c.type.is('Expr')) inner.push(this.node(c));
        else walk(c);
      }
    };
    walk(n);
    const byHand = why !== 'minus' || this.#byHand(n, inner);
    return { kind: 'hand', from: n.from, to: n.to, outer, byHand, why, inner };
  }

  #labels(n: SyntaxNode): Labels {
    const items = [...n.getChildren('LabelName'), ...n.getChildren('QuotedLabelName')]
      .map((c) => ({ from: c.from, to: c.to }))
      .sort((a, b) => a.from - b.from);
    const names = items.map((s) => {
      const t = this.#slice(s);
      return /^["'`]/.test(t) ? (unquote(t) ?? t) : t;
    });
    return { from: n.from, to: n.to, items, names };
  }

  #selector(n: SyntaxNode, outer: Span): PromNode | null {
    let offset: Span | null = null;
    let at: Span | null = null;
    let window: Span | null = null;
    let v: SyntaxNode = n;
    for (; v.name !== 'VectorSelector';) {
      const inner = v.getChild('Expr');
      if (inner === null || window !== null) return null;
      if (v.name === 'OffsetExpr' && offset === null)
        offset = { from: v.getChild('Offset')?.from ?? inner.to, to: v.to };
      else if (v.name === 'StepInvariantExpr' && at === null)
        at = { from: v.getChild('At')?.from ?? inner.to, to: v.to };
      else if (v.name === 'MatrixSelector') window = { from: this.#find('[', inner.to), to: v.to };
      else return null;
      v = inner;
    }
    const id = v.getChild('Identifier');
    const braces = v.getChild('LabelMatchers');
    let nameAt: Span | null = id === null ? null : { from: id.from, to: id.to };
    let metric = id === null ? null : this.#slice(id);
    const variable = this.#hasVariable(nameAt);
    // A variable alone may be a number (`topk($n, x)`) as well as a metric.
    if (variable && v === n && braces === null) {
      return {
        kind: 'hand',
        from: n.from,
        to: n.to,
        outer,
        byHand: true,
        why: 'variable',
        inner: [],
      };
    }
    const matchers: Matcher[] = [];
    for (let c = braces?.firstChild ?? null; c !== null; c = c.nextSibling) {
      if (c.name === 'QuotedLabelName') {
        nameAt = { from: c.from, to: c.to };
        metric = unquote(this.#slice(c));
      } else if (c.name === 'UnquotedLabelMatcher' || c.name === 'QuotedLabelMatcher') {
        const m = this.#matcher(c);
        if (m === null) continue;
        matchers.push(m);
        if (m.label === '__name__' && m.op === '=' && metric === null && !m.variable) {
          metric = m.value;
          nameAt = m.valueAt;
        }
      }
    }
    const s: Selector = {
      kind: 'selector',
      from: n.from,
      to: n.to,
      outer,
      byHand: variable,
      index: this.selectors.length,
      metric: variable ? null : metric,
      nameAt,
      core: { from: v.from, to: v.to },
      braces: braces === null ? null : { from: braces.from, to: braces.to },
      matchers,
      window,
      offset,
      at,
    };
    this.selectors.push(s);
    return s;
  }

  #matcher(n: SyntaxNode): Matcher | null {
    const label = n.getChild('LabelName') ?? n.getChild('QuotedLabelName');
    const op = n.getChild('MatchOp');
    const string = n.getChild('StringLiteral');
    if (label === null || op === null || string === null) return null;
    const name = this.#slice(label);
    const token = this.#slice(string);
    const value = unquote(token);
    const variable = VARIABLE.test(token);
    const sign = this.#slice(op) as MatchOp;
    return {
      from: n.from,
      to: n.to,
      label: label.name === 'LabelName' ? name : (unquote(name) ?? name),
      labelAt: { from: label.from, to: label.to },
      op: sign,
      opAt: { from: op.from, to: op.to },
      valueAt: { from: string.from, to: string.to },
      value,
      values:
        variable || value === null ? null : sign === '=' || sign === '!=' ? [value] : listOf(value),
      variable,
    };
  }

  #aggregate(n: SyntaxNode, outer: Span): Aggregate | null {
    const op = n.getChild('AggregateOp');
    const body = n.getChild('FunctionCallBody');
    const mod = n.getChild('AggregateModifier');
    if (op === null || body === null) return null;
    const fn = this.#slice(op).toLowerCase();
    const args = body.getChildren('Expr');
    if (args.length !== (WITH_PARAM.has(fn) ? 2 : 1)) return null;
    const list = mod?.getChild('GroupingLabels') ?? null;
    const kids = args.map((a) => this.node(a));
    const of = kids.at(-1);
    if (of === undefined) return null;
    return {
      kind: 'aggregate',
      from: n.from,
      to: n.to,
      outer,
      byHand: this.#byHand(n, kids) || kids.some((k) => k !== of && k.byHand),
      fn,
      nameAt: { from: op.from, to: op.to },
      grouping:
        mod === null || list === null
          ? null
          : {
              ...this.#labels(list),
              from: mod.from,
              to: mod.to,
              how: mod.getChild('By') === null ? 'without' : 'by',
              after: mod.from > body.from,
            },
      param: kids.length > 1 ? (kids[0] ?? null) : null,
      of,
      body: { from: body.from, to: body.to },
    };
  }

  #call(n: SyntaxNode, outer: Span): PromNode {
    const id = n.getChild('FunctionIdentifier');
    const body = n.getChild('FunctionCallBody');
    if (id === null || body === null) return this.#hand(n, outer, 'other');
    const fn = this.#slice(id);
    const base = { from: n.from, to: n.to, outer, fn, nameAt: { from: id.from, to: id.to } };
    const exprs = body.getChildren('Expr');
    if (!RANGE_FNS.has(fn)) {
      const args = exprs.map((e) => this.node(e));
      const hand = args.some((a) => a.kind === 'hand' && a.why === 'variable');
      return { kind: 'call', ...base, args, byHand: hand || this.#byHand(n, args) };
    }
    if (!exprs.some((e) => hasWindow(this.#parsed.resolve(e))))
      return this.#hand(n, outer, 'other');
    const args: PromNode[] = [];
    let range: Omit<RangeFn, 'args' | 'byHand' | keyof typeof base | 'kind'> | null = null;
    for (const e of exprs) {
      const sub: Subquery | null = range === null ? this.#subquery(e) : null;
      if (sub !== null) {
        range = sub;
        args.push(sub.of);
        continue;
      }
      const a = this.node(e);
      if (range === null && a.kind === 'selector' && a.window !== null) {
        range = { of: a, window: { from: a.window.from + 1, to: a.window.to - 1 }, sub: null };
      }
      args.push(a);
    }
    if (range === null) {
      return {
        kind: 'hand',
        from: n.from,
        to: n.to,
        outer,
        byHand: true,
        why: 'other',
        inner: args,
      };
    }
    const byHand =
      this.#byHand(n, args) ||
      this.#hasVariable(range.window) ||
      args.some((a) => a.kind === 'hand' && a.why === 'variable');
    return { kind: 'range', ...base, ...range, args, byHand };
  }

  /** `(…)[1h:1m]`, also with a shift or a moment behind it. */
  #subquery(found: SyntaxNode): Subquery | null {
    const e = this.#parsed.resolve(found);
    let s: SyntaxNode | null = e;
    while (s !== null && (s.name === 'OffsetExpr' || s.name === 'StepInvariantExpr'))
      s = s.getChild('Expr');
    const inner = s?.getChild('Expr') ?? null;
    if (s?.name !== 'SubqueryExpr' || inner === null) return null;
    const [window, step] = s.getChildren('DurationExpr');
    if (window === undefined) return null;
    return {
      of: this.node(inner),
      window: { from: window.from, to: window.to },
      sub: {
        from: this.#find('[', inner.to),
        to: s.to,
        step: step === undefined ? null : { from: step.from, to: step.to },
        mods: s.to === e.to ? null : { from: s.to, to: e.to },
      },
    };
  }

  #binary(n: SyntaxNode, outer: Span): Binary | null {
    const sides = n.getChildren('Expr');
    const [l, r] = sides;
    if (l === undefined || r === undefined) return null;
    let sign: SyntaxNode | null = l.nextSibling;
    while (sign?.name === 'LineComment') sign = sign.nextSibling;
    if (sign === null) return null;
    const bool = n.getChild('BoolModifier');
    const clause = n.getChild('MatchingModifierClause');
    const lists = clause?.getChildren('GroupingLabels') ?? [];
    const how = clause?.getChild('On') ?? clause?.getChild('Ignoring') ?? null;
    const many = clause?.getChild('GroupLeft') ?? clause?.getChild('GroupRight') ?? null;
    const [first, second] = lists;
    const left = this.node(l);
    const right = this.node(r);
    return {
      kind: 'binary',
      from: n.from,
      to: n.to,
      outer,
      byHand: this.#byHand(n, [left, right]),
      fn: this.#slice(sign).toLowerCase(),
      nameAt: { from: sign.from, to: sign.to },
      bool: bool === null ? null : { from: bool.from, to: bool.to },
      match:
        how === null || first === undefined
          ? null
          : {
              ...this.#labels(first),
              from: how.from,
              to: first.to,
              how: how.name === 'On' ? 'on' : 'ignoring',
            },
      group:
        many === null
          ? null
          : {
              from: many.from,
              to: second?.to ?? many.to,
              many: many.name === 'GroupLeft' ? 'left' : 'right',
              labels: second === undefined ? null : this.#labels(second),
            },
      left,
      right,
    };
  }
}

/** The pieces directly inside a piece, in the order of the text. */
export function childrenOf(n: PromNode): readonly PromNode[] {
  switch (n.kind) {
    case 'selector':
    case 'number':
      return [];
    case 'range':
    case 'call':
      return n.args;
    case 'aggregate':
      return n.param === null ? [n.of] : [n.param, n.of];
    case 'binary':
      return [n.left, n.right];
    case 'hand':
      return n.inner;
  }
}

/** Functions that make one number, not series. */
const NUMBER_FNS = new Set(['time', 'pi', 'scalar']);

/** Whether a piece is one number or a text, so that it has no labels. */
export function isNumber(n: PromNode): boolean {
  switch (n.kind) {
    case 'number':
      return true;
    case 'call':
      return NUMBER_FNS.has(n.fn);
    case 'binary':
      return isNumber(n.left) && isNumber(n.right);
    case 'hand':
      return n.why === 'minus' && n.inner.every(isNumber);
    default:
      return false;
  }
}

/** A number as somebody wrote it, with its sign; no text. */
export function isWritten(n: PromNode): boolean {
  if (n.kind === 'number') return !/^["'`]/.test(n.text);
  if (n.kind !== 'hand' || n.why !== 'minus') return false;
  const [of] = n.inner;
  return of?.kind === 'number' && of.from === n.from + 1;
}

/** The steps from the inside out; of two sides: left, right, the sign. */
function stepsOf(root: PromNode, variables: readonly Span[]): Step[] {
  const out: Step[] = [];
  const add = (
    what: Step['what'],
    node: StepNode,
    fn: string,
    byHand: boolean,
    sides: Step['sides'],
  ) => out.push({ index: out.length, what, node, fn, byHand, sides });
  const hand = (s: Span) => variables.some((v) => inside(v, s));
  const walk = (n: PromNode, sides: Step['sides']): void => {
    // A variable inside a step makes that step one written by hand.
    if (n.kind === 'number' || (n.kind === 'hand' && n.why === 'variable' && n !== root)) return;
    // Nor is the sign of a number a step.
    if (n !== root && isWritten(n)) return;
    if (n.kind === 'binary' && !isNumber(n.left) && !isNumber(n.right)) {
      walk(n.left, [...sides, 'left']);
      walk(n.right, [...sides, 'right']);
    } else for (const c of childrenOf(n)) walk(c, sides);
    if (n.kind !== 'selector') {
      // `time()` beside a sign is a part of that step.
      if (n.kind === 'call' && n !== root && n.args.length === 0) return;
      add('piece', n, n.kind === 'hand' ? '' : n.fn, n.byHand, sides);
      return;
    }
    if (n.offset !== null) add('offset', n, 'offset', hand(n.offset), sides);
    if (n.at !== null) add('at', n, '@', hand(n.at), sides);
  };
  walk(root, []);
  return out;
}

/** The pieces of a query. It never throws. */
export function readProm(text: string): PromReading {
  const parsed = parse(text);
  const { top, error, comments, variables, resolve } = parsed;
  const base = { text, comments, variables, top, resolve, deep: parsed.deep };
  if (error !== null || top === null) {
    let rest = '';
    let at = 0;
    for (const c of comments) {
      rest += text.slice(at, c.from);
      at = c.to;
    }
    const blank = error === null || (rest + text.slice(at)).trim() === '';
    const more = blank ? '' : (closers(text) ?? '');
    // Reading a text with very many open brackets takes long, and nobody wants them closed.
    const closes = more !== '' && more.length < 50 && parse(text + more).error === null;
    const closing = closes ? more : null;
    return { ...base, root: null, error: blank ? null : error, closing, selectors: [], steps: [] };
  }
  const outer = { from: top.from, to: top.to };
  if (parsed.deep) {
    const root: Hand = { kind: 'hand', ...outer, outer, byHand: true, why: 'other', inner: [] };
    return {
      ...base,
      root,
      error,
      closing: null,
      selectors: [],
      steps: stepsOf(root, parsed.variables),
    };
  }
  const reader = new Reader(text, parsed);
  const root = reader.node(top);
  return {
    ...base,
    root,
    error,
    closing: null,
    selectors: reader.selectors,
    steps: stepsOf(root, parsed.variables),
  };
}
