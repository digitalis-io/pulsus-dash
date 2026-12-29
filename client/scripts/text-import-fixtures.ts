/**
 * Writes `wire/fixtures/plan/text-import.json` (#888; SRF-017): random patterns of a source with a text box in them, as
 * the converter (`import/convert.ts`) has them. A row is one that stayed a variable: the source's string with the text
 * written in, before it is read (`source`), our string (`ours`), and what the variables are sent as (`vars`), with
 * the saved text and with one typed later. The server's planner and Go's `regexp` then say whether both find the same
 * (`unit:import-text-places`, Go). `--write` writes the file; without it the committed file is compared and the exit code
 * is 1 when it is stale.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLIENT_ROOT, registerClientHooks } from './engine-fixtures.ts';

export const TEXT_IMPORT_FIXTURE = join(
  CLIENT_ROOT,
  '..',
  'wire',
  'fixtures',
  'plan',
  'text-import.json',
);

const ROWS = 1200;
const PIECES =
  'x x 1 41 .* . ^ $ a| |b ( ) (?: (?i) (?i: (? : + * ? {2} {1,} { } , [ ] [^ [] [[:digit:] - \\ \\\\ \\Q \\E \\x \\p \\0 \\. (?P<'.split(
    ' ',
  );
/** Pieces that leave most patterns an expression. */
const COMMON = 'x .* a| |b (?i) ^ $ b+ 41 [0-9] \\.'.split(' ');
const TEXTS =
  'a ab err a.b 7 41 a|b |b (a|b) (?i)a (?i) (?i:a) x(?i)b ( ) [ab] [^] [](]a|b [)] {2} {2 2} 2 + a+ a* ? ^a a$ \\d \\\\d \\x4 \\p \\. L \\ " `'.split(
    ' ',
  );
/** What a person types who thinks of nothing: a word, and what is one unit however it is put in. */
const LATER = ['ab', '7', 'a.b', '[ab]', '(a|b)', ' é'];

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

/** The source's own writing of a text for a regular expression, apart from the converter's. */
function escapeText(s: string): string {
  let out = '';
  for (const c of s) out += ('\\^$*+?.()|[]{}/'.includes(c) ? '\\' : '') + c;
  return out;
}

interface Def {
  readonly name: string;
  readonly pattern?: boolean;
}

/** The fixture's JSON text from the current sources. */
export async function textImportFixture(): Promise<string> {
  const mod = async (p: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(join(CLIENT_ROOT, 'src', p)).href)) as Record<string, unknown>;
  const { textValue } = (await mod('boards/textValue.ts')) as {
    textValue: (s: string, pattern: boolean) => object | null;
  };
  const { readSource } = (await mod('import/read.ts')) as {
    readSource: (s: string) => Promise<{ readonly ok: boolean; readonly board: object }>;
  };
  const { convertBoard } = (await mod('import/convert.ts')) as {
    convertBoard: (
      s: object,
      answers: ReadonlyMap<string, null>,
    ) => readonly {
      readonly spec: {
        readonly variables?: readonly Def[];
        readonly panels: readonly { readonly query?: { readonly text: string } }[];
      };
    }[];
  };
  const next = mulberry32(8885);
  const pick = (xs: readonly string[]): string => xs[Math.floor(next() * xs.length)] ?? '';
  const some = (xs: readonly string[], most: number): string =>
    Array.from({ length: Math.floor(next() * (most + 1)) }, () => pick(xs)).join('');
  const rows = new Set<string>();
  for (let tries = 0; rows.size < ROWS && tries < 40_000; tries++) {
    const quote = next() < 0.75 ? '`' : '"';
    const ref = next() < 0.25 ? '${q:regex}' : '${q}';
    const other = next() < 0.25 ? '${w}' : '';
    const around = (): string => some(next() < 0.6 ? COMMON : PIECES, 2);
    const [open, close] = next() < 0.2 ? ['(', ')'] : ['', ''];
    const body = around() + open + around() + ref + other + around() + close + around();
    if (body.includes(quote)) continue;
    const saved = { q: some(TEXTS, 2), w: pick(TEXTS) };
    const box = (name: 'q' | 'w'): object => ({
      name,
      type: 'textbox',
      query: saved[name],
      current: { value: saved[name] },
    });
    const start = '{app="a"} |~ ';
    const source = await readSource(
      JSON.stringify({
        title: 'T',
        schemaVersion: 39,
        templating: { list: [box('q'), box('w')] },
        panels: [
          {
            id: 1,
            title: 'P',
            type: 'logs',
            gridPos: { x: 0, y: 0, w: 12, h: 8 },
            datasource: { type: 'loki', uid: 'l' },
            targets: [{ refId: 'A', expr: `${start}${quote}${body}${quote}` }],
          },
        ],
      }),
    );
    if (!source.ok) throw new Error('unreadable');
    const spec = convertBoard(source.board, new Map())[0]?.spec;
    const text = spec?.panels[0]?.query?.text ?? '';
    const q = spec?.variables?.find((v) => v.name === 'q');
    const w = spec?.variables?.find((v) => v.name === 'w');
    // Written in, with its note, or no panel at all.
    if (q === undefined || !text.startsWith(start)) continue;
    // A backslash that is written in, with its note, can be an escape of the source's string with what is after it.
    if (w === undefined && other !== '' && quote === '"' && saved.w.includes('\\')) continue;
    for (const typed of [saved.q, pick(LATER)]) {
      const vars = {
        q: textValue(typed, q.pattern === true),
        ...(w === undefined ? {} : { w: textValue(saved.w, w.pattern === true) }),
      };
      const written = body
        .replace('${q:regex}', () => escapeText(typed))
        .replace('${q}', () => typed)
        .replace('${w}', () => saved.w);
      rows.add(
        JSON.stringify({
          source: quote + written + quote,
          ours: text.slice(start.length),
          vars,
        }),
      );
    }
  }
  return `[\n${[...rows].join(',\n')}\n]\n`;
}

export async function main(argv: readonly string[]): Promise<number> {
  registerClientHooks();
  const text = await textImportFixture();
  if (argv.includes('--write')) {
    writeFileSync(TEXT_IMPORT_FIXTURE, text);
    return 0;
  }
  let committed = '';
  try {
    committed = readFileSync(TEXT_IMPORT_FIXTURE, 'utf8');
  } catch {
    committed = '';
  }
  if (committed === text) return 0;
  console.error(
    'error[text-import-fixtures] wire/fixtures/plan/text-import.json is stale: run `npm run text-import-fixtures -- --write`',
  );
  return 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
