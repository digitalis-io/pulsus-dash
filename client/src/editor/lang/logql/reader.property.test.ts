import { describe, expect, it } from 'vitest';
import { fieldsOf, run, type MadeLine } from '../../../test/logqlMeaning';
import { anyText, goodQuery, NAMES, smallQuery, VALUES } from '../../../test/logqlTexts';
import { mulberry32 } from '../../../test/random';
import { boxNotice, readBox, type KnownFields } from './box';
import { chipsOf, type Chip } from './chips';
import { editQuery, type Edit, type Edited, type FieldRef } from './edit';
import { readQuery, type Filter, type LogQuery, type Span } from './read';

const ROUNDS = 6000;
type Random = () => number;
const pick = <T>(r: Random, from: readonly T[]): T => from[Math.floor(r() * from.length)] as T;

const FIELDS: readonly FieldRef[] = NAMES.flatMap((name) => [
  { name, source: 'label', parsers: [] } as const,
  { name, source: 'metadata', parsers: [] } as const,
  { name, source: 'line', parsers: ['json'] } as const,
  { name, source: 'line', parsers: ['json', 'logfmt'] } as const,
]);

function anyEdit(r: Random, text: string): Edit {
  const values = Array.from({ length: Math.floor(r() * 4) }, () => pick(r, VALUES));
  const field = pick(r, FIELDS);
  const at: Span = pick(r, [...chipsOf(text), { from: 0, to: 1 }]);
  return pick<() => Edit>(r, [
    () => ({ do: 'only', field, values }),
    () => ({ do: 'not', field, values, anyCase: r() < 0.3 }),
    () => ({
      do: 'range',
      field,
      bounds: [
        { op: '>=', value: 5 },
        { op: '<', value: '7' },
      ],
    }),
    () => ({ do: 'range', field, bounds: [{ op: '<=', value: 5 }], or: values }),
    () => ({ do: 'text', values, not: r() < 0.5 }),
    () => ({ do: 'remove', at }),
    () => ({ do: 'negate', at }),
    () => ({ do: 'replace', at, values }),
  ])();
}

/** The parts of a query in order, and that nothing but spaces (and commas, in the selector) is between them. */
function expectWhole(q: LogQuery): void {
  let at = 0;
  const pass = (p: Span, between: RegExp) => {
    expect(p.from).toBeGreaterThanOrEqual(at);
    expect(p.to).toBeGreaterThan(p.from);
    expect(q.text.slice(at, p.from)).toMatch(between);
    at = p.to;
  };
  if (q.selector !== null) {
    pass({ from: q.selector.from, to: q.selector.from + 1 }, /^\s*$/);
    for (const m of q.selector.items) pass(m, /^[\s,]*$/);
    if (q.selector.closed) pass({ from: q.selector.to - 1, to: q.selector.to }, /^[\s,]*$/);
  }
  for (const s of q.stages) pass(s, /^[\s,]*$/);
  expect(q.text.slice(at)).toMatch(/^[\s,]*$/);
}

/** The edit's own account of itself: its splices make the new text, and its stretches are what they put in. */
function expectHonest(before: string, e: Edited): void {
  let text = '';
  let at = 0;
  e.splices.forEach((s, k) => {
    expect(s.from).toBeGreaterThanOrEqual(at);
    text += before.slice(at, s.from);
    expect(e.stretches[k]).toEqual({ from: text.length, to: text.length + s.insert.length });
    text += s.insert;
    at = s.to;
  });
  expect(e.stretches).toHaveLength(e.splices.length);
  expect(text + before.slice(at)).toBe(e.text);
}

/** A line, as the conditions see it. */
type Line = Readonly<Record<string, string>>;

/** Whether a line passes the selector and the filters of a query, parsers aside. */
function passes(q: LogQuery, line: Line): boolean {
  const holds = (f: Filter): boolean => {
    if (f.kind === 'group') return f.join === 'and' ? f.items.every(holds) : f.items.some(holds);
    const own = line[f.name] ?? '';
    const v = f.value.text;
    switch (f.op) {
      case '=':
      case '==':
        return own === v;
      case '!=':
        return own !== v;
      case '=~':
        return new RegExp(`^(?:${v})$`, 's').test(own);
      case '!~':
        return !new RegExp(`^(?:${v})$`, 's').test(own);
      default: {
        const [a, b] = [Number.parseFloat(own), Number.parseFloat(v)];
        return f.op === '>' ? a > b : f.op === '>=' ? a >= b : f.op === '<' ? a < b : a <= b;
      }
    }
  };
  return (
    (q.selector?.items ?? []).every((m) => m.kind === 'hand' || holds(m)) &&
    q.stages.every((s) => s.kind !== 'filter' || holds(s.filter))
  );
}

describe('prop:logql-reader', () => {
  it('reads any text whole, and never throws', () => {
    const r = mulberry32(1);
    for (let n = 0; n < ROUNDS; n++) {
      const text = anyText(r);
      const q = readQuery(text);
      expect(q.text).toBe(text);
      expectWhole(q);
      for (const c of chipsOf(q)) expect(text.slice(c.from, c.to).trim()).not.toBe('');
    }
  });

  it('reads all of a good query', () => {
    const r = mulberry32(2);
    for (let n = 0; n < ROUNDS; n++) {
      const q = readQuery(goodQuery(r));
      expect([q.text, q.stages.filter((s) => s.kind === 'hand')]).toEqual([q.text, []]);
    }
  });

  it('changes nothing but its stretches, whatever the text', () => {
    const r = mulberry32(3);
    let done = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const text = anyText(r);
      const e = editQuery(text, anyEdit(r, text));
      if (!e.ok) continue;
      done++;
      expectHonest(text, e);
    }
    expect(done).toBeGreaterThan(ROUNDS / 4);
  });

  it('leaves a good query good, and the same edit again changes nothing', () => {
    const r = mulberry32(4);
    let done = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const text = goodQuery(r);
      const edit = anyEdit(r, text);
      const e = editQuery(text, edit);
      if (!e.ok) continue;
      done++;
      const q = readQuery(e.text);
      expect([e.text, q.stages.some((s) => s.kind === 'hand')]).toEqual([e.text, false]);
      expect(q.selector?.items.some((s) => s.kind === 'hand')).toBe(false);
      if ('at' in edit) continue;
      expect(editQuery(e.text, edit)).toMatchObject({ ok: true, text: e.text, splices: [] });
    }
    expect(done).toBeGreaterThan(ROUNDS / 2);
  });

  it('several edits are the same as one after another', () => {
    const r = mulberry32(5);
    for (let n = 0; n < ROUNDS / 4; n++) {
      const text = goodQuery(r);
      const field = pick(r, FIELDS);
      const edits: Edit[] = [
        { do: 'only', field: { name: 'pod', source: 'label', parsers: [] }, values: ['p'] },
        { do: 'not', field, values: [pick(r, VALUES)] },
        { do: 'text', values: [pick(r, VALUES), 'y'] },
      ];
      const all = editQuery(text, edits);
      let step = text;
      for (const e of edits) {
        const one = editQuery(step, e);
        if (one.ok) step = one.text;
      }
      if (!all.ok) continue;
      expect(all.text).toBe(step);
      expectHonest(text, all);
    }
  });

  it('what was added and is removed leaves the text as it was', () => {
    const r = mulberry32(6);
    let done = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const text = anyText(r);
      const field = { ...pick(r, FIELDS), name: 'fresh' };
      const value = pick(r, VALUES);
      const edit = pick<Edit>(r, [
        { do: 'only', field, values: [value] },
        { do: 'only', field, values: [value, 'other'] },
        { do: 'not', field, values: [value] },
        { do: 'text', values: [`fresh ${value}`] },
        { do: 'text', values: [`fresh ${value}`], not: true },
      ]);
      const e = editQuery(text, edit);
      if (!e.ok) continue;
      const [put] = e.stretches;
      expect(e.stretches).toHaveLength(1);
      const own: Chip[] = chipsOf(e.text).filter(
        (c) => put && c.from >= put.from && c.to <= put.to && c.kind !== 'parser',
      );
      expect([e.text, own.length]).toEqual([e.text, 1]);
      const [chip] = own;
      if (chip === undefined) continue;
      expect(chip.values).toEqual('values' in edit ? edit.values : null);
      const back = editQuery(e, { do: 'remove', at: chip });
      // The label that came first can't be taken away: the database refuses a query without one.
      if (!back.ok) {
        expect(back.reason).toBe('needs-label');
        continue;
      }
      // A part written by hand after them may read what the parsers find, so they stay.
      if (e.added.length > 0 && readQuery(text).stages.at(-1)?.kind === 'hand') continue;
      done++;
      expect(back.text).toBe(text);
    }
    expect(done).toBeGreaterThan(ROUNDS / 4);
  });

  it('only lets through the values asked for, and not leaves out just those named', () => {
    const r = mulberry32(7);
    const line = (): Line =>
      Object.fromEntries([
        ['svc', 'shop'],
        ...NAMES.map((name) => [name, pick(r, VALUES)]),
      ]) as Line;
    let compared = 0;
    for (let n = 0; n < ROUNDS; n++) {
      const text = goodQuery(r);
      // Brackets with `or` may hold conditions on the field that no click takes apart.
      if (text.includes('$') || /\bor\b/i.test(text)) continue;
      const before = readQuery(text);
      const field: FieldRef = { name: 'level', source: 'metadata', parsers: [] };
      const values: string[] = [pick(r, VALUES), pick(r, VALUES)];
      const inOwn = before.selector?.items.some(
        (m) => m.kind === 'condition' && m.name === 'level',
      );
      if (inOwn) continue;
      const only = editQuery(text, { do: 'only', field, values });
      const not = editQuery(text, { do: 'not', field, values });
      if (!only.ok || !not.ok) throw new Error(text);
      const asked = chipsOf(text).some((c) => c.field === 'level' && !c.not);
      for (let k = 0; k < 5; k++) {
        const l = line();
        const named = values.includes(l['level'] ?? '');
        if (passes(readQuery(only.text), l)) expect([only.text, named]).toEqual([only.text, true]);
        if (named) expect([not.text, passes(readQuery(not.text), l)]).toEqual([not.text, false]);
        else if (!asked) expect(passes(readQuery(not.text), l)).toBe(passes(before, l));
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(ROUNDS / 2);
  });

  /** A line of the shop: a level beside it, and JSON with some of the fields, or plain words. */
  const madeLine = (r: Random): MadeLine => {
    const some = (name: string) => (r() < 0.8 ? { [name]: pick(r, ['1', '2', 'x', '5', '']) } : {});
    const json =
      r() < 0.85 ? { ...some('status'), ...some('a_b'), ...some('msg'), ...some('level') } : null;
    return {
      labels: { svc: 'shop' },
      metadata: { level: pick(r, ['1', '2', 'x']) },
      json: json,
      text: json === null ? pick(r, ['x', '1 5', 'words']) : JSON.stringify(json),
    };
  };

  it('a click on a listed value keeps or leaves out just the lines that it was listed for', () => {
    const r = mulberry32(9);
    const seen = { only: 0, not: 0, refused: 0 };
    for (let n = 0; n < 2 * ROUNDS; n++) {
      const text = smallQuery(r);
      const q = readQuery(text);
      const lines = Array.from({ length: 12 }, () => madeLine(r));
      const listed = lines.flatMap((l) => fieldsOf(q, l)).filter((f) => f.field.source !== 'label');
      if (listed.length === 0) continue;
      const { field, value } = pick(r, listed);
      // And whether its twin in the line is `level_extracted` depends on that name being there for each line.
      if (field.name === 'level_extracted' && /drop|keep|label_format/.test(text)) continue;
      const others = lines.filter((l) => {
        // The same name from another source is another field, which a query can't tell apart.
        const named = fieldsOf(q, l).find((f) => f.field.name === field.name);
        // So is one that a stage of the query emptied.
        if (named === undefined) return !run(q, l).labels.has(field.name);
        return named.field.source === field.source;
      });
      const valueIn = (l: MadeLine) =>
        fieldsOf(q, l).find((f) => f.field.name === field.name)?.value;
      const own = chipsOf(q).filter((c) => c.field === field.name);
      for (const act of ['only', 'not'] as const) {
        const e = editQuery(
          text,
          { do: act, field, values: [value] },
          { labels: ['svc', 'level'] },
        );
        if (!e.ok) {
          expect(e.reason).toBe('taken-away');
          seen.refused++;
          continue;
        }
        seen[act]++;
        const after = readQuery(e.text);
        for (const l of others) {
          const [was, is, has] = [run(q, l).passes, run(after, l).passes, valueIn(l) === value];
          const about = `${text}\n${act} ${field.source} ${field.name}=${value}\n${e.text}\n${JSON.stringify(l)}`;
          if (is) expect(`${about}: ${String(has)}`).toBe(`${about}: ${String(act === 'only')}`);
          else if (was)
            expect(`${about}: ${String(has)}`).toBe(`${about}: ${String(act === 'not')}`);
          // Nothing comes back that the query had left out, unless the click takes the place of what it asked for.
          const asked = own.some((c) => act === 'only' || !c.not);
          if (is && !was && !asked) expect(`${about}: more`).toBe('');
        }
      }
    }
    expect(seen.refused).toBeLessThan(seen.only / 4);
  });

  it('a text asked for or left out is so in the line that shows', () => {
    const r = mulberry32(10);
    for (let n = 0; n < ROUNDS; n++) {
      const text = smallQuery(r);
      const value = pick(r, ['1', '2', 'x', '5']);
      const not = r() < 0.5;
      const e = editQuery(text, { do: 'text', values: [value], not });
      if (!e.ok) throw new Error(e.reason);
      const [q, after] = [readQuery(text), readQuery(e.text)];
      for (let k = 0; k < 8; k++) {
        const l = madeLine(r);
        const [was, is] = [run(q, l), run(after, l)];
        const has = (is.sameLine ? l.text : 'x').includes(value);
        if (is.passes) expect([text, e.text, l, has]).toEqual([text, e.text, l, !not]);
        else if (was.passes) expect([text, e.text, l, has]).toEqual([text, e.text, l, not]);
      }
    }
  });

  it('removing or turning over one chip leaves all others as they were', () => {
    const r = mulberry32(11);
    let done = 0;
    for (let n = 0; n < 2 * ROUNDS; n++) {
      const text = r() < 0.5 ? smallQuery(r) : goodQuery(r);
      const before = chipsOf(text);
      const k = Math.floor(r() * before.length);
      const chip = before[k];
      const act = pick(r, ['remove', 'negate'] as const);
      if (chip === undefined) continue;
      const e = editQuery(text, { do: act, at: chip });
      expect([text, act, chip.words, e.ok || e.reason === 'needs-label']).toEqual([
        text,
        act,
        chip.words,
        chip.can.includes(act),
      ]);
      if (!e.ok) continue;
      done++;
      const words = chipsOf(e.text).map((c) => c.words);
      const others = before.filter((_, j) => j !== k).map((c) => c.words);
      const rest = [...words];
      for (const w of others) {
        expect([text, e.text, w, rest.includes(w)]).toEqual([text, e.text, w, true]);
        rest.splice(rest.indexOf(w), 1);
      }
      expect([text, e.text, rest.length]).toEqual([text, e.text, act === 'remove' ? 0 : 1]);
      if (!text.startsWith('{svc="shop"}')) continue;
      const [q, after] = [readQuery(text), readQuery(e.text)];
      for (let j = 0; j < 5; j++) {
        const l = madeLine(r);
        if (!run(q, l).passes) continue;
        // What passed all still passes the others, and never the opposite of the one.
        expect([text, e.text, l, run(after, l).passes]).toEqual([
          text,
          e.text,
          l,
          act === 'remove',
        ]);
      }
    }
    expect(done).toBeGreaterThan(ROUNDS / 2);
  });

  it('every word of a box is in the query, or says why not', () => {
    const r = mulberry32(12);
    const known: KnownFields = {
      complete: true,
      fields: ['status', 'a_b', 'msg'].map((name) => ({
        name,
        source: 'line',
        parsers: ['json'],
        type: 'int',
        lines: 1,
        values: [],
      })),
    };
    for (let n = 0; n < ROUNDS; n++) {
      const word = () => {
        const v = pick(r, ['1', '2', '5']);
        return pick(r, [
          v,
          `-"${v}"`,
          `status:${v}`,
          `-status:${v}`,
          `status:${v},2`,
          `status:>${v}`,
          `status:<=${v}`,
          `msg:${v}`,
        ]);
      };
      const box = Array.from({ length: 1 + Math.floor(r() * 4) }, word).join(' ');
      const read = readBox(box, known);
      if (read.kind === 'query') throw new Error(box);
      const e = editQuery('{svc="shop"}', read.edits);
      if (!e.ok) throw new Error(`${box}: ${e.reason}`);
      const good = read.items.filter((i) => boxNotice(i) === null);
      const lines = Array.from({ length: 10 }, () => madeLine(r));
      for (const l of lines) {
        // Values and comparisons of one field are alternatives to each other, comparisons hold together.
        const own = (name: string) => l.json?.[name];
        const fits = (field: string): boolean => {
          const v = own(field);
          const of = good.filter((i) => 'field' in i && i.field.name === field);
          const values = of.flatMap((i) => (i.as === 'field' && !i.not ? i.values : []));
          const out = of.flatMap((i) => (i.as === 'field' && i.not ? i.values : []));
          const bounds = of.flatMap((i) => (i.as === 'range' ? [i.bound] : []));
          const inside = bounds.every(({ op, value }) => {
            if (v === undefined) return false;
            const [a, b] = [Number.parseFloat(v), Number(value)];
            return Number.isNaN(a) || (op === '>' ? a > b : a <= b);
          });
          const asked =
            values.length + bounds.length === 0 ||
            values.includes(v ?? '') ||
            (bounds.length > 0 && inside);
          return asked && !out.includes(v ?? '');
        };
        const texts = good.every((i) => i.as !== 'text' || l.text.includes(i.text) !== i.not);
        const want = texts && fits('status') && fits('msg');
        expect([box, e.text, l, run(readQuery(e.text), l).passes]).toEqual([box, e.text, l, want]);
      }
    }
  });

  it('reads any box whole, and its edits do what they say or are refused', () => {
    const r = mulberry32(8);
    const known: KnownFields = {
      complete: true,
      level: { field: 'level', source: 'metadata', parsers: [] },
      fields: FIELDS.map((f) => ({ ...f, type: 'int', lines: 1, values: [] })),
    };
    for (let n = 0; n < ROUNDS; n++) {
      const text = anyText(r).slice(r() < 0.5 ? 1 : 0);
      const read = readBox(text, r() < 0.9 ? known : null);
      if (read.kind === 'query') continue;
      let at = 0;
      for (const i of read.items) {
        expect(text.slice(at, i.from).replaceAll('""', '').trim()).toBe('');
        expect(i.to).toBeGreaterThan(i.from);
        at = i.to;
      }
      const e = editQuery('{svc="shop"}', read.edits);
      if (e.ok) expect(readQuery(e.text).stages.some((s) => s.kind === 'hand')).toBe(false);
    }
  });
});
