/** Queries that count: as boards have them, made up as people type them, and what they give for made-up lines (T09-027). */
import { readCount, type CountReading } from '../editor/lang/logql/counting';
import { readQuery } from '../editor/lang/logql/read';
import { run, type MadeLine } from './logqlMeaning';
import { smallQuery } from './logqlTexts';

type Random = () => number;
const pick = <T>(r: Random, from: readonly T[]): T => from[Math.floor(r() * from.length)] as T;

/** One text for each line: what is read of it, and the text. */
export const OF_BOARDS = `
count lines || count_over_time({app="a"}[5m])
count rate || rate({app="a"}[$__interval])
count rate across sum || sum(rate({app="a"} [1m]))
count lines across sum || sum( count_over_time( {app="a", env=~"p|q"} |= "x" != "y" [$__range] ) )
count rate by level || sum by (level) (rate({app="a"} | json [5m]))
count rate by level || sum(rate({app="a"} | json [5m])) by (level)
count rate by level,pod || sum by(level,pod)(rate({app="a"}|json[5m]))
count rate without pod || sum without (pod) (rate({app="a"}[5m]))
count lines by level || SUM BY (level) (COUNT_OVER_TIME({app="a"} | logfmt | level != "" [1h]))
count rate by || sum by () (rate({app="a"}[5m]))
count ? across max by pod || max by (pod) (rate({app="a"}[5m]))
count ? across count || count(count_over_time({app="a"}[5m]))
count ? across avg || avg(count_over_time({app="a"}[5m]))
count ? across min by a || min(count_over_time({app="a"}[5m])) by (a)
count rate by pod top 10 || topk(10, sum by (pod) (rate({app="a"}[5m])))
count rate by pod bottom 3 || bottomk(3, sum(rate({app="a"}[5m])) by (pod))
count rate top 5 || topk (5,rate({app="a"}[5m]))
count lines by app top 5 || topk(5, sum by (app) (count_over_time({app=~".+"} |~ "(?i)error" [$__range])))
count ? across sum || sum(bytes_over_time({app="a"}[5m]))
count ? by app || sum by (app) (bytes_rate({app="a"}[5m]))
count ? || absent_over_time({app="a"}[5m])
count avg took || avg_over_time({app="a"} | json | unwrap took [5m])
count avg took by path || avg_over_time({app="a"} | json | unwrap took | __error__="" [5m]) by (path)
count ? took across max by path || max by (path) (max_over_time({app="a"} | json | unwrap took | __error__="" [5m]))
count min took || min_over_time({app="a"} | unwrap took [$w])
count sum size bytes across sum || sum(sum_over_time({app="a"} | logfmt | unwrap bytes(size) | __error__="" [5m]))
count avg took duration by path || avg_over_time({app="a"} | json | unwrap duration(took) [5m]) by (path)
count avg took duration || avg_over_time({app="a"} | json | unwrap duration_seconds(took) [5m])
count p0.95 took by path || quantile_over_time(0.95, {app="a"} | json | unwrap took | __error__="" [5m]) by (path)
count p0.99 took || quantile_over_time(0.99,{app="a"} | pattern "<_> <took>" | unwrap took [5m])
count p0.5 took by a,b top 3 || topk(3, quantile_over_time(0.5, {app="a"} | json | unwrap took [5m]) by (a, b))
count ? took || stddev_over_time({app="a"} | json | unwrap took [5m])
count ? took || first_over_time({app="a"} | json | unwrap took [5m])
count ? took across sum || sum(rate({app="a"} | json | unwrap took [5m]))
count ? took || avg_over_time({app="a"} | json | unwrap odd(took) [5m])
count lines by s || sum by (s) (count_over_time({app="a"} | json | drop __error__, __error_details__ | keep s [5m]))
count rate across sum || sum(rate({app="a"} | line_format "{{.msg}}" | label_format a=b [5m]))
count rate across sum || sum(rate({app="a"} | json | s >= 500 and s < 600 [5m]))
around || sum(rate({app="a"}[5m])) * 60
around || sum(rate({app="a"}[5m])) or vector(0)
around || (sum(rate({app="a"}[5m])))
around || sum(rate({app="a"}[5m])) > 5
around || 100 * sum(rate({app="a"}[5m]))
around || sum(rate({app="a"}[5m] offset 1d))
around || sum by (a) (max by (a, b) (rate({app="a"}[5m])))
around || sum by (a) (avg_over_time({app="a"} | json | unwrap took [5m]) by (a, b))
around || stddev by (a) (rate({app="a"}[5m]))
around || sort_desc(sum by (a) (rate({app="a"}[5m])))
around || topk by (a) (5, sum by (a, b) (rate({app="a"}[5m])))
around || topk($n, sum by (a) (rate({app="a"}[5m])))
around || label_replace(sum by (a) (rate({app="a"}[5m])), "b", "$1", "a", "(.*)")
around || sum(rate(({app="a"} | json)[5m]))
around || sum(rate({app="a"}))
around || quantile_over_time(.5, {app="a"} | unwrap took [5m])
around || quantile_over_time($q, {app="a"} | unwrap took [5m])
around || sum by (\${g:csv}) (rate({app="a"}[5m]))
several || sum(rate({app="a"} |= "x" [5m])) / sum(rate({app="a"}[5m]))
several || sum(rate({app="a"}[5m])) or sum(rate({app="b"}[5m]))
several || sum by (a) (rate({app="a"}[5m])) - on (a) sum by (a) (rate({app="b"}[\${w}]))
hand || sum(rate({app="a"}[5m])
hand || sum(rate({app="a"[5m]))
hand || sum(rate({app="a}[5m]))
hand || sum(rate({app="a"}[5m])) # five
hand || sum(rate({app="a"}[5m] | json))
hand || sum(rate({app="a"} {app="b"}[5m]))
hand || vector(1)
hand || timeout
lines || {app="a"} | json | took > 5
lines || {app="a
empty ||  `
  .split('\n')
  .filter((s) => s.includes('||'))
  .map((s) => s.split(' || '))
  .map(([said = '', text = '']) => ({ said, text }));

/** A query of smallQuery's with stages that look at lines that can't be read, or deal with them. */
export function errorQuery(r: Random): string {
  const more = pick(r, [
    '',
    ' | drop __error__',
    ' | drop __error__, __error_details__',
    ' | drop __error__, __error_details__ | keep level',
    ' | drop __error__ | keep status, level',
    ' | __error__=""',
    ' | __error__!=""',
    ' | __error__="JSONParserErr"',
    ' | __error__!="JSONParserErr"',
  ]);
  const line = pick(r, [
    '',
    '',
    '|~ `x|5`',
    '|= "x" or "5"',
    '|= ip("10.0.0.1")',
    '|= word("5", "x")',
  ]);
  return `${smallQuery(r)} ${line}${more}${pick(r, ['', '', ' | status>2', ' | keep level', ' | json'])}`;
}

/** A query of smallQuery's lines with something round it, spaced as people do. Each says what it is made of. */
export function typedCount(r: Random) {
  const lines = smallQuery(r);
  const s = () => pick(r, ['', '', ' ', '\n  ']);
  const names = pick(r, [[], ['level'], ['status'], ['level', 'a_b']]);
  const list = `${pick(r, ['by', 'BY'])}${s()}(${s()}${names.join(`${s()},${s()}`)}${s()})`;
  const fn = pick(r, [
    'rate',
    'count_over_time',
    'avg_over_time',
    'max_over_time',
    'sum_over_time',
  ]);
  const counts = fn === 'count_over_time' || (fn === 'rate' && r() < 0.6);
  const unwrap = counts ? '' : `${s()}| unwrap a_b${pick(r, ['', ' | __error__=""'])}`;
  const core = `${fn}${s()}(${s()}${lines}${unwrap}${s()}[${pick(r, ['5m', '$__interval', '${w}'])}]${s()})`;
  const n = pick(r, [null, null, 3]);
  const inner =
    names.length === 0
      ? `${pick(r, ['sum', 'max', 'count'])}${s()}(${core})`
      : !counts && fn !== 'sum_over_time' && fn !== 'rate' && r() < 0.5
        ? `${core}${s()}${list}`
        : pick(r, [
            `${pick(r, ['sum', 'max'])} ${list}${s()}(${core})`,
            `sum(${s()}${core})${s()}${list}`,
          ]);
  const text = `${s()}${n === null ? inner : `topk(${s()}${n},${s()}${inner}${s()})`}${s()}`;
  return { text, lines, fn, names, n };
}

/** What a count gives for lines at one time: a number for each curve, or that the source refuses it. */
export function counted(
  text: string,
  lines: readonly MadeLine[],
): ReadonlyMap<string, number> | 'refused' {
  const r: CountReading = readCount(text);
  const [p] = r.parts;
  if (p === undefined || p.call === null || r.kind !== 'count' || p.range === null)
    throw new Error(`no count: ${text}`);
  const q = readQuery(text.slice(p.lines.selector?.from, p.range.from));
  const field = p.number?.field ?? '';
  type Curve = { readonly labels: ReadonlyMap<string, string>; readonly values: number[] };
  /** One curve for each set of these labels; null: of all but the number. */
  const part = (
    of: readonly { labels: ReadonlyMap<string, string>; value: number }[],
    names: readonly string[] | null,
  ): ReadonlyMap<string, Curve> => {
    const curves = new Map<string, Curve>();
    for (const { labels, value } of of) {
      const own = names ?? [...labels.keys()].filter((k) => k !== field).sort();
      const kept = new Map(own.map((name) => [name, labels.get(name) ?? '']));
      const key = [...kept].map(([name, v]) => `${name}=${v}`).join();
      const curve = curves.get(key) ?? { labels: kept, values: [] };
      curve.values.push(value);
      curves.set(key, curve);
    }
    return curves;
  };
  const passed = lines.map((line) => run(q, line)).filter((x) => x.passes);
  if (passed.some(({ labels }) => labels.has('__error__'))) return 'refused';
  const samples = passed.map(({ labels }) => ({
    labels,
    value: p.number === null ? 1 : Number.parseFloat(labels.get(field) ?? ''),
  }));
  const sum = (v: readonly number[]) => v.reduce((a, b) => a + b, 0);
  const of: Readonly<Record<string, (v: readonly number[]) => number>> = {
    avg: (v) => sum(v) / v.length,
    max: (v) => Math.max(...v),
    min: (v) => Math.min(...v),
    count: (v) => v.length,
  };
  // Of lines each is 1, so that their sum is their number.
  const work = of[p.call.fn.replace('_over_time', '')];
  const inner = p.call.fn === 'count_over_time' ? sum : (work ?? sum);
  const one = part(samples, p.call.group?.names ?? null);
  const curves = [...one].map(([key, c]) => ({ key, labels: c.labels, value: inner(c.values) }));
  if (p.across === null) return new Map(curves.map((c) => [c.key, c.value]));
  const outer = of[p.across.fn] ?? sum;
  const all = part(curves, p.across.group?.names ?? []);
  return new Map([...all].map(([key, c]) => [key, outer(c.values)]));
}
