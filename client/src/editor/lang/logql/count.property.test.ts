/** prop:logql-count (T09-027): over made-up counts and texts, judged by the numbers that made-up lines give. */
import { describe, expect, it } from 'vitest';
import { counted, errorQuery, typedCount } from '../../../test/logqlCounts';
import { run, type MadeLine } from '../../../test/logqlMeaning';
import { anyText, NAMES, soup, VALUES } from '../../../test/logqlTexts';
import { mulberry32 } from '../../../test/random';
import { chipsOf } from './chips';
import { editCount, type CountEdit, type CountEdited } from './countEdit';
import { groupOf, measureOf, readCount, unreadOf } from './counting';
import { editQuery, type Edit, type FieldRef } from './edit';
import { readQuery } from './read';

const ROUNDS = 4000;
type Random = () => number;
const pick = <T>(r: Random, from: readonly T[]): T => from[Math.floor(r() * from.length)] as T;
const options = { labels: ['svc', 'level'] };

const level: FieldRef = { name: 'level', source: 'metadata', parsers: [] };
const inLine = (name: string): FieldRef => ({ name, source: 'line', parsers: ['json'] });
const FIELDS = [level, inLine('status'), inLine('a_b'), inLine('msg')];
const MEASURES = ['avg', 'min', 'max', 'sum'] as const;

const madeLine = (r: Random): MadeLine => {
  const some = (name: string, v: readonly string[]) => (r() < 0.8 ? { [name]: pick(r, v) } : {});
  const json =
    r() < 0.8
      ? {
          ...some('status', ['1', '2', 'x', '5']),
          ...some('a_b', ['1', '2', '5', 'x']),
          ...some('msg', ['x', '5']),
        }
      : null;
  return {
    labels: { svc: 'shop' },
    metadata: { level: pick(r, ['1', '2', 'x']) },
    json,
    text: json === null ? pick(r, ['x', '1 5']) : JSON.stringify(json),
  };
};
const linesOf = (r: Random) => Array.from({ length: 12 }, () => madeLine(r));

/** An edit of the lines. */
function inside(r: Random, text: string): Edit {
  const values = [pick(r, ['1', '2', 'x', '5']), pick(r, ['1', '2', 'x', '5'])];
  const field = pick(r, FIELDS);
  const at = pick(r, [
    ...readCount(text).parts.flatMap((p) => chipsOf(p.lines)),
    { from: 0, to: 1 },
  ]);
  return pick<Edit>(r, [
    { do: 'only', field, values },
    { do: 'only', field, values: [] },
    { do: 'not', field, values },
    { do: 'range', field, bounds: [{ op: '>=', value: 2 }] },
    { do: 'text', values, not: r() < 0.5 },
    { do: 'remove', at },
    { do: 'negate', at },
    { do: 'replace', at, values },
  ]);
}

function outside(r: Random): CountEdit {
  const field = pick(r, FIELDS);
  return pick<CountEdit>(r, [
    { do: 'measure', measure: { of: pick(r, ['lines', 'rate'] as const) } },
    { do: 'measure', measure: { of: pick(r, MEASURES), field: field.name, as: 'number' }, field },
    { do: 'measure', measure: { of: 'quantile', at: 0.9, field: field.name, as: 'number' }, field },
    { do: 'measure', measure: null },
    { do: 'group', field, many: r() < 0.3 },
    { do: 'ungroup', name: field.name },
    { do: 'ungroup' },
    { do: 'top', top: r() < 0.3 ? null : { which: pick(r, ['top', 'bottom'] as const), n: 4 } },
  ]);
}

/** Its splices make the new text, and its stretches are what they put in. */
function expectHonest(before: string, e: CountEdited): void {
  let text = '';
  let at = 0;
  e.splices.forEach((s, k) => {
    expect(s.from).toBeGreaterThanOrEqual(at);
    text += before.slice(at, s.from);
    expect(e.stretches[k]).toEqual({ from: text.length, to: text.length + s.insert.length });
    text += s.insert;
    at = s.to;
  });
  expect(text + before.slice(at)).toBe(e.text);
}

/** The text round the lines, in two pieces. */
const round = (text: string, own: number | null = null): [string, string] => {
  const [p] = readCount(text, own).parts;
  const end = p?.lines.stages.at(-1)?.to ?? p?.lines.selector?.to ?? 0;
  return [text.slice(0, p?.lines.selector?.from), text.slice(end)];
};
const linesIn = (text: string, own: number | null = null): string => {
  const [a, b] = round(text, own);
  return text.slice(a.length, text.length - b.length);
};

describe('prop:logql-count', () => {
  it('reads what people type, whatever the spaces', () => {
    const r = mulberry32(1);
    for (let n = 0; n < ROUNDS; n++) {
      const typed = typedCount(r);
      const q = readCount(typed.text);
      const [p] = q.parts;
      expect([typed.text, q.kind, p?.call?.fn, q.top?.n ?? null]).toEqual([
        typed.text,
        'count',
        typed.fn,
        typed.n,
      ]);
      expect((p && groupOf(p))?.names ?? []).toEqual(typed.names);
      // Without what stands against unreadable lines the two are the same.
      if (p?.guard === null) {
        expect(linesIn(typed.text)).toBe(typed.lines);
        expect(chipsOf(p.lines).map((c) => c.words)).toEqual(
          chipsOf(typed.lines).map((c) => c.words),
        );
      }
    }
  });

  it('never throws, and changes nothing but its stretches, whatever the text', () => {
    const r = mulberry32(2);
    let done = 0;
    for (let n = 0; n < 2 * ROUNDS; n++) {
      const good = typedCount(r).text;
      const at = Math.floor(r() * good.length);
      const text = pick(r, [
        () => good,
        () => good.slice(0, at),
        () => good.slice(0, at) + soup(r, 3) + good.slice(at),
        () => good.slice(0, at) + good.slice(at + 1 + Math.floor(r() * 5)),
        () => `sum(rate(${anyText(r)}[5m]))`,
        () => `${good} / ${typedCount(r).text}`,
        () => anyText(r),
      ])();
      const q = readCount(text);
      let from = 0;
      for (const p of q.parts) {
        for (const s of [
          p.lines.selector,
          ...p.lines.stages,
          p.guard,
          p.number,
          p.clean,
          ...p.after,
          p.range,
        ]) {
          if (s === null) continue;
          expect(s.from).toBeGreaterThanOrEqual(from);
          expect(s.to).toBeGreaterThan(s.from);
          from = s.to;
        }
      }
      expect(from).toBeLessThanOrEqual(text.length);
      const edit = r() < 0.5 ? inside(r, text) : outside(r);
      const e = editCount(text, edit, options);
      if (q.kind === 'several') expect(e).toEqual({ ok: false, reason: 'several' });
      if (q.kind === 'hand') expect(e).toEqual({ ok: false, reason: 'by-hand' });
      if (!e.ok) continue;
      done++;
      expectHonest(text, e);
      if ('at' in edit) continue;
      const again = editCount(e, edit, options);
      // To take out is done once; a label with many values takes its top along only when it comes.
      if (again.ok) expect([text, edit, again.text]).toEqual([text, edit, e.text]);
    }
    expect(done).toBeGreaterThan(ROUNDS / 2);
  });

  it('an edit of the lines writes in a count what it writes in the lines, and nothing else but the rest against unreadable lines', () => {
    const r = mulberry32(3);
    let done = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const lines = errorQuery(r);
      const q = editCount(lines, outside(r), options);
      if (!q.ok || readCount(q.text).kind !== 'count') continue;
      const edit = inside(r, lines);
      if ('at' in edit) continue;
      const own = linesIn(q.text, q.made.own);
      const alone = editQuery({ text: own, added: q.added }, edit, options);
      const e = editCount(q, edit, options);
      if (!alone.ok || !e.ok) {
        expect([q.text, edit, e.ok || e.reason]).toEqual([q.text, edit, alone.ok || alone.reason]);
        continue;
      }
      done++;
      // A parser that the count reads stays.
      if (e.added.length === alone.added.length)
        expect([q.text, linesIn(e.text, e.made.own)]).toEqual([q.text, alone.text]);
      const [[a, b], [c, d]] = [round(q.text, q.made.own), round(e.text, e.made.own)];
      const rest = (s: string) =>
        s
          .replace(' | drop __error__, __error_details__', '')
          .replace(' | keep pulsus_dash_field', '');
      expect([q.text, e.text, c]).toEqual([q.text, e.text, a]);
      const keep = / \| keep [a-z_, ]+(?= \[)/;
      expect([q.text, e.text, rest(d).replace(keep, '')]).toEqual([
        q.text,
        e.text,
        rest(b).replace(keep, ''),
      ]);
      const [part] = readCount(e.text).parts;
      expect([e.text, part && unreadOf(part)]).not.toEqual([e.text, 'refused']);
    }
    expect(done).toBeGreaterThan(ROUNDS / 6);
  });

  it('counts just the lines that the list shows, and no count that is made here is refused', () => {
    const r = mulberry32(4);
    const seen = { lines: 0, number: 0, group: 0 };
    for (let n = 0; n < 2 * ROUNDS; n++) {
      const text = errorQuery(r);
      const [q, lines] = [readQuery(text), linesOf(r)];
      const shown = lines.map((l) => run(q, l)).filter((x) => x.passes);
      const all = editCount(text, { do: 'measure', measure: { of: 'lines' } }, options);
      if (!all.ok) throw new Error(all.reason);
      const total = (m: ReadonlyMap<string, number> | 'refused') =>
        m === 'refused' ? m : [...m.values()].reduce((a, b) => a + b, 0);
      expect([all.text, total(counted(all.text, lines))]).toEqual([all.text, shown.length]);
      seen.lines++;
      const field = pick(r, FIELDS);
      const grouped = editCount(all, { do: 'group', field }, options);
      if (grouped.ok) {
        seen.group++;
        const m = counted(grouped.text, lines);
        expect([grouped.text, total(m)]).toEqual([grouped.text, shown.length]);
        if (m !== 'refused')
          for (const k of m.keys()) expect(k).toMatch(new RegExp(`^${field.name}=`));
      }
      // Of a number: what the lines have that are shown, when its parser reads the line as it came in.
      const of = pick(r, MEASURES);
      const e = editCount(
        grouped.ok ? grouped : all,
        { do: 'measure', measure: { of, field: 'level', as: 'number' }, field: level },
        options,
      );
      if (!e.ok) {
        const own = of === 'sum' && field.name === 'level' && grouped.ok;
        expect(e.reason).toBe(own ? 'own-number' : 'taken-away');
        continue;
      }
      seen.number++;
      const values = shown.flatMap(({ labels }) => {
        const v = labels.get('level');
        return v !== undefined && /^\d+$/.test(v) ? [Number(v)] : [];
      });
      const m = counted(e.text, lines);
      if (of === 'sum')
        expect([e.text, total(m)]).toEqual([e.text, values.reduce((a, b) => a + b, 0)]);
      if (of === 'max' && m !== 'refused')
        expect([e.text, Math.max(0, ...m.values())]).toEqual([e.text, Math.max(0, ...values)]);
    }
    expect(Math.min(seen.number, seen.group)).toBeGreaterThan(ROUNDS / 2);
  });

  it('a press on a typed count gives the numbers that it says', () => {
    const r = mulberry32(8);
    const seen = { measure: 0, filter: 0 };
    for (let n = 0; n < 4 * ROUNDS; n++) {
      const { text, n: top } = typedCount(r);
      const lines = linesOf(r);
      if (top !== null || counted(text, lines) === 'refused') continue;
      const field = pick(r, FIELDS);
      const e = pick<Edit>(r, [
        { do: 'not', field, values: [pick(r, ['1', '2', 'x'])] },
        { do: 'range', field, bounds: [{ op: '>=', value: 2 }] },
        { do: 'text', values: ['x'], not: r() < 0.5 },
      ]);
      const filtered = editCount(text, e, options);
      if (filtered.ok) {
        seen.filter++;
        const [q, was] = [readQuery(linesIn(filtered.text)), readQuery(linesIn(text))];
        // Only where the edit has taken lines out, and no new parser finds what the count reads.
        const typed = readCount(text).parts[0];
        // What a typed count leaves out for its errors stays out, those of the new filter as well.
        const out =
          typed?.clean && !typed.guard?.drop && !readCount(filtered.text).parts[0]?.guard?.drop;
        const left = lines.filter((l) => {
          const { passes, labels } = run(q, l);
          return passes && !(out && labels.has('__error__'));
        });
        const reads = [typed?.number?.field, ...((typed && groupOf(typed)?.names) ?? [])];
        const finds = filtered.added.length > 0 && reads.some((x) => x && x !== 'level');
        if (!finds && left.every((l) => run(was, l).passes)) {
          const about = [text, filtered.text];
          expect([...about, counted(filtered.text, lines)]).toEqual([
            ...about,
            counted(text, left),
          ]);
        }
      }
      const of = pick(r, MEASURES);
      const measure = { of, field: 'a_b', as: 'number' } as const;
      const m = editCount(text, { do: 'measure', measure, field: inLine('a_b') }, options);
      const [p] = m.ok ? readCount(m.text).parts : [];
      // A curve for each set of labels is what was typed.
      if (!m.ok || p === undefined || (p.across === null && groupOf(p) === null && !p.guard?.keep))
        continue;
      // The source forgets the label that it took the number of.
      if (groupOf(p)?.names.includes('a_b')) continue;
      seen.measure++;
      const curves = new Map<string, number[]>();
      for (const l of lines) {
        const { passes, labels } = run(readQuery(linesIn(m.text)), l);
        const v = labels.get('a_b') ?? '';
        // A typed one without the drop leaves these out, too.
        const odd = labels.has('__error__') && !p.guard?.drop;
        if (!passes || odd || !/^\d+$/.test(v)) continue;
        const key = (groupOf(p)?.names ?? [])
          .map((name) => `${name}=${labels.get(name) ?? ''}`)
          .join();
        curves.set(key, [...(curves.get(key) ?? []), Number(v)]);
      }
      const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
      const work = {
        avg: (v: number[]) => sum(v) / v.length,
        sum,
        min: (v: number[]) => Math.min(...v),
        max: (v: number[]) => Math.max(...v),
      }[of];
      const got = counted(m.text, lines);
      if (got === 'refused') expect([m.text, unreadOf(p)]).toEqual([m.text, 'refused']);
      else
        expect([text, m.text, got]).toEqual([
          text,
          m.text,
          new Map([...curves].map(([k, v]) => [k, work(v)])),
        ]);
    }
    expect(Math.min(seen.filter, seen.measure)).toBeGreaterThan(ROUNDS / 4);
  });

  it('what is put round a query and taken out again leaves it as it was', () => {
    const r = mulberry32(5);
    for (let n = 0; n < ROUNDS; n++) {
      const text = errorQuery(r);
      let q: CountEdited | null = null;
      const presses = Array.from({ length: 4 }, () => outside(r)).filter(
        (e) => e.do !== 'measure' || e.measure !== null,
      );
      for (const e of presses) {
        const next = editCount(q ?? text, e, options);
        if (next.ok) q = next;
      }
      if (q === null) continue;
      const counts = readCount(q.text).kind === 'count';
      const [p] = readCount(q.text).parts;
      if (counts && p) {
        expect([q.text, measureOf(p, q.text)]).not.toEqual([q.text, null]);
        expect([q.text, unreadOf(p)]).not.toEqual([q.text, 'refused']);
      }
      const back = editCount(q, { do: 'measure', measure: null }, options);
      expect([q.text, back.ok && back.text]).toEqual([q.text, text]);
    }
  });

  it('a group and a top that come and go leave a typed count as it was', () => {
    const r = mulberry32(6);
    let done = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const { text } = typedCount(r);
      const field: FieldRef = {
        name: 'fresh',
        source: pick(r, ['label', 'line'] as const),
        parsers: ['json'],
      };
      const on = editCount(text, { do: 'group', field }, options);
      if (!on.ok) continue;
      const off = editCount(on, { do: 'ungroup', name: 'fresh' }, options);
      const p = readCount(text).parts[0];
      // Before, each set of labels had a curve: one says more than was there.
      if (p && p.across === null && groupOf(p) === null) continue;
      // The number, or another label, may be one that the new parser finds, so that stays.
      const reads = p?.number || (p && groupOf(p)?.names.some((x) => x !== 'level'));
      if (reads && on.added.length > 0) continue;
      done++;
      // One space before a bracket is all that can be lost.
      const same = (t: string) => t.replace(/^(\s*(?:topk\(\s*3,\s*)?(?:sum|max|count)) \(/, '$1(');
      // And what a count needs for the parser that came and went.
      const harmless =
        / \| drop __error__, __error_details__(?: \| keep [\w, ]+?)?(?=\s*(?:\[|\| (?:keep|unwrap)))/;
      const was =
        off.ok && (readCount(text).parts[0]?.guard ? off.text : off.text.replace(harmless, ''));
      expect([on.text, was && same(was)]).toEqual([on.text, same(text)]);
    }
    expect(done).toBeGreaterThan(ROUNDS / 3);
  });

  it('values of any kind get into a count and out of it', () => {
    const r = mulberry32(7);
    for (let n = 0; n < ROUNDS; n++) {
      const field: FieldRef = {
        name: pick(r, NAMES),
        source: pick(r, ['label', 'metadata', 'line'] as const),
        parsers: ['json'],
      };
      const value = pick(r, VALUES);
      const e = editCount(
        'sum(rate({svc="shop"} [5m]))',
        { do: 'only', field, values: [value] },
        options,
      );
      if (!e.ok) throw new Error(e.reason);
      const q = readCount(e.text);
      expect([e.text, q.kind]).toEqual([e.text, 'count']);
      const own = q.parts.flatMap((p) => chipsOf(p.lines)).find((c) => c.field === field.name);
      expect([e.text, own?.values]).toEqual([e.text, [value]]);
    }
  });
});
