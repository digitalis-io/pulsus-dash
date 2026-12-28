/// <reference types="node" />
/** Every value of every board fixture that is one of a list, replaced by one that no version has (#888). */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BoardSpec, PanelSpec } from '../api/types';

const DIR = join(process.cwd(), '..', 'api', 'fixtures', 'board-spec');
export const LATER = 'future';

export const boardFixtures = (): readonly (readonly [string, BoardSpec])[] =>
  readdirSync(DIR)
    .filter((f) => /^v\d+-.*\.json$/.test(f))
    .sort()
    .map((f) => [f, JSON.parse(readFileSync(join(DIR, f), 'utf8')) as BoardSpec]);

/**
 * The members whose text is a person's, or has a form and no list: a name, a query, a pattern, a time. **A new
 * member with a list of values doesn't belong here**, and the tests fail until its rule asks `listed`.
 */
const FREE = [
  ...['title', 'description', 'id', 'label', 'text', 'name', 'content', 'pattern', 'legendFormat'],
  ...[
    'minStep',
    'dataInterval',
    'timeZone',
    'from',
    'to',
    'tz',
    'tags',
    'tag',
    'default',
    'values',
  ],
  ...['allValue', 'noValue', 'displayName', 'suffix', 'stackGroup', 'categoryBy', 'groupBy'],
  ...['joinBy', 'rowLabels', 'url', 'field', 'expr', 'country', 'lat', 'lon'],
];
/** `options.query` of a board list is a search text; a member of an object has its own name. */
const isFree = (path: readonly string[]): boolean => {
  const name = path.filter((k) => !/^\d+$/.test(k)).at(-1) ?? '';
  return FREE.includes(name) || (name === 'query' && path.at(-2) === 'options');
};

export interface NewerCase {
  /** `v26-gauge.json gauge/vis/options/reducer`: its place without numbers, under its panel's kind. */
  readonly name: string;
  readonly spec: BoardSpec;
  /** The panel with the value, if it is a panel's. */
  readonly panel: PanelSpec | null;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;

/** One case for each place, in the first fixture that has it. */
export function newerCases(): readonly NewerCase[] {
  const out = new Map<string, NewerCase>();
  for (const [file, spec] of boardFixtures()) {
    const walk = (at: unknown, path: readonly string[], panel: PanelSpec | null): void => {
      if (!isRec(at)) return;
      for (const [k, v] of Object.entries(at)) {
        const here = [...path, k];
        const inside = path.at(-1) === 'panels' ? (v as PanelSpec) : panel;
        if (typeof v !== 'string') {
          walk(v, here, inside);
          continue;
        }
        if (isFree(here)) continue;
        const own = here.slice(here.lastIndexOf('panels') + (inside === null ? 1 : 2));
        const place = `${inside?.vis.kind ?? 'board'}/${own.filter((x) => !/^\d+$/.test(x)).join('/')}`;
        if (out.has(place)) continue;
        at[k] = LATER;
        out.set(place, {
          name: `${file} ${place}`,
          spec: structuredClone(spec),
          panel: structuredClone(inside),
        });
        at[k] = v;
      }
    };
    walk(spec, [], null);
  }
  return [...out.values()];
}
