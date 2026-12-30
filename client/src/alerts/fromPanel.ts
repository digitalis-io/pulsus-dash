/**
 * Alerts from a board panel (#527 §3.3; ALR-089, ALR-090, T16-031): pure. A rule made on a panel is
 * a draft of every panel ref at the panel's run step (`planStepMs`, at least 1 s), the board
 * variables as the panel sends them (T16-034: a value, values, or All as `[]` with its regex in
 * `varAll`), the board's label filters, and a threshold on the default ref (the first expression,
 * else the first data query) or on the inspected series' ref. Its save keeps only the closure of
 * the condition's ref and links the panel at the board version it was made from, with the panel's
 * query hash (T16-032). Promotion makes one such rule per display threshold step.
 */
import type { DataPanelSpec, VarValue } from '../api/types';
import type { ShownState } from '../boards/boardRunContext';
import { displayedSource } from '../boards/mergeRuns';
import type { PanelOutcome } from '../boards/panelRun';
import { settingTexts, stepLimits } from '../boards/minStep';
import {
  panelQueries,
  panelTexts,
  primaryQuery,
  savedRunTexts,
  type QueryRef,
} from '../boards/panelQueries';
import { refRuns } from '../boards/refRuns';
import { EVERY_VALUE } from '../boards/resolveVariables';
import { cutText, shownTitle } from '../boards/shownTitle';
import { MAX_TITLE } from '../boards/spec';
import { listedCause } from '../boards/variableBlock';
import { referencedVariables } from '../boards/variableRefs';
import { wideInPanel, wideNames, wideUsesLoader } from '../boards/wideLoader';
import {
  specFromDraft,
  type DraftKeep,
  type DraftQuery,
  type RuleDraft,
  type Severity,
} from './draft';
import { stepsInForce } from '../vis/thresholds';
import { closure, queryHash } from './links/hash';
import type { AlertSeed } from './seed';
import type { AlertRuleSpec } from './spec';
import type { TypedText } from './typedText';

/** Why Add alert is refused (§3.6 `alerts.panel.block.*`). */
export type AddAlertBlock = 'unsaved' | 'logs' | 'variables' | 'tooMany' | 'noValues' | 'pattern';

/** A variable of the panel's queries whose All is its listed values (`listedAll.ts`, #888 A3f). */
export interface ListedAll {
  readonly name: string;
  readonly label: string;
  /** The values listed now; null: too many for a rule to hold. */
  readonly values: readonly string[] | null;
  /** The rule watches every value of the label, new ones too: each use in the panel's queries allows it. */
  readonly every: boolean;
}

/** The panel an alert is made from, as the board shows it now. */
export interface PanelSource {
  readonly board: { readonly uid: string; readonly title: string; readonly version: number };
  /** The saved panel (`savedPanel`), titled as shown (`shownPanel`): the link's queries and hash are its. */
  readonly panel: DataPanelSpec;
  /** The panel's run step; null before a run (the rule then plans at its interval). */
  readonly stepMs: number | null;
  /** The ready variables' values, as the panel sends them. */
  readonly vars: ReadonlyMap<string, VarValue>;
  /** The variables whose All is its listed values; absent: none. */
  readonly listed?: readonly ListedAll[];
  /** The texts that its queries use (`typedText.ts`), which the rule keeps; absent: none. */
  readonly texts?: readonly TypedText[];
  /** The board's label filters. */
  readonly filters: readonly { readonly label: string; readonly value: string }[];
  /** The board is in Personal (#879): the rule takes the panel's queries and stands alone. */
  readonly unlinked?: boolean;
}

/**
 * `panel` titled as the board shows it now (#888 A3c): its alert windows, and the rules made in them, are called
 * by that, whatever is picked later.
 */
export function shownPanel(
  panel: DataPanelSpec,
  states: ReadonlyMap<string, ShownState>,
): DataPanelSpec {
  const title = shownTitle(panel.title, states);
  return title === panel.title ? panel : { ...panel, title };
}

/** A display threshold step offered for promotion. */
export interface PromoteRow {
  readonly value: number;
  readonly state: 'watch' | 'degraded' | 'failing';
  readonly label: string;
  readonly direction: 'above' | 'below';
  /** Checked by default unless the step is Watch. */
  readonly checked: boolean;
}

/** The lowest step a rule plans at (T16-031). */
export const MIN_PLAN_STEP_MS = 1000;

/**
 * Why Add alert is refused for `panel`, or null: the panel differs from the saved board (`saved`
 * null), it is a log list, a variable of its queries is not ready, or one that its title shows still loads
 * (`states`): the rule keeps the title it is made with. A listed All that is too long for a rule is refused
 * where a use doesn't allow every value of the label, as the panel itself is; so is a text that isn't sent.
 */
export function addAlertBlock(
  panel: DataPanelSpec,
  saved: DataPanelSpec | null,
  vars: ReadonlyMap<string, VarValue>,
  states: ReadonlyMap<string, ShownState>,
): AddAlertBlock | null {
  if (saved === null) return 'unsaved';
  if (panel.vis.kind === 'logs' && primaryQuery(panel).lang === 'logql') return 'logs';
  // The variables of its minimum step and data intervals too (ADR-0092): the rule is planned with them.
  const names = panelTexts(panel).flatMap(referencedVariables);
  // A listed All without a value or too long, also behind a variable that waits for it; else wait.
  const missing = names.filter((n) => !vars.has(n)).map((n) => listedCause(n, states)?.why);
  if (missing.includes(undefined) || missing.includes('newer')) return 'variables';
  if (missing.includes('pattern')) return 'pattern';
  const inTitle = referencedVariables(panel.title).map((n) => states.get(n));
  if (inTitle.some((s) => s?.kind === 'loading' && s.selection === undefined)) return 'variables';
  const refs = refRuns(panel, savedRunTexts(panel));
  const settings = settingTexts(panel).join('\n');
  for (const n of wideNames(refs, settings, states)) {
    const check = wideUsesLoader.loaded();
    // The panel loads it: until then it shows Loading.
    if (check === null) return 'variables';
    if (!wideInPanel(check, refs, settings, n)) return 'tooMany';
  }
  if (missing.includes('tooLong')) return 'tooMany';
  return missing.length > 0 ? 'noValues' : null;
}

/** The condition's default ref: the panel's first expression, else its first data query. */
export function defaultConditionRef(panel: DataPanelSpec): QueryRef {
  const qs = panelQueries(panel);
  return (qs.find((q) => q.lang === 'expression') ?? qs[0])?.ref ?? 'A';
}

/** `v` rounded away from the threshold's side (`up` or down) to two significant digits. */
function roundOut(v: number, up: boolean): number {
  if (v === 0) return 0;
  const scale = 10 ** (Math.floor(Math.log10(Math.abs(v))) - 1);
  const n = up ? Math.ceil(v / scale - 1e-9) : Math.floor(v / scale + 1e-9);
  return Number((n * scale).toPrecision(12));
}

/**
 * A threshold over `values`: above, their maximum rounded up to two significant digits; below,
 * their minimum rounded down. Null without a finite value.
 */
export function suggestThreshold(values: readonly number[], op: 'above' | 'below'): number | null {
  let best: number | null = null;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (best === null || (op === 'above' ? v > best : v < best)) best = v;
  }
  return best === null ? null : roundOut(best, op === 'above');
}

/**
 * The visible values of the displayed series whose source is `ref` (and, with `key`, of that
 * displayed series only): what a threshold is suggested over.
 */
export function visibleValues(outcome: PanelOutcome | null, ref: QueryRef, key?: string): number[] {
  if (outcome === null || outcome.result.kind !== 'series') return [];
  const out: number[] = [];
  for (const s of outcome.result.series) {
    if (key !== undefined && s.key !== key) continue;
    if (displayedSource(outcome, s.key).ref !== ref) continue;
    for (const v of s.values) if (Number.isFinite(v)) out.push(v);
  }
  return out;
}

/**
 * The board variables `texts` reference, as the rule stores them (T16-034): a value as `[v]`,
 * values as they are, All as `[]` with its regex in `varAll`. A listed All is as `listed` says: every value
 * of the label, or the values. Variables not ready are left out (`addAlertBlock` refuses them first).
 */
export function ruleVarsOf(
  texts: readonly string[],
  vars: ReadonlyMap<string, VarValue>,
  listed: readonly ListedAll[] = [],
): Pick<AlertRuleSpec, 'vars' | 'varAll'> {
  const out: Record<string, readonly string[]> = {};
  const all: Record<string, string> = {};
  for (const text of texts) {
    for (const name of referencedVariables(text)) {
      const l = listed.find((x) => x.name === name);
      const v: VarValue | undefined =
        l === undefined
          ? vars.get(name)
          : l.every
            ? { all: EVERY_VALUE }
            : l.values === null
              ? undefined
              : { values: l.values };
      if (v === undefined || name in out) continue;
      if (typeof v === 'string') out[name] = [v];
      else if ('values' in v) out[name] = [...v.values];
      else {
        out[name] = [];
        all[name] = v.all;
      }
    }
  }
  return {
    ...(Object.keys(out).length === 0 ? {} : { vars: out }),
    ...(Object.keys(all).length === 0 ? {} : { varAll: all }),
  };
}

/** `keep` with the rule's variable of `l` bound to every value of the label, or to the values listed now. */
export function bindListed(keep: DraftKeep, l: ListedAll, every: boolean): DraftKeep {
  const all = Object.entries(keep.varAll ?? {}).filter(([n]) => n !== l.name);
  if (every) all.push([l.name, EVERY_VALUE]);
  const rest = Object.fromEntries(Object.entries(keep).filter(([k]) => k !== 'varAll')) as Omit<
    DraftKeep,
    'varAll'
  >;
  return {
    ...rest,
    vars: { ...keep.vars, [l.name]: every ? [] : [...(l.values ?? [])] },
    ...(all.length === 0 ? {} : { varAll: Object.fromEntries(all) }),
  };
}

/** The panel's title, else its id: a rule's title is never empty. */
const titleOf = (p: DataPanelSpec): string => (p.title === '' ? p.id : p.title);

/**
 * The draft of a rule made on the panel (§3.3): `base` (a new rule's defaults) with every panel
 * ref at `max(1000, stepMs)` with the panel's rate windows (`scrapeMs`, ADR-0092; an expression's the
 * largest of its inputs'), a threshold `seed.op` (default above) `seed.threshold` on the seed
 * series' ref or the default ref, the variables and the board's filters.
 */
export function draftFromPanel(base: RuleDraft, src: PanelSource, seed: AlertSeed): RuleDraft {
  const pq = panelQueries(src.panel);
  const step = src.stepMs === null ? null : Math.max(MIN_PLAN_STEP_MS, src.stepMs);
  const { scrapeMs } = stepLimits(src.panel, src.vars);
  const queries: DraftQuery[] = pq.map((q) => ({
    ref: q.ref,
    kind: q.lang === 'expression' ? 'expression' : 'query',
    text: q.text,
    ...(step === null ? {} : { planStepMs: step }),
    ...(scrapeMs[q.ref] === undefined ? {} : { scrapeMs: scrapeMs[q.ref] }),
  }));
  const ref = seed.series?.ref ?? defaultConditionRef(src.panel);
  const keep = {
    ...base.keep,
    ...ruleVarsOf(
      // A data interval that is a variable is bound too, so that the rule can follow later changes of the panel.
      pq.flatMap((q) => [q.text, ...(q.dataInterval === undefined ? [] : [q.dataInterval])]),
      src.vars,
      src.listed,
    ),
    ...(src.filters.length === 0 ? {} : { filters: src.filters }),
  };
  return {
    ...base,
    title: titleOf(src.panel),
    lang: primaryQuery(src.panel).lang,
    queries,
    condition: {
      ...base.condition,
      type: 'threshold',
      ref,
      op: seed.op ?? 'above',
      value: seed.threshold === null ? '' : String(seed.threshold),
    },
    keep,
  };
}

/**
 * The spec a new linked rule saves (§3.3): the draft's queries pruned to the closure of its
 * condition's ref, and one link to the panel at the board version seen, with the panel's query
 * hash over that ref (T16-032). From a board in Personal it has no link.
 */
export function linkedSpec(d: RuleDraft, src: PanelSource): AlertRuleSpec {
  const spec = specFromDraft(d);
  const ref = d.condition.ref;
  const kept = closure(spec.queries, [ref]).map((q) => q.ref);
  const alone = { ...spec, queries: spec.queries.filter((q) => kept.includes(q.ref)) };
  if (src.unlinked === true) return alone;
  const pq = panelQueries(src.panel).map((q) => ({ ref: q.ref, lang: q.lang, text: q.text }));
  return {
    ...alone,
    links: [
      {
        board: src.board.uid,
        panel: src.panel.id,
        refs: kept,
        origin: true,
        source: { boardVersion: src.board.version, queryHash: queryHash(pq, [ref]) },
      },
    ],
  };
}

/**
 * The panel's display threshold steps, as values, since a rule compares values; every step but Watch is checked. None in
 * percent of limits that nobody knows (T28-003). Thresholds of a field's own aren't offered: a rule is about the query.
 */
export function promoteRows(panel: DataPanelSpec): PromoteRow[] {
  const t = stepsInForce(panel.vis);
  if (t === null) return [];
  return t.steps.map((s) => ({
    value: s.value,
    state: s.state,
    label: s.label,
    direction: t.direction,
    checked: s.state !== 'watch',
  }));
}

/** A step's severity: Failing SEV1, Degraded SEV2, Watch SEV4. */
const SEVERITY: Readonly<Record<PromoteRow['state'], Severity>> = {
  failing: 'SEV1',
  degraded: 'SEV2',
  watch: 'SEV4',
};

/**
 * A promoted rule's title: "‹panel› · ‹label or state› ‹above|below› ‹value›", the panel's part cut where the
 * whole would be longer than a title may be.
 */
export function promoteTitle(
  panel: DataPanelSpec,
  row: PromoteRow,
  format: (v: number) => string,
): string {
  const step = ` · ${row.label === '' ? row.state : row.label} ${row.direction} ${format(row.value)}`;
  return cutText(titleOf(panel), MAX_TITLE - Array.from(step).length) + step;
}

/** One linked rule per row (ALR-090): the row's comparison and value on `ref`, for `forText`. */
export function promoteSpecs(
  base: RuleDraft,
  src: PanelSource,
  ref: QueryRef,
  forText: string,
  rows: readonly PromoteRow[],
  format: (v: number) => string,
): AlertRuleSpec[] {
  return rows.map((row) => {
    const d = draftFromPanel(base, src, { window: { fromMs: 0, toMs: 0 }, threshold: row.value });
    return linkedSpec(
      {
        ...d,
        title: promoteTitle(src.panel, row, format),
        severity: SEVERITY[row.state],
        for: forText,
        condition: { ...d.condition, ref, op: row.direction },
      },
      src,
    );
  });
}
