/**
 * What a log query lets through, as the database was seen to do it (2026-12-29), for tests that compare a query before
 * and after an edit by their lines. Only for what `goodQuery` writes.
 */
import type { FieldRef } from '../editor/lang/logql/edit';
import type { Condition, Filter, LogQuery } from '../editor/lang/logql/read';

export interface MadeLine {
  readonly labels: Readonly<Record<string, string>>;
  readonly metadata: Readonly<Record<string, string>>;
  /** What stands in the line as JSON; null for a line of text. */
  readonly json: Readonly<Record<string, string>> | null;
  readonly text: string;
}

interface Outcome {
  readonly passes: boolean;
  /** The labels at the end, what the parsers found among them. */
  readonly labels: ReadonlyMap<string, string>;
  /** Whether the line at the end is still the one that came in. */
  readonly sameLine: boolean;
}

const amount = (s: string): number => Number.parseFloat(s) * (s.endsWith('KB') ? 1000 : 1);

function holds(c: Condition, own: string | undefined): boolean {
  const v = c.value.text;
  if (c.value.kind === 'number') {
    // A line without the field doesn't pass, whatever the sign; one with a text instead of a number does.
    if (own === undefined) return false;
    const [a, b] = [amount(own), amount(v)];
    if (Number.isNaN(a)) return true;
    switch (c.op) {
      case '>':
        return a > b;
      case '>=':
        return a >= b;
      case '<':
        return a < b;
      case '<=':
        return a <= b;
      case '!=':
        return a !== b;
      default:
        return a === b;
    }
  }
  const matches = c.op.includes('~')
    ? new RegExp(`^(?:${v.replace(/^\(\?i\)/, '')})$`, v.startsWith('(?i)') ? 'si' : 's').test(
        own ?? '',
      )
    : (own ?? '') === v;
  return matches !== c.op.startsWith('!');
}

const passesFilter = (f: Filter, labels: ReadonlyMap<string, string>): boolean =>
  f.kind === 'condition'
    ? holds(f, labels.get(f.name))
    : f.join === 'and'
      ? f.items.every((i) => passesFilter(i, labels))
      : f.items.some((i) => passesFilter(i, labels));

const ERROR = '__error__';
const NUMBER = /^[0-9]+(?:\.[0-9]+)?(?:KB)?$/;
/** Whether a line has a text where a number is asked for: it passes, with an error. */
const isOdd = (f: Filter, labels: ReadonlyMap<string, string>): boolean =>
  f.kind === 'group'
    ? f.items.some((i) => isOdd(i, labels))
    : f.value.kind === 'number' && !NUMBER.test(labels.get(f.name) ?? '0');

/** Runs the stages over one line. What can't be read leaves the label `__error__`. */
export function run(q: LogQuery, line: MadeLine): Outcome {
  const labels = new Map([...Object.entries(line.labels), ...Object.entries(line.metadata)]);
  // A name that was taken away is not found again by a parser that takes all it finds.
  const gone = new Set<string>();
  let sameLine = true;
  let passes = (q.selector?.items ?? []).every(
    (m) => m.kind === 'hand' || holds(m, line.labels[m.name]),
  );
  const take = (name: string) => {
    if (labels.delete(name)) gone.add(name);
  };
  for (const s of q.stages) {
    if (s.kind === 'hand') throw new Error(`written by hand: ${q.text}`);
    if (s.kind === 'filter') {
      passes &&= passesFilter(s.filter, labels);
      if (isOdd(s.filter, labels)) labels.set(ERROR, 'LabelFilterErr');
    } else if (s.kind === 'line') {
      const text = sameLine ? line.text : 'x';
      const found = s.values.some((v) =>
        s.op.endsWith('~') ? new RegExp(v.text, 's').test(text) : text.includes(v.text),
      );
      passes &&= found !== s.op.startsWith('!');
    } else {
      // The arguments again from the text: what the reader makes of them is what is tested.
      const [, name = '', rest = ''] =
        /^\|\s*(\w+)\s*(.*)$/s.exec(q.text.slice(s.from, s.to)) ?? [];
      const args = rest.split(/\s*,\s*/).filter((a) => a !== '');
      const parts = args.map((a) => /^(\w+)(?:="?([^"]*)"?)?$/.exec(a) ?? []);
      if (name === 'json' && line.json !== null && sameLine) {
        for (const [, to = '', path] of parts) {
          const v = line.json[path ?? to];
          if (v !== undefined) {
            labels.set(to, v);
            gone.delete(to);
          }
        }
        if (parts.length === 0) {
          for (const [k, v] of Object.entries(line.json)) {
            const outer = k in line.labels || k in line.metadata;
            const to = outer ? `${k}_extracted` : k;
            if (!labels.has(to) && !gone.has(to)) labels.set(to, v);
          }
        }
      } else if (name === 'json') labels.set(ERROR, 'JSONParserErr');
      else if (name === 'unwrap') {
        const own = labels.get(args[0] ?? '');
        if (own === undefined) passes = false;
        else if (!NUMBER.test(own)) labels.set(ERROR, 'SampleExtractionErr');
      } else if (name === 'drop') {
        for (const [, k = '', v] of parts) if (v === undefined || labels.get(k) === v) take(k);
      } else if (name === 'keep') {
        for (const k of [...labels.keys()]) {
          if (
            k !== ERROR &&
            !parts.some(([, n, v]) => n === k && (v === undefined || labels.get(k) === v))
          )
            take(k);
        }
      } else if (name === 'label_format') {
        for (const [, to = '', from = ''] of parts) {
          const v = labels.get(from);
          if (v === undefined) continue;
          take(from);
          labels.set(to, v);
          gone.delete(to);
        }
      } else if (name === 'line_format') sameLine = false;
    }
  }
  return { passes, labels, sameLine };
}

/** The fields that the server would list for a line, with their values: the labels at the end, then those of the text. */
export function fieldsOf(q: LogQuery, line: MadeLine): { field: FieldRef; value: string }[] {
  const { labels, sameLine } = run(q, line);
  const source = (name: string): FieldRef['source'] =>
    name in line.labels ? 'label' : name in line.metadata ? 'metadata' : 'query';
  const out = [...labels]
    .filter(([name, value]) => value !== '' && name !== ERROR)
    .map(([name, value]) => ({
      field: { name, source: source(name), parsers: [] as const },
      value,
    }));
  if (!sameLine || line.json === null) return out;
  const text = Object.entries(line.json)
    .map(([k, value]) => ({
      name: labels.has(k) && source(k) !== 'query' ? `${k}_extracted` : k,
      value,
    }))
    .filter(({ name, value }) => value !== '' && !labels.has(name))
    .map(({ name, value }) => ({
      field: { name, source: 'line', parsers: ['json'] } as const,
      value,
    }));
  return [...out, ...text];
}
