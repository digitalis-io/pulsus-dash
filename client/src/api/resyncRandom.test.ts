/**
 * unit:alert-resync-random (ALR-096, T16 §4.17): random small rules, panels and board variables with the server's
 * answers (`TestResyncRandom`). Compare and the stub give the same. The invariant is checked by a reader of its
 * own: it reads the queries' texts, not what the code under test makes of them. After a re-sync the rule watches
 * all that its panel shows, or Compare says what it doesn't; and no re-sync makes a rule silent.
 */
import { describe, expect, it } from 'vitest';
import raw from '../../../wire/fixtures/alert-resync-random/cases.json?raw';
import { resyncedSpec, resyncNotes, resyncRefusals } from '../alerts/links/resync';
import { checkRuleSpec, type AlertRuleSpec } from '../alerts/spec';
import { boardOf, specOf, type Case } from './resyncCases';
import { StubApi } from './StubApi';
import { ApiError, type LinkDrift } from './types';

const CASES = JSON.parse(raw) as Case[];
const driftOf = (c: Case) =>
  ({ ...c.drift, link: { board: 'b-1', panel: 'p-1', state: 'drifted' } }) as LinkDrift;

/* ---- the reader ---- */

/** The values of `svc` that series have; '' is a series without the label. */
const WORLD = ['', 'a', 'b', 'ab', 'c', 'a:1', 'b:1'];
/** What `$svc` stands for: a pattern, or chosen values. */
type Choice = { readonly re: string } | { readonly values: readonly string[] };
interface Query {
  readonly ref: string;
  readonly lang: string;
  readonly text: string;
  readonly scrapeMs?: number;
}

/** The series that `text` reads, or null where the query can't be sent, which is loud and not silent. */
function reads(text: string, svc: Choice): string[] | null {
  const matchers = [...text.matchAll(/svc(=~|!~|!=|=)"([^"]*)"/g)];
  let sent = true as boolean; // set in the callback
  const found = WORLD.filter((value) =>
    matchers.every((m) => {
      const [op, template] = [m[1] ?? '', m[2] ?? ''];
      const regex = op.endsWith('~');
      const put = 're' in svc ? svc.re : regex ? `(?:${svc.values.join('|')})` : svc.values[0];
      if (!regex && ('re' in svc || svc.values.length !== 1)) sent = false;
      const want = template.replace('$svc', put ?? '');
      const hit = regex ? new RegExp(`^(?:${want})$`).test(value) : value === want;
      return op.startsWith('!') ? !hit : hit;
    }),
  );
  return sent ? found : null;
}

const named = (text: string): string[] => text.match(/\b[A-D]\b/g) ?? [];

/** The data queries that `ref` is made of. */
function parts(queries: readonly Query[], ref: string, seen: string[] = []): Query[] {
  const q = queries.find((x) => x.ref === ref);
  if (q === undefined || seen.includes(ref)) return [];
  return q.lang === 'expression'
    ? named(q.text).flatMap((r) => parts(queries, r, [...seen, ref]))
    : [q];
}

/** How often the planner takes the data to arrive when it reads `ref`: its own word, else its slowest part's. */
function believed(queries: readonly Query[], ref: string, seen: string[] = []): number {
  const q = queries.find((x) => x.ref === ref);
  if (q === undefined || seen.includes(ref)) return 15_000;
  if (q.scrapeMs !== undefined) return q.scrapeMs;
  const inner = q.lang === 'expression' ? named(q.text) : [];
  return Math.max(15_000, ...inner.map((r) => believed(queries, r, [...seen, ref])));
}

/** Whether a rate at a step of a minute holds two samples. */
const holdsTwo = (belief: number, period: number) =>
  Math.max(60_000 + belief, 4 * belief) >= 2 * period;

const MS: Readonly<Record<string, number>> = { '1m': 60_000, '5m': 300_000 };

/** How often a panel query's data really arrives; a variable that the rule doesn't know stands for 5 minutes. */
function period(c: Case, ref: string): number | undefined {
  const q = c.panel.find((x) => x.ref === ref);
  if (q === undefined) return undefined;
  const set = q.dataInterval;
  if (set === undefined) return 15_000;
  if (set !== '$res') return MS[set];
  const known = c.rule.vars?.['res'];
  return known === undefined ? 300_000 : (MS[known[0] ?? ''] ?? 15_000);
}

const ruleChoice = (c: Case): Choice => {
  const re = c.rule.varAll?.['svc'];
  return re === undefined ? { values: c.rule.vars?.['svc'] ?? [] } : { re };
};

/** What the panel can stand on where the rule was made for the same choice; none: it shows nothing. */
function panelChoices(c: Case): Choice[] {
  const rule = ruleChoice(c);
  if (!('re' in rule)) return [rule];
  const v = c.variables.find((x) => x.name === 'svc');
  if (v === undefined) return [];
  if (v.typed === true)
    return ['.*', '.+'].includes(rule.re) ? [{ re: '(?:a|b)' }, { re: '(?:b|)' }] : [rule];
  if (v.listed === true) return [{ values: ['a', 'b'] }];
  return v.all === undefined ? [{ values: ['a'] }, { values: ['b'] }] : [{ re: v.all }];
}

/** Series with the label: a query that finds only those without it is as good as silent. */
const labelled = (s: readonly string[] | null) => s === null || s.some((x) => x !== '');

/** The refs of the condition's parts that can never find anything, and why. */
function silent(c: Case, queries: readonly Query[], after: boolean) {
  const belief = believed(queries, c.rule.condition);
  return parts(queries, c.rule.condition).flatMap((q) => {
    const p = c.panel.find((x) => x.ref === q.ref);
    if (!labelled(reads(q.text, ruleChoice(c)))) return [{ ref: q.ref, why: 'series' }];
    // Of a text that the panel doesn't have the rule's own word is all there is.
    const real = p?.text === q.text ? period(c, q.ref) : undefined;
    return real !== undefined && (after || p?.text === q.text) && !holdsTwo(belief, real)
      ? [{ ref: q.ref, why: 'interval' }]
      : [];
  });
}

/** What is wrong with the re-sync of `c`, for a rule that it is not refused for. */
function faults(
  c: Case,
  after: AlertRuleSpec,
  notes: readonly { kind: string; refs: readonly string[] }[],
) {
  const out: string[] = [];
  const said = (ref: string, ...kinds: string[]) =>
    notes.some((n) => kinds.includes(n.kind) && n.refs.includes(ref));
  const queries = after.queries as readonly Query[];
  const choices = panelChoices(c);
  const shows = (text: string) => choices.some((x) => labelled(reads(text, x)));
  if (silent(c, c.rule.queries, false).length === 0) {
    for (const { ref, why } of silent(c, queries, true)) {
      const text = c.panel.find((q) => q.ref === ref)?.text;
      // The rule's own word on an interval stands, if Compare says so; without one it would be a guess.
      const own = c.rule.queries.find((q) => q.ref === ref)?.scrapeMs !== undefined;
      if (
        why === 'series' ? text !== undefined && shows(text) : !own || !said(ref, 'keepsInterval')
      )
        out.push(`${ref} makes the rule silent (${why})`);
    }
  }
  const belief = believed(queries, c.rule.condition);
  for (const q of parts(queries, c.rule.condition)) {
    const text = c.drift.refs.find((r) => r.ref === q.ref)?.panel?.text;
    if (text === undefined) continue; // not of the link
    const watched = reads(q.text, ruleChoice(c));
    for (const x of choices) {
      const shown = reads(text, x);
      if (watched === null || shown === null || shown.every((s) => watched.includes(s))) continue;
      if (!said(q.ref, 'narrower', 'differs')) out.push(`${q.ref} watches less, unsaid`);
    }
    if (!holdsTwo(belief, period(c, q.ref) ?? 0) && !said(q.ref, 'keepsInterval'))
      out.push(`${q.ref} misses slow data, unsaid`);
  }
  return [...new Set(out)];
}

describe('random re-syncs', () => {
  it('Compare refuses and makes what the server does', () => {
    for (const c of CASES) {
      const spec = specOf(c, 'b-1');
      const drift = driftOf(c);
      const after = resyncedSpec(spec, drift);
      expect([c.name, resyncRefusals(spec, after, drift), after.queries]).toEqual([
        c.name,
        c.refused ?? [],
        c.after,
      ]);
    }
  });

  it('no re-sync makes a rule silent, and Compare says what the rule doesn’t watch', () => {
    const found: string[] = [];
    for (const c of CASES) {
      const spec = specOf(c, 'b-1');
      const drift = driftOf(c);
      const after = resyncedSpec(spec, drift);
      if (resyncRefusals(spec, after, drift).length > 0) continue;
      for (const f of faults(c, after, resyncNotes(spec, after, drift)))
        found.push(`${c.name}: ${f}`);
    }
    expect({ n: found.length, first: found.slice(0, 10) }).toEqual({ n: 0, first: [] });
  });

  it('the stub drifts, refuses and saves as the server does', async () => {
    let ran = 0;
    for (const c of CASES) {
      // An expression over another is refused by every save.
      if (checkRuleSpec(specOf(c, 'b-1')).length > 0) continue;
      const api = new StubApi();
      const b = await api.createBoard('demo', boardOf(c));
      const r = await api.createAlertRule(specOf(c, b.uid));
      const d = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
      expect([c.name, d.boardVars, d.refs]).toEqual([c.name, c.drift.boardVars, c.drift.refs]);
      if (checkRuleSpec({ ...specOf(c, b.uid), queries: c.after }).length > 0) continue;
      const out = await api
        .resyncAlertRuleLink(r.uid, r.etag, b.uid, 'p-1', {
          boardVersion: d.boardVersion ?? 0,
          panelHash: d.panelHash ?? '',
        })
        .then(
          (x) => x.rule.spec.queries,
          (e: unknown) => (e instanceof ApiError ? e.fields : e),
        );
      expect([c.name, out]).toEqual([c.name, c.refused ?? c.after]);
      ran += 1;
    }
    expect(ran).toBeGreaterThan(CASES.length / 3);
  });
});
