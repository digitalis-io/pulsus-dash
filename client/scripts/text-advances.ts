/**
 * `engine/fixtures/text-advances.json` (#69 Part 1, plan §5 `unit:text-shape`): the advance of every
 * string of `text-strings.json` in Inter and JetBrains Mono at 11 and 12 px, as the pinned
 * Playwright Chromium measures it (`measureText` on a canvas of a blank test page, the fixture's
 * only use of a 2D context). Each face is the repository's own font file, with the Noto fallback
 * faces after it in the engine's chain order (Noto Sans, Symbols 2, Math, CJK), so the browser and the
 * engine fall back to the same faces.
 *
 *   node scripts/text-advances.ts   (Node 24.22.3, the pinned Playwright Chromium)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, '..', 'engine', 'fixtures');
const FONTS = join(ROOT, 'src', 'assets', 'fonts');

const FACES: [string, string][] = [
  ['Inter Variable', join(FONTS, 'inter-latin-wght-normal.woff2')],
  ['JetBrains Mono Variable', join(FONTS, 'jetbrains-mono-latin-wght-normal.woff2')],
  ['Noto Sans', join(FONTS, 'fallback', 'noto-sans.woff2')],
  ['Noto Sans Symbols 2', join(FONTS, 'fallback', 'noto-sans-symbols-2.woff2')],
  ['Noto Sans Math', join(FONTS, 'fallback', 'noto-sans-math.woff2')],
  ['Noto Sans CJK', join(FONTS, 'fallback', 'noto-sans-cjk.woff2')],
];
const CHAIN = '"Noto Sans", "Noto Sans Symbols 2", "Noto Sans Math", "Noto Sans CJK"';

export async function main(): Promise<void> {
  const strings = JSON.parse(readFileSync(join(FIXTURES, 'text-strings.json'), 'utf8')) as string[];
  const css = FACES.map(
    ([family, file]) =>
      `@font-face { font-family: "${family}"; src: url(data:font/woff2;base64,${readFileSync(file).toString('base64')}) format("woff2"); }`,
  ).join('\n');
  // Unhinted (fractional) advances, as macOS and Windows lay text out; Linux's hinting would round
  // every glyph advance to whole pixels.
  const browser = await chromium.launch({ args: ['--font-render-hinting=none'] });
  try {
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><style>${css}</style><body></body>`);
    const rows = await page.evaluate(
      async ({ strings, chain }) => {
        const families = [
          ['Inter', 'Inter Variable'],
          ['JetBrains Mono', 'JetBrains Mono Variable'],
        ] as const;
        for (const [, f] of families) {
          for (const size of [11, 12]) await document.fonts.load(`${String(size)}px "${f}"`, 'a');
        }
        for (const f of ['Noto Sans', 'Noto Sans Symbols 2', 'Noto Sans Math', 'Noto Sans CJK']) {
          await document.fonts.load(`12px "${f}"`, 'Ωм✓東∞');
        }
        const ctx = document.createElement('canvas').getContext('2d');
        if (ctx === null) throw new Error('no 2D context');
        const out: { text: string; font: string; size: number; advance: number }[] = [];
        for (const [name, f] of families) {
          for (const size of [11, 12]) {
            ctx.font = `${String(size)}px "${f}", ${chain}`;
            for (const text of strings) {
              out.push({ text, font: name, size, advance: ctx.measureText(text).width });
            }
          }
        }
        return out;
      },
      { strings, chain: CHAIN },
    );
    const text = `[\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]\n`;
    writeFileSync(join(FIXTURES, 'text-advances.json'), text);
    console.log(`text-advances.json: ${String(rows.length)} rows`);
  } finally {
    await browser.close();
  }
}

if (import.meta.main) await main();
