/**
 * Writes `wire/fixtures/plan/text.json` (#888; SRF-017, T07-031): what typed texts are sent as, from
 * `boards/textValue.ts`, and the queries that the client's planner mirror makes of them, in every place a query of
 * either language can have one. The server's planner, panel routes and alert rules must make the same
 * (`unit:text-variable-plan`, Go). Hostile texts have their queries; the random ones, which are seeded, a hash of them.
 * `--write` writes the file; without it the committed file is compared and the exit code is 1 when it is stale.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLIENT_ROOT, registerClientHooks } from './engine-fixtures.ts';

export const TEXT_FIXTURE = join(CLIENT_ROOT, '..', 'wire', 'fixtures', 'plan', 'text.json');

type Lang = 'promql' | 'logql';
type VarValue = { values: string[] } | { all: string };
interface Refusal {
  readonly message: string;
}
interface Plan {
  readonly planned: { readonly query: string };
}
interface PromPrepared {
  readonly substituted: string;
  classify(shape: unknown): { readonly floorMs: number };
  expandedAt(stepMs: number): string | Refusal;
  plan(stepMs: number, shape: unknown, types: object): Plan | Refusal;
}
interface LogsPrepared {
  plan(stepMs: number): Plan | Refusal;
}

/** Each names `$q` once, but the one that has it in two contexts. */
const QUERIES: readonly (readonly [Lang, string])[] = [
  ['promql', 'sum(up{job="$q"})'],
  ['promql', "sum(up{job='a $q b'})"],
  ['promql', 'sum(up{job!=`$q`})'],
  ['promql', 'sum(up{job=~"$q"})'],
  ['promql', "sum(up{job=~'web-$q+'})"],
  ['promql', 'sum(up{job!~`(?i)a|$q`,b="c"})'],
  ['promql', 'sum(up) > $q'],
  ['promql', 'label_replace(sum(up), "a", "$q", "b", ".*")'],
  ['logql', 'sum(count_over_time({app="a"} |= "$q" [1m]))'],
  ['logql', 'sum(count_over_time({app="a"} != `x$q` [1m]))'],
  ['logql', 'sum(count_over_time({app="a"} |~ "$q" [1m]))'],
  ['logql', 'sum(count_over_time({app="a"} !~ `^($q)*$` [1m]))'],
  ['logql', 'sum(count_over_time({app=~"$q",b="c"} [1m]))'],
  ['logql', 'sum(count_over_time({app="a"} |~ "(?i)$q" != "${q}" | json | msg=~"$q" [1m]))'],
  ['logql', 'sum(count_over_time({app="a"} | json | msg="$q" [1m]))'],
  ['logql', 'sum(count_over_time({app="a"} | line_format "$q" [1m]))'],
];

const HOSTILE: readonly string[] = [
  '',
  'timeout',
  ' a  b ',
  'a.b',
  'Größe 😀',
  '"',
  "'",
  '`',
  '\\',
  '\\\\',
  '\\"',
  '"}',
  '"} or up{job="',
  "'} or up{job='",
  '`} or up{job=`',
  '" [1m])) or vector(1) #',
  '"} |= "x',
  '\\"} or up{job=\\"',
  '$q',
  '${q}',
  '$__interval',
  '$__all',
  '$$',
  '{{.x}}',
  '# x',
  '.*',
  '.+',
  '|',
  'a|b',
  'x|.*',
  ')|(.*',
  '(?:a)|(?:.*)',
  '(',
  ')',
  '[',
  ']',
  '[)]',
  '[^',
  '[[:alpha:]',
  '(a|(b))c*',
  '(?i)error',
  '(?i)',
  '(?s-i:.)',
  '(?P<w>a)',
  '(?=a)',
  '(?x)a # )',
  '\\Qa',
  '\\E',
  '\\d+\\.\\d+',
  '\\',
  'a\\',
  '*',
  'a**',
  '{2}',
  'a{2,1}',
  '^$',
  '5',
  '1h30m',
  '1+1',
  '0) or vector(1',
  'NaN',
];

/** mulberry32 (`src/test/random.ts`): a small seeded PRNG. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** What the random texts are made of: whatever ends, opens or escapes something, and little else. */
const PIECES: readonly string[] =
  `" ' \` \\ \\\\ \\Q \\E \\) \\] ( (?: (?i) (?i: (?P<n> (?= ) [ [^ [] ] [: :] [:alpha:] { } | || * + ? . ^ $ $q \${q} , = =~ != # - 0 5m a B é 😀 or`
    .split(' ')
    .concat([' ']);
const RANDOM = 200;

function randomTexts(): string[] {
  const next = mulberry32(888);
  return Array.from({ length: RANDOM }, () =>
    Array.from(
      { length: 1 + Math.floor(next() * 9) },
      () => PIECES[Math.floor(next() * PIECES.length)] ?? '',
    ).join(''),
  );
}

/** The fixture's JSON text from the current sources. */
export async function textPlanFixture(): Promise<string> {
  const mod = async (p: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(join(CLIENT_ROOT, 'src', p)).href)) as Record<string, unknown>;
  const { textValue } = (await mod('boards/textValue.ts')) as {
    textValue: (s: string, pattern: boolean) => VarValue | null;
  };
  const { loadMirror } = (await mod('api/stub/varsCore.ts')) as { loadMirror: () => Promise<void> };
  const prom = (await mod('api/stub/plan.ts')) as {
    prepare: (i: object) => PromPrepared | Refusal;
    floorStep: (stepMs: number, floorMs: number) => number;
  };
  const { stubShape } = (await mod('api/stub/promShape.ts')) as {
    stubShape: (s: string) => unknown;
  };
  const { prepareLogs } = (await mod('api/stub/logsPlan.ts')) as {
    prepareLogs: (i: object) => LogsPrepared | Refusal;
  };
  await loadMirror();

  /** The text that the server sends for `query`, or why it refuses it. */
  const plan = (lang: Lang, query: string, q: VarValue): string | { refused: string } => {
    const inputs = { query, vars: { q }, kind: 'instant', stepMs: 15_000, rate: true };
    const refused = (r: Refusal): { refused: string } => ({ refused: r.message });
    if (lang === 'logql') {
      const p = prepareLogs(inputs);
      if ('message' in p) return refused(p);
      const r = p.plan(15_000);
      return 'message' in r ? refused(r) : r.planned.query;
    }
    const p = prom.prepare(inputs);
    if ('message' in p) return refused(p);
    const step = prom.floorStep(15_000, p.classify(stubShape(p.substituted)).floorMs);
    const e = p.expandedAt(step);
    if (typeof e !== 'string') return refused(e);
    const r = p.plan(step, stubShape(e), {});
    return 'message' in r ? refused(r) : r.planned.query;
  };
  const row = (text: string, pattern: boolean, whole: boolean): object => {
    const sent = textValue(text, pattern);
    if (sent === null) return { text, pattern, sent };
    const planned = QUERIES.map(([lang, query]) => plan(lang, query, sent));
    if (whole) return { text, pattern, sent, planned };
    const all = planned.map((p) => (typeof p === 'string' ? p : `refused: ${p.refused}`));
    const sha256 = createHash('sha256').update(all.join('\n'), 'utf8').digest('hex');
    return { text, pattern, sent, sha256 };
  };
  const rows = [
    ...[false, true].flatMap((pattern) => HOSTILE.map((s) => row(s, pattern, true))),
    ...randomTexts().flatMap((s) => [row(s, false, false), row(s, true, false)]),
  ];
  const lines = (xs: readonly unknown[]): string => xs.map((x) => JSON.stringify(x)).join(',\n');
  return `{"queries":[\n${lines(QUERIES.map(([lang, query]) => ({ lang, query })))}\n],"texts":[\n${lines(rows)}\n]}\n`;
}

export async function main(argv: readonly string[]): Promise<number> {
  registerClientHooks();
  const text = await textPlanFixture();
  if (argv.includes('--write')) {
    writeFileSync(TEXT_FIXTURE, text);
    return 0;
  }
  let committed = '';
  try {
    committed = readFileSync(TEXT_FIXTURE, 'utf8');
  } catch {
    committed = '';
  }
  if (committed === text) return 0;
  console.error(
    'error[text-plan-fixtures] wire/fixtures/plan/text.json is stale: run `npm run text-plan-fixtures -- --write`',
  );
  return 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
