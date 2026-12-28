/**
 * A board panel's runs, one per query ref (#204; SRF-030, T07 §4.14 v1): `usePanelRun` for four
 * fixed slots, A–D in the panel's order, so the hook count never changes. A slot with no ref is
 * inactive (sends nothing, loads no language). Each ref runs its run text (the saved text, or the
 * editor's, §4.4); an expression runs its expansion over the other refs' run texts, as one ordinary
 * query, so each ref is one result set from the planner. `run` is the panel's run (`mergeRuns`);
 * `refs` are the refs' own runs (the editor's per-ref diagnostics).
 */
import { useContext, useMemo } from 'react';
import type { DataPanelSpec } from '../api/types';
import { perStep } from '../data/perStep';
import { BoardRunContext } from './boardRunContext';
import { usePanelTime } from './heldTime';
import { mergeRuns, type RunPart } from './mergeRuns';
import { settingTexts, stepLimits, type StepLimits } from './minStep';
import { runsInstant } from './options';
import {
  isMultiQuery,
  MAX_PANEL_QUERIES,
  panelQueries,
  primaryQuery,
  savedRunTexts,
  type QueryRef,
  type RunTexts,
} from './panelQueries';
import { rankFinite, rankToSend, type RankEntry, type RankStat } from './rank';
import { referencedRefs, refRuns, type RefRun } from './refRuns';
import type { WideAllowed } from './variableBlock';
import { useWideUses, wideInPanel, wideNames } from './wideLoader';
import { usePanelRun, type PanelRun, type PanelRunInput } from './usePanelRun';

export interface PanelRunsInput extends Omit<PanelRunInput, 'text' | 'active'> {
  /** The text each ref runs; absent: the saved texts. */
  readonly texts?: RunTexts;
}

/** A listed All that a panel takes as every value of the label. */
export interface WideAll {
  readonly label: string;
  /** How many values are listed; 0: the server cut a short list. */
  readonly listed: number;
}

const NONE_WIDE: readonly WideAll[] = Object.freeze([]);

export interface PanelRuns {
  /** The panel's run: one ref's run, or the merge of all of them. */
  readonly run: PanelRun;
  /** Each ref's own run, in the panel's order. */
  readonly refs: readonly { readonly ref: QueryRef; readonly run: PanelRun }[];
  /**
   * The first data ref's own run (not an expression): its `expanded` is what Open in Explore and
   * the Inspector's origin show, beside `primaryQuery`'s language.
   */
  readonly primary: PanelRun;
  /**
   * The stable top-k note's entries (#543), in ref order: each ref's `planned.rank`, or, for a
   * source an expression uses that would rank, why it runs per step (§4.2).
   */
  readonly ranks: readonly RankEntry[];
  /**
   * The variables of the panel's minimum step and data intervals whose value is no duration from
   * 15 s to 1 d (ADR-0092): the step follows the width.
   */
  readonly badSteps: readonly string[];
  /** The variables that this panel takes as every value of the label: their All is too long to send (#888 A3f). */
  readonly wide: readonly WideAll[];
}

/** The slot panel of `r`: the panel with `r`'s query alone (a one-query panel is itself). */
function slotPanel(panel: DataPanelSpec, r: RefRun | undefined, multi: boolean): DataPanelSpec {
  if (!multi || r === undefined) return panel;
  const rest = Object.entries(panel).filter(([k]) => k !== 'queries');
  return { ...(Object.fromEntries(rest) as DataPanelSpec), query: { lang: r.lang, text: r.text } };
}

/**
 * What each ref's range run sends (#543, §4.2): an expression none, and a data ref an expression
 * names in the text it runs (its run text, else its saved text) none either (it runs per step, as
 * its expansion does), with that expression's ref; every other ref `rankToSend` of the panel's
 * kind, its `rankBy` and its run text, on finite samples when `rankFinite` (#549). An instant run
 * (`runsInstant`, #551) sends none for any ref.
 */
function refRanks(
  panel: DataPanelSpec,
  refs: readonly RefRun[],
  texts: RunTexts,
): readonly {
  readonly rank: RankStat | null;
  readonly finite: boolean;
  readonly usedBy: QueryRef | null;
}[] {
  // One instant query is one set (#551, T07-032): an instant run ranks nothing and notes nothing.
  if (runsInstant(panel.vis)) return refs.map(() => ({ rank: null, finite: false, usedBy: null }));
  const saved = panelQueries(panel);
  const users = saved.filter((q) => q.lang === 'expression');
  return refs.map((r) => {
    const q = saved.find((x) => x.ref === r.ref);
    if (q === undefined || q.lang === 'expression')
      return { rank: null, finite: false, usedBy: null };
    const own = rankToSend(panel.vis.kind, q.rankBy, r.text, panel.vis.options);
    const user = users.find((e) => referencedRefs(texts[e.ref] ?? e.text).includes(r.ref));
    const finite = own !== null && rankFinite(panel.vis.kind, q.rankBy);
    if (user === undefined) return { rank: own, finite, usedBy: null };
    return { rank: null, finite: false, usedBy: own === null ? null : user.ref };
  });
}

/** The run of a refused expression: the slot's idle run, blocked with the refusal. */
function refusedRun(run: PanelRun, r: RefRun): PanelRun {
  const e = r.refused;
  if (e === null) return run;
  return {
    ...run,
    blocked: 'expression',
    ready: false,
    expression: { ref: r.ref, reason: e.reason, ...(e.ref === undefined ? {} : { named: e.ref }) },
  };
}

export function usePanelRuns(a: PanelRunsInput): PanelRuns {
  const { panel, texts } = a;
  const multi = isMultiQuery(panel);
  // Stable across renders while the panel's refs and the run texts are unchanged.
  const textsKey = JSON.stringify(texts ?? savedRunTexts(panel));
  const queriesKey = JSON.stringify(panel.queries ?? panel.query);
  const refs = useMemo(
    () => refRuns(panel, JSON.parse(textsKey) as RunTexts),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- by value: the refs and run texts
    [queriesKey, textsKey],
  );
  const r0 = refs[0];
  const r1 = refs[1];
  const r2 = refs[2];
  const r3 = refs[3];
  const p0 = useMemo(() => slotPanel(panel, r0, multi), [panel, r0, multi]);
  const p1 = useMemo(() => slotPanel(panel, r1, multi), [panel, r1, multi]);
  const p2 = useMemo(() => slotPanel(panel, r2, multi), [panel, r2, multi]);
  const p3 = useMemo(() => slotPanel(panel, r3, multi), [panel, r3, multi]);
  const ranks = useMemo(
    () => refRanks(panel, refs, JSON.parse(textsKey) as RunTexts),
    [panel, refs, textsKey],
  );
  // One least step for every slot, and each query's own data interval (ADR-0092).
  const { vars, states, labels } = useContext(BoardRunContext);
  const settings = settingTexts(panel).join('\n');
  // A listed All that is too long to send: every value of the label, where every use in the panel allows it.
  const wideKey = useMemo(
    () => wideNames(refs, settings, states).join(' '),
    [refs, settings, states],
  );
  const check = useWideUses(wideKey !== '');
  const wide = useMemo<WideAllowed | undefined>(() => {
    if (wideKey === '' || check === 'failed') return undefined;
    if (check === 'loading') return check;
    return new Set(wideKey.split(' ').filter((n) => wideInPanel(check, refs, settings, n)));
  }, [wideKey, check, refs, settings]);
  const wideAll = useMemo(
    () =>
      wide === undefined || wide === 'loading' || wide.size === 0
        ? NONE_WIDE
        : [...wide].map((n) => ({ label: labels.get(n) ?? n, listed: states.get(n)?.wide ?? 0 })),
    [wide, labels, states],
  );
  const limitsKey = useMemo(
    () => JSON.stringify(stepLimits(panel, vars, JSON.parse(textsKey) as RunTexts)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- by value: `queriesKey` holds the queries
    [queriesKey, panel.minStep, vars, textsKey],
  );
  const limits = useMemo(() => JSON.parse(limitsKey) as StepLimits, [limitsKey]);
  // One time for every slot: the board's, held across a tick while the panel has a request in
  // flight (refresh churn).
  const time = usePanelTime(panel.id);
  // One step for all of a panel's bars (#849): the line's as soon as one query needs it.
  const { lang } = primaryQuery(panel);
  const few = refs.every(
    (r) => r.text.trim() === '' || perStep(r.text, lang === 'logql' ? 'logql' : 'promql'),
  );
  const slot = (p: DataPanelSpec, r: RefRun | undefined, i: number): PanelRunInput => ({
    ...a,
    time,
    panel: p,
    text: r?.text ?? '',
    rank: ranks[i]?.rank ?? null,
    rankFinite: ranks[i]?.finite ?? false,
    perStep: few,
    minStepMs: limits.minMs,
    scrapeMs: r === undefined ? undefined : limits.scrapeMs[r.ref],
    settings,
    ...(wide === undefined ? {} : { wide }),
    // Slot 0 always runs (a one-query panel); B–D only for a ref that can run.
    active:
      i === 0 ? r?.refused === null || r === undefined : r !== undefined && r.refused === null,
  });
  const s0 = usePanelRun(slot(p0, r0, 0));
  const s1 = usePanelRun(slot(p1, r1, 1));
  const s2 = usePanelRun(slot(p2, r2, 2));
  const s3 = usePanelRun(slot(p3, r3, 3));
  const legend = panel.vis.legendFormat ?? null;
  const badSteps = limits.bad;
  return useMemo(() => {
    const slots = [s0, s1, s2, s3].slice(0, Math.min(refs.length, MAX_PANEL_QUERIES));
    const list = refs.map((r, i) => {
      const run = slots[i] ?? s0;
      return { ref: r.ref, run: r.refused === null ? run : refusedRun(run, r) };
    });
    const dataIndex = panelQueries(panel).findIndex((q) => q.lang !== 'expression');
    const primary = list[Math.max(0, dataIndex)]?.run ?? s0;
    const notes: RankEntry[] = [];
    list.forEach(({ ref, run }, i) => {
      const usedBy = ranks[i]?.usedBy ?? null;
      const planned = run.outcome?.planned.rank;
      if (usedBy !== null)
        notes.push({ ref, rank: { applied: false, reason: 'expression', expr: usedBy } });
      else if (planned !== undefined && ranks[i]?.rank !== null) notes.push({ ref, rank: planned });
    });
    if (!multi)
      return {
        run: list[0]?.run ?? s0,
        refs: list,
        primary,
        ranks: notes,
        badSteps,
        wide: wideAll,
      };
    const parts: RunPart[] = refs.map((r, i) => ({
      ref: r.ref,
      legendFormat: r.legendFormat,
      run: list[i]?.run ?? s0,
      blank: r.refused === null && r.text.trim() === '',
    }));
    return {
      run: mergeRuns(parts, legend),
      refs: list,
      primary,
      ranks: notes,
      badSteps,
      wide: wideAll,
    };
  }, [s0, s1, s2, s3, refs, multi, legend, panel, ranks, badSteps, wideAll]);
}
