/**
 * What a silence covers, as the forms choose it (ADR-0098): an alert must fit every part, and one entry of a part. An empty
 * scope is nothing here and is never sent; "all alerts" is said by itself.
 */
import type { SilenceRef, SilenceScope } from '../../api/silences';

type Condition = NonNullable<SilenceScope['conditions']>[number];
export type Op = Condition['op'];
/** What is chosen from: rules, folders, boards, or the values of a label. */
export type Source =
  | { readonly kind: 'rule' | 'folder' | 'board' }
  | { readonly kind: 'label'; readonly label: string };

const PART = { rule: 'rules', folder: 'folders', board: 'boards' } as const;
export const ALL: SilenceScope = { everything: true };

export const isEmpty = (s: SilenceScope): boolean =>
  s.everything !== true &&
  [s.alerts, s.rules, s.folders, s.boards, s.conditions].every((x) => (x?.length ?? 0) === 0);

/** Without parts that have no entry: the server refuses those. */
function tidy(s: SilenceScope): SilenceScope {
  return Object.fromEntries(
    Object.entries(s).filter(([, v]) => v === true || (Array.isArray(v) && v.length > 0)),
  );
}

/** Choosing anything takes "all alerts" back. */
const partsOf = (s: SilenceScope): SilenceScope => (s.everything === true ? {} : s);

const flip = (list: readonly string[], v: string): string[] =>
  list.includes(v) ? list.filter((x) => x !== v) : [...list, v];

/** The condition that ticks of a label's values change: `is`, or `isNot` once it was turned. */
const ticked = (s: SilenceScope, label: string): Condition | undefined =>
  s.conditions?.find((c) => c.label === label && c.op !== 'startsWith');

export function isChosen(s: SilenceScope, from: Source, value: string): boolean {
  if (from.kind === 'label') return ticked(s, from.label)?.values.includes(value) === true;
  return s[PART[from.kind]]?.includes(value) === true;
}

/** Whether it is chosen as what the silence does not cover. */
export const isLeftOut = (s: SilenceScope, from: Source, value: string): boolean =>
  from.kind === 'label' && ticked(s, from.label)?.op === 'isNot' && isChosen(s, from, value);

/** Whether anything of a source is chosen. */
export function hasAny(s: SilenceScope, from: Source): boolean {
  if (from.kind === 'label') return s.conditions?.some((c) => c.label === from.label) === true;
  return (s[PART[from.kind]]?.length ?? 0) > 0;
}

/** Chooses an entry, or takes it back. */
export function choose(s: SilenceScope, from: Source, value: string): SilenceScope {
  const rest = partsOf(s);
  if (from.kind !== 'label') {
    const part = PART[from.kind];
    return tidy({ ...rest, [part]: flip(rest[part] ?? [], value) });
  }
  const { label } = from;
  const old = ticked(rest, label);
  const all = rest.conditions ?? [];
  if (old === undefined) {
    return { ...rest, conditions: [...all, { label, op: 'is', values: [value] }] };
  }
  const values = flip(old.values, value);
  return tidy({
    ...rest,
    conditions: all.flatMap((c) =>
      c !== old ? [c] : values.length === 0 ? [] : [{ ...c, values }],
    ),
  });
}

/** All values of a label that start with a text. */
export function chooseStart(s: SilenceScope, label: string, start: string): SilenceScope {
  const rest = partsOf(s);
  const others = (rest.conditions ?? []).filter(
    (c) => !(c.label === label && c.op === 'startsWith'),
  );
  return { ...rest, conditions: [...others, { label, op: 'startsWith', values: [start] }] };
}

/** One thing that a scope says. */
export interface Token {
  /** Its place in the scope, for `removeToken` and `turn`. */
  readonly at: 'everything' | 'alerts' | 'rules' | 'folders' | 'boards' | number;
  readonly kind: 'all' | 'alert' | 'rule' | 'folder' | 'board' | 'label';
  /** The label's name, or the rule of an alert. */
  readonly name?: string;
  readonly op?: Op;
  /** Null: a thing that is gone, not in Shared, or not to be read. */
  readonly values: readonly (string | null)[];
}

/** The titles of what a scope names, by `kind uid`. */
export type Names = ReadonlyMap<string, string>;
export const namesOf = (refs: readonly SilenceRef[]): Names =>
  new Map(
    refs.flatMap((r) =>
      r.kind === 'alert' || r.missing === true || r.title === undefined
        ? []
        : [[`${r.kind} ${r.uid}`, r.title] as const],
    ),
  );

/** The labels of an alert in one text, those that tell most last. */
export const labelsText = (labels: Readonly<Record<string, string>> | undefined): string =>
  Object.keys(labels ?? {})
    .sort()
    .map((n) => labels?.[n] ?? '')
    .join('  ');

export function tokensOf(s: SilenceScope, refs: readonly SilenceRef[], names: Names): Token[] {
  const out: Token[] = [];
  if (s.everything === true) out.push({ at: 'everything', kind: 'all', values: [] });
  const alerts = s.alerts ?? [];
  if (alerts.length > 0) {
    const found = alerts.map((a) =>
      refs.find((r) => r.kind === 'alert' && r.uid === a.rule && r.instance === a.instance),
    );
    const titles = new Set(found.map((r) => r?.title));
    const [title] = [...titles];
    // Of one rule its title stands once.
    const isOne = titles.size === 1 && title !== undefined;
    out.push({
      at: 'alerts',
      kind: 'alert',
      ...(isOne ? { name: title } : {}),
      values: found.map((r) =>
        r === undefined || r.missing === true
          ? null
          : [isOne ? '' : r.title, labelsText(r.labels)].filter((x) => x !== '').join('  '),
      ),
    });
  }
  for (const kind of ['rule', 'folder', 'board'] as const) {
    const uids = s[PART[kind]] ?? [];
    if (uids.length === 0) continue;
    out.push({
      at: PART[kind],
      kind,
      values: uids.map((u) => names.get(`${kind} ${u}`) ?? null),
    });
  }
  s.conditions?.forEach((c, i) => {
    out.push({ at: i, kind: 'label', name: c.label, op: c.op, values: c.values });
  });
  return out;
}

export function removeToken(s: SilenceScope, at: Token['at']): SilenceScope {
  if (typeof at === 'number') {
    return tidy({ ...s, conditions: s.conditions?.filter((_, i) => i !== at) ?? [] });
  }
  return tidy(Object.fromEntries(Object.entries(s).filter(([k]) => k !== at)));
}

/** `is` to `isNot` and back. */
export const turn = (s: SilenceScope, at: number): SilenceScope => ({
  ...s,
  conditions: (s.conditions ?? []).map((c, i) =>
    i === at && c.op !== 'startsWith' ? { ...c, op: c.op === 'is' ? 'isNot' : 'is' } : c,
  ),
});

/* ---- From an alert: what is ticked of it ---- */

/** An alert that is silenced, or its rule when there is no `instance`. */
export interface Target {
  readonly rule: { readonly uid: string; readonly title: string };
  readonly instance?: string;
  readonly labels: Readonly<Record<string, string>>;
}

/** The line of the rule among the ticks, which no label is called. */
export const RULE_LINE = '';
/** The line of an alert that has no labels: while it is ticked it is this alert, not all of its rule. */
export const SELF_LINE = '=';

/** The lines of an alert: its rule, then its labels by name. */
export function linesOf(t: Target): string[] {
  const names = Object.keys(t.labels)
    .filter((n) => t.labels[n] !== '')
    .sort();
  if (t.instance === undefined) return [RULE_LINE];
  return [RULE_LINE, ...(names.length === 0 ? [SELF_LINE] : names)];
}

/**
 * With every line ticked it is this very alert; with fewer, all that are alike in those that are left. No line is every alert,
 * which the server asks to confirm.
 */
export function scopeOfTicks(t: Target, ticks: ReadonlySet<string>): SilenceScope {
  const lines = linesOf(t);
  const isThis = ticks.has(SELF_LINE) || lines.every((l) => ticks.has(l));
  if (t.instance !== undefined && isThis) {
    return { alerts: [{ rule: t.rule.uid, instance: t.instance }] };
  }
  const conditions = lines
    .filter((l) => l !== RULE_LINE && ticks.has(l))
    .map((label) => ({ label, op: 'is' as const, values: [t.labels[label] ?? ''] }));
  const scope = tidy({
    ...(ticks.has(RULE_LINE) ? { rules: [t.rule.uid] } : {}),
    conditions,
  });
  return isEmpty(scope) ? ALL : scope;
}
