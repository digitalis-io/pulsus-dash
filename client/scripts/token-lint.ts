/**
 * `ci:token-lint` (T01-010, T02-004, VL-021): no colour, size or duration literal and no state
 * colour outside the generated tokens and `theme/stateEncoding`; in CSS, drop shadows come only
 * from the elevation tokens (`shadow-token`, VL-004 as amended); reduced motion is read only
 * through `theme/motion` (`motion-source`, T08-029: no `prefers-reduced-motion` media query in a
 * style sheet, no such query string in TypeScript elsewhere); boxes and the heads of sections are drawn
 * in `src/kit` alone (`kit-surface`, T08 §4.7; `scripts/lib/kitSurfaces.ts`). Parsers only, no regex over
 * source text: CSS through `postcss` and `scripts/lib/tokenValue.ts`; TypeScript through ESLint with
 * the rules of `eslint/tokens-plugin.ts`.
 *
 * Usage: node scripts/token-lint.ts [root]   (root defaults to the client directory)
 * Exit: 0 no findings, 1 findings, 2 a file does not parse.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import postcss, { type Declaration, type Root } from 'postcss';
import valueParser from 'postcss-value-parser';
import tseslint from 'typescript-eslint';
import tokens, { TOKEN_RULE_IDS } from '../eslint/tokens-plugin.ts';
import {
  BOX,
  DRAW_THEIR_OWN,
  GROUND,
  HEAD,
  RAISED,
  type KitSurfaceLists,
} from './lib/kitSurfaces.ts';
import { InputError, runCli, type Finding } from './lib/report.ts';
import {
  breaksShadowToken,
  classifyValue,
  MOTION_MESSAGE,
  MOTION_SOURCE,
  SHADOW_MESSAGE,
  TOKEN_MESSAGES,
  type TokenRule,
} from './lib/tokenValue.ts';

const CLIENT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GENERATED = new Set([
  'src/styles/tokens.css',
  'src/styles/tokens.ts',
  'src/styles/measures.ts',
]);
const STATE_ENCODING_CSS = 'src/theme/stateEncoding.module.css';
const UI_DIRS = /^src\/(?:app|shell|kit|pages|theme)\//;
const AT_RULE_RULES: ReadonlySet<TokenRule> = new Set(['state-token', 'colour-literal']);

function walk(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
}

/** Source files under `<root>/src`, relative to root with `/` separators. */
export function sourceFiles(root: string): string[] {
  const all: string[] = [];
  walk(join(root, 'src'), all);
  return all
    .map((p) => relative(root, p).split(sep).join('/'))
    .filter((p) => /\.(?:css|ts|tsx)$/.test(p))
    .filter((p) => !GENERATED.has(p) && !/\.test\.tsx?$/.test(p))
    .sort();
}

const parse = (file: string, text: string): Root => {
  try {
    return postcss.parse(text, { from: file });
  } catch (e) {
    throw new InputError(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/** The custom properties that a value reads, in fallbacks and functions too. */
function read(value: string): string[] {
  const names: string[] = [];
  valueParser(value).walk((n) => {
    if (n.type === 'word' && n.value.startsWith('--')) names.push(n.value);
  });
  return names;
}

/** The sheet that `composes` takes a class from, as the lists write it; null: none. */
function composedFrom(file: string, d: Declaration): string | null {
  if (d.prop !== 'composes') return null;
  const last = valueParser(d.value).nodes.findLast((n) => n.type === 'string');
  return last === undefined ? null : posix.join(posix.dirname(file), last.value);
}

/** An elevation in a rule that has the ground of a card as well: said once, of the elevation. */
function isRaisedCard(d: Declaration, names: readonly string[]): boolean {
  if (d.prop !== 'box-shadow' || !names.some((n) => RAISED.test(n))) return false;
  return (
    d.parent?.nodes.some(
      (x) =>
        x.type === 'decl' &&
        (x.prop === 'background' || x.prop === 'background-color') &&
        read(x.value).some((n) => GROUND.test(n)),
    ) === true
  );
}

/** Boxes and heads that a page draws by itself, and files that are listed for it and don't (`kit-surface`). */
export function lintSurfaces(
  sheets: readonly { readonly file: string; readonly text: string }[],
  lists: KitSurfaceLists,
): Finding[] {
  const findings: Finding[] = [];
  const kinds = [
    [BOX, lists.boxes, 'a card or a panel is drawn in src/kit: use Card, Panel or Section'],
    [HEAD, lists.hues, 'the head of a section is drawn in src/kit: use Section with its hue'],
  ] as const;
  const needed = kinds.map(() => new Set<string>());
  for (const { file, text } of sheets) {
    if (file.startsWith('src/kit/')) continue;
    parse(file, text).walkDecls((d) => {
      const names = read(d.value);
      const from = composedFrom(file, d);
      kinds.forEach(([what, listed, message], k) => {
        const isDrawn =
          names.some((n) => what.test(n)) ||
          (from !== null && listed.includes(from)) ||
          (what === BOX && isRaisedCard(d, names));
        if (!isDrawn) return;
        needed[k]?.add(file);
        if (listed.includes(file)) return;
        const line = d.source?.start?.line;
        findings.push({
          rule: 'kit-surface',
          file,
          ...(line === undefined ? {} : { line }),
          message,
        });
      });
    });
  }
  kinds.forEach(([, listed], k) => {
    for (const file of listed)
      if (needed[k]?.has(file) !== true)
        findings.push({
          rule: 'kit-surface',
          file,
          message: 'it draws none of its own any more: take it from scripts/lib/kitSurfaces.ts',
        });
  });
  return findings;
}

/** The CSS pass: every declaration value and every at-rule's params. */
export function lintCss(file: string, text: string): Finding[] {
  const root = parse(file, text);
  const findings: Finding[] = [];
  const add = (
    rules: Set<TokenRule>,
    line: number | undefined,
    only?: ReadonlySet<TokenRule>,
  ): void => {
    for (const rule of rules) {
      if (only !== undefined && !only.has(rule)) continue;
      if (rule === 'state-token' && file === STATE_ENCODING_CSS) continue;
      findings.push({
        rule,
        file,
        ...(line === undefined ? {} : { line }),
        message: TOKEN_MESSAGES[rule],
      });
    }
  };
  root.walkDecls((d) => {
    add(classifyValue(d.value), d.source?.start?.line);
    if (d.prop.toLowerCase() === 'box-shadow' && breaksShadowToken(d.value)) {
      const line = d.source?.start?.line;
      findings.push({
        rule: 'shadow-token',
        file,
        ...(line === undefined ? {} : { line }),
        message: SHADOW_MESSAGE,
      });
    }
  });
  root.walkAtRules((a) => {
    add(classifyValue(a.params), a.source?.start?.line, AT_RULE_RULES);
    if (a.params.toLowerCase().includes(MOTION_SOURCE)) {
      const line = a.source?.start?.line;
      findings.push({
        rule: 'motion-source',
        file,
        ...(line === undefined ? {} : { line }),
        message: MOTION_MESSAGE,
      });
    }
  });
  return findings;
}

/** The TypeScript pass: ESLint with only the token rules, inline configuration ignored. */
export async function lintTs(root: string, files: readonly string[]): Promise<Finding[]> {
  if (files.length === 0) return [];
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ['**/*.ts', '**/*.tsx'],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: { ecmaFeatures: { jsx: true }, sourceType: 'module' },
        },
        linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' },
        plugins: { tokens },
        rules: Object.fromEntries(TOKEN_RULE_IDS.map((id) => [id, 'error'])),
      },
    ],
  });
  const results = await eslint.lintFiles(files.map((f) => join(root, f)));
  const findings: Finding[] = [];
  for (const r of results) {
    const file = relative(root, r.filePath).split(sep).join('/');
    for (const m of r.messages) {
      if (m.fatal === true) throw new InputError(`${file}:${String(m.line)}: ${m.message}`);
      if (m.ruleId?.startsWith('tokens/') !== true) continue;
      const rule = m.ruleId.slice('tokens/'.length);
      if ((rule === 'size-literal' || rule === 'duration-literal') && !UI_DIRS.test(file)) continue;
      findings.push({ rule, file, line: m.line, message: m.message });
    }
  }
  return findings;
}

export async function lintTokens(
  rootDir: string,
  lists: KitSurfaceLists = DRAW_THEIR_OWN,
): Promise<Finding[]> {
  const root = resolve(rootDir);
  const files = sourceFiles(root);
  const sheets = files
    .filter((x) => x.endsWith('.css'))
    .map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }));
  const findings = sheets.flatMap((s) => lintCss(s.file, s.text));
  findings.push(...lintSurfaces(sheets, lists));
  findings.push(
    ...(await lintTs(
      root,
      files.filter((x) => !x.endsWith('.css')),
    )),
  );
  return findings.sort((a, b) =>
    a.file === b.file ? (a.line ?? 0) - (b.line ?? 0) : a.file < b.file ? -1 : 1,
  );
}

if (import.meta.main) await runCli(() => lintTokens(resolve(process.argv[2] ?? CLIENT_ROOT)));
