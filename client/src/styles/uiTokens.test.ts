/// <reference types="node" />
/**
 * `unit:ui-token-contrast` (#282; VL-009 thresholds, VL-017): the chrome colour pairs of the visual
 * refresh meet WCAG 2.x contrast in both themes. Translucent colours are composited over the
 * surface beneath them first.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { colour, opacity } from './tokens';

type Theme = 'dark' | 'light';
type Rgb = readonly [number, number, number];

/** A token's hex, or a literal `#RRGGBB`; fails the test (an assertion) when the key is absent. */
function hexOf(theme: Theme, key: string): string {
  if (key.startsWith('#')) return key;
  const v = (colour[theme] as Record<string, string | undefined>)[key];
  expect(v, `${theme}.${key}`).toBeDefined();
  return v ?? '#000000';
}

function rgba(hex: string): [number, number, number, number] {
  const byte = (i: number): number => parseInt(hex.slice(i, i + 2), 16);
  return [byte(1), byte(3), byte(5), hex.length === 9 ? byte(7) / 255 : 1];
}

/** `top` composited over the opaque `base` (sRGB, as browsers blend). */
function over(top: string, base: Rgb): Rgb {
  const [r, g, b, a] = rgba(top);
  return [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a)];
}

/** A colour stack, bottom first: each later colour is composited over the result so far. */
function stack(theme: Theme, ...keys: string[]): Rgb {
  let out: Rgb = [0, 0, 0];
  for (const k of keys) out = over(hexOf(theme, k), out);
  return out;
}

function luminance(c: Rgb): number {
  const ch = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
}

function ratio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** A token opacity; fails the test (an assertion) when the key is absent. */
function alphaOf(key: string): number {
  const v = (opacity as Record<string, number | undefined>)[key];
  expect(v, `opacity.${key}`).toBeDefined();
  return v ?? 0;
}

/** `c` at alpha `a` over the opaque `bg` (the tint pattern's pseudo-element, #282 Part 2a). */
function tint(theme: Theme, bg: string, c: string, a: number): Rgb {
  const base = stack(theme, bg);
  const [r, g, b] = rgba(hexOf(theme, c));
  return [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a)];
}

/** An opaque token `fg` on a tinted composite. */
function onTint(theme: Theme, fg: string, under: Rgb): number {
  return ratio(over(hexOf(theme, fg), under), under);
}

const THEMES: readonly Theme[] = ['dark', 'light'];
/** The opaque surfaces content sits on. */
const B = ['canvas', 'surface-1', 'surface-2', 'surface-hover', 'sidebar'] as const;

/** Asserts `fg` (a stack) against each background stack at `min`. */
function atLeast(theme: Theme, fg: string[], bgs: string[][], min: number): void {
  for (const bg of bgs) {
    const r = ratio(stack(theme, ...bg, ...fg), stack(theme, ...bg));
    expect(r, `${theme}: ${fg.join('/')} on ${bg.join('/')}`).toBeGreaterThanOrEqual(min);
  }
}

/** Asserts two opaque-or-composited stacks differ by `min`. */
function pair(theme: Theme, a: string[], b: string[], min: number): void {
  const r = ratio(stack(theme, ...a), stack(theme, ...b));
  expect(r, `${theme}: ${a.join('/')} vs ${b.join('/')}`).toBeGreaterThanOrEqual(min);
}

describe('unit:ui-token-contrast', () => {
  for (const theme of THEMES) {
    it(`${theme}: field boundaries are at least 3:1 from the fill and every surface beneath`, () => {
      for (const bg of ['field', 'canvas', 'surface-1', 'surface-2', 'sidebar']) {
        pair(theme, ['border-field'], [bg], 3);
      }
      for (const base of ['canvas', 'surface-1']) {
        pair(theme, ['border-field'], [base, 'material-menu'], 3);
      }
    });

    it(`${theme}: surface-1 is opaque (the material fallback)`, () => {
      expect(rgba(hexOf(theme, 'surface-1'))[3]).toBe(1);
    });

    it(`${theme}: text, accent and focus contrast on the surfaces and controls`, () => {
      const bgs = [...B, 'control', 'field'].map((k) => [k]);
      for (const fg of ['text', 'text-muted']) atLeast(theme, [fg], bgs, 4.5);
      atLeast(
        theme,
        ['accent'],
        B.map((k) => [k]),
        4.5,
      );
      atLeast(theme, ['focus'], bgs, 3);
      for (const fill of ['accent-fill', 'accent-pressed'])
        pair(theme, ['text-on-accent'], [fill], 4.5);
    });

    it(`${theme}: text on the materials over any backdrop`, () => {
      for (const material of ['material-bar', 'material-menu']) {
        for (const base of ['canvas', 'surface-1', '#FFFFFF', '#000000']) {
          for (const fg of ['text', 'text-muted']) {
            pair(theme, [base, material, fg], [base, material], 4.5);
          }
        }
      }
    });

    // The tooltip is dark in both themes: its hovered row and key hint are lit by its own sheen.
    it(`${theme}: a chart tooltip's text on the card and on its hovered row`, () => {
      const css = readFileSync('src/charts/ChartFrame.module.css', 'utf8');
      for (const rule of [/\.row\[data-hovered\] \{[^}]*\}/, /\.copyHint > kbd \{[^}]*\}/]) {
        expect(rule.exec(css)?.[0]).toContain('background: var(--tooltip-sheen)');
      }
      for (const base of ['canvas', 'surface-1', 'surface-2', '#000000']) {
        const card = [base, 'tooltip-glass', 'tooltip-sheen'];
        for (const fg of ['tooltip-text', 'tooltip-text-muted'])
          pair(theme, [...card, fg], card, 4.5);
        const row = [...card, 'tooltip-sheen'];
        pair(theme, [...row, 'tooltip-text'], row, 4.5);
      }
    });

    it(`${theme}: the accent-filled menu row, sidebar row and segmented thumb stand out`, () => {
      for (const base of ['canvas', 'surface-1']) {
        pair(theme, ['accent-fill'], [base, 'material-menu'], 3);
      }
      pair(theme, ['accent-fill'], ['sidebar'], 3);
      pair(theme, ['text-on-accent'], ['accent-fill'], 4.5);
      pair(theme, ['accent-fill'], ['field'], 3);
    });
  }

  // State colours as text (glyph and label, VL-003; #284): every state's text variant
  // (`<state>-text`) reaches 4.5:1 on surface-1 and surface-2; the state colour itself, for marks
  // and fills, keeps at least 3:1 there.
  const STATES = ['ok', 'watch', 'degraded', 'failing', 'unknown'] as const;
  for (const theme of THEMES) {
    it(`${theme}: state text reaches 4.5:1 on surface-1 and surface-2 (#284)`, () => {
      for (const st of STATES) {
        atLeast(theme, [`${st}-text`], [['surface-1'], ['surface-2']], 4.5);
      }
    });

    it(`${theme}: state marks keep 3:1 on surface-1 and surface-2`, () => {
      for (const st of STATES) atLeast(theme, [st], [['surface-1'], ['surface-2']], 3);
    });
  }

  // #282 Part 2a: tinted tags and chips (VL-009; labels in `text`, never state colour on a tint).
  const STATE_KEYS = ['ok', 'watch', 'degraded', 'failing', 'unknown'] as const;
  const LEVELS = ['critical', 'error', 'warn', 'info', 'debug', 'trace', 'unknown'] as const;
  for (const theme of THEMES) {
    it(`${theme}: a state tag's glyph and label on its tint`, () => {
      for (const st of STATE_KEYS) {
        const under = tint(theme, 'surface-1', st, alphaOf('tag'));
        expect(
          onTint(theme, `${st}-text`, under),
          `${theme}: ${st} glyph on its tag`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          onTint(theme, 'text', under),
          `${theme}: text on the ${st} tag`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${theme}: a log level tag's text on its tint`, () => {
      for (const lv of LEVELS) {
        const under = tint(theme, 'surface-1', `level-${lv}`, alphaOf('tag'));
        expect(
          onTint(theme, 'text', under),
          `${theme}: text on level-${lv}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${theme}: legend chips keep their text and state glyphs on every series tint`, () => {
      for (let n = 1; n <= 8; n++) {
        const under = tint(theme, 'surface-1', `series-${String(n)}`, alphaOf('chip'));
        for (const fg of ['text', 'text-muted']) {
          expect(
            onTint(theme, fg, under),
            `${theme}: ${fg} on series-${String(n)}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        for (const st of ['watch', 'degraded', 'failing']) {
          expect(
            onTint(theme, `${st}-text`, under),
            `${theme}: ${st}-text on series-${String(n)}`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    });

    it(`${theme}: the board status glyph (failing) on the canvas`, () => {
      pair(theme, ['canvas', 'failing'], ['canvas'], 3);
    });
  }

  // #282 Part 2b (VL-009): the line area stacks 1–4 series tints at chart-area ÷ n over surface-1;
  // every series stroke and every threshold state colour stays at least 3:1 on any such stack.
  for (const theme of THEMES) {
    it(`${theme}: strokes and thresholds keep 3:1 over 1–4 stacked area tints`, () => {
      const series = Array.from({ length: 8 }, (_, k) => `series-${String(k + 1)}`);
      const a = alphaOf('chart-area');
      const subsets = (n: number, from = 0): string[][] =>
        n === 0
          ? [[]]
          : series
              .slice(from)
              .flatMap((c, k) => subsets(n - 1, from + k + 1).map((rest) => [c, ...rest]));
      for (let n = 1; n <= 4; n++) {
        for (const set of subsets(n)) {
          let under = stack(theme, 'surface-1');
          for (const c of set) {
            const [r, g, b] = rgba(hexOf(theme, c));
            const t = a / n;
            under = [
              r * t + under[0] * (1 - t),
              g * t + under[1] * (1 - t),
              b * t + under[2] * (1 - t),
            ];
          }
          for (const fg of [...series, 'watch', 'degraded', 'failing']) {
            expect(
              onTint(theme, fg, under),
              `${theme}: ${fg} over ${set.join('+')}`,
            ).toBeGreaterThanOrEqual(3);
          }
        }
      }
    });
  }
  // Owner decision 2026-12-01 (T25 §4.4, T08 §4.4): the modal surfaces' colour. A solid level or
  // state chip's text, the log line card's text and marks under the level's tint, the query's
  // syntax on the code surface, the Inspector header's text under its tint, and a dialog's title
  // icon on the accent's wash.
  const opacityOf = (theme: Theme, key: string): number =>
    alphaOf(theme === 'light' ? `${key}-light` : key);
  const CHIP_LEVELS = ['critical', 'error', 'warn', 'info', 'debug', 'trace'] as const;
  for (const theme of THEMES) {
    it(`${theme}: a solid level or state chip's text (text-on-tint) reaches 4.5:1`, () => {
      // Debug is drawn grey (`text-muted`), not in its stream hue.
      for (const lv of CHIP_LEVELS.filter((x) => x !== 'debug'))
        pair(theme, ['text-on-tint'], [`level-${lv}`], 4.5);
      pair(theme, ['text-on-tint'], ['text-muted'], 4.5);
      for (const st of STATES) pair(theme, ['text-on-tint'], [`${st}-text`], 4.5);
    });

    it(`${theme}: the log line card's text under every level's tint`, () => {
      for (const lv of CHIP_LEVELS) {
        const under = tint(theme, 'code-surface', `level-${lv}`, opacityOf(theme, 'tint-card'));
        expect(onTint(theme, 'text', under), `${theme}: text on ${lv}`).toBeGreaterThanOrEqual(4.5);
        if (theme === 'dark') {
          // Marks are drawn in the level's colour on dark only (on light they keep `text`).
          expect(
            onTint(theme, `level-${lv}`, under),
            `${theme}: ${lv} mark on its card`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it(`${theme}: the query's syntax on the code surface`, () => {
      for (const syn of ['syn-keyword', 'syn-func', 'syn-string', 'syn-number', 'syn-label'])
        atLeast(theme, [syn], [['code-surface']], 4.5);
      atLeast(theme, ['text', 'text-muted'], [['code-surface']], 4.5);
    });

    // unit:query-token-contrast (VL-030)
    it(`${theme}: the kinds of things in a query, as text, as a filled row and as icons`, () => {
      const words = ['query-metric', 'query-label', 'query-value', 'query-function'];
      const marks = ['query-gauge', 'query-histogram'];
      atLeast(theme, words, [['surface-1'], ['surface-2'], ['code-surface']], 4.5);
      atLeast(theme, marks, [['surface-1'], ['surface-2']], 3);
      for (const k of [...words, ...marks]) {
        pair(theme, ['query-on'], [k], 4.5);
        // The icon in its square, also of a chosen row.
        const square = tint(theme, 'surface-1', k, alphaOf('query-chip'));
        expect(onTint(theme, k, square), `${theme}: ${k} icon`).toBeGreaterThanOrEqual(3);
        expect(onTint(theme, 'text', square), `${theme}: text on ${k}`).toBeGreaterThanOrEqual(4.5);
      }
      for (const k of words) {
        // The words of a head begin 13 px down its 42, where the tint has faded by a fifth.
        const head = tint(theme, 'surface-1', k, alphaOf('query-head') * 0.814);
        for (const c of [k, 'text', 'text-muted'])
          expect(
            onTint(theme, c, head),
            `${theme}: ${c} on the head of ${k}`,
          ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${theme}: the Inspector header's text under the accent's tint and glow`, () => {
      const accents = [
        ...CHIP_LEVELS.map((lv) => (lv === 'debug' ? 'text-muted' : `level-${lv}`)),
        ...Array.from({ length: 8 }, (_, k) => `series-${String(k + 1)}`),
        'accent',
      ];
      // The flat tint, then the glow at its strongest (the corner) over it.
      const over2 = (base: Rgb, c: string, a: number): Rgb => {
        const [r, g, b] = rgba(hexOf(theme, c));
        return [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a)];
      };
      for (const c of accents) {
        const under = over2(
          tint(theme, 'surface-1', c, opacityOf(theme, 'tint-header')),
          c,
          opacityOf(theme, 'tint-glow'),
        );
        expect(onTint(theme, 'text', under), `${theme}: text on ${c}`).toBeGreaterThanOrEqual(4.5);
        expect(
          onTint(theme, 'text-muted', under),
          `${theme}: text-muted on ${c}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${theme}: a board section's title, count, swatch and chevron on its hue's wash`, () => {
      // The strongest tint a title strip shows: the well, the tray's tint, the strip's own flat
      // tint, then its wash from the left at its strongest.
      const over2 = (base: Rgb, c: string, a: number): Rgb => {
        const [r, g, b] = rgba(hexOf(theme, c));
        return [r * a + base[0] * (1 - a), g * a + base[1] * (1 - a), b * a + base[2] * (1 - a)];
      };
      for (let k = 1; k <= 6; k++) {
        const hue = `section-hue-${String(k)}`;
        let under = tint(theme, 'section-well', hue, opacityOf(theme, 'section-tint'));
        under = over2(under, hue, opacityOf(theme, 'section-tint'));
        under = over2(under, hue, opacityOf(theme, 'section-bar'));
        expect(onTint(theme, 'text', under), `${theme}: text on ${hue}`).toBeGreaterThanOrEqual(
          4.5,
        );
        expect(
          onTint(theme, 'text-muted', under),
          `${theme}: text-muted on ${hue}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(onTint(theme, hue, under), `${theme}: ${hue} glyph`).toBeGreaterThanOrEqual(3);
      }
    });

    it(`${theme}: a dialog's title icon and text on the accent's wash`, () => {
      pair(theme, ['surface-1', 'accent-wash', 'accent'], ['surface-1', 'accent-wash'], 3);
      pair(theme, ['surface-1', 'accent-wash', 'text'], ['surface-1', 'accent-wash'], 4.5);
    });
  }
});

describe('disabled buttons (#763 review r1)', () => {
  // The label is `--text-muted` in every variant; the fill is the variant's own, if it sets one.
  const css = readFileSync(join(process.cwd(), 'src', 'kit', 'Button.module.css'), 'utf8');
  const fillOf = (selector: string): string | undefined => {
    const at = css.indexOf(`\n${selector} {`);
    const block = at < 0 ? '' : css.slice(at, css.indexOf('}', at));
    return [...block.matchAll(/background:[^;]*var\(--([\w-]+)\);/gs)].at(-1)?.[1];
  };

  it.each(['dark', 'light'] as const)('%s: a disabled primary button can be read', (theme) => {
    const fill = fillOf('.primary[data-disabled]') ?? fillOf('.primary') ?? '';
    const got = ratio(stack(theme, 'text-muted'), stack(theme, fill));
    expect(got, `text-muted on ${fill}`).toBeGreaterThanOrEqual(4.5);
  });
});

/** A colour in OKLab, where a distance follows what the eye tells apart. */
function oklab(theme: Theme, key: string): Rgb {
  const [r, g, b] = rgba(hexOf(theme, key))
    .slice(0, 3)
    .map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [
    number,
    number,
    number,
  ];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

describe.each(['dark', 'light'] as const)('the contact point kinds, %s (#763, #756)', (theme) => {
  const css = readFileSync(
    join(process.cwd(), 'src/pages/alerts/shared/KindIcon.module.css'),
    'utf8',
  );
  const kinds = [...css.matchAll(/--kind-hue: var\(--([\w-]+)\)/g)]
    .map((m) => m[1] ?? '')
    .filter((k) => k !== 'text-muted');
  const apart = (a: string, b: string): number =>
    Math.hypot(...oklab(theme, a).map((v, i) => v - (oklab(theme, b)[i] ?? 0)));

  it('carry their icon at 4.5:1 and are told apart', () => {
    expect(kinds).toHaveLength(8);
    for (const [i, k] of kinds.entries()) {
      expect(ratio(stack(theme, k), stack(theme, 'text-on-tint')), k).toBeGreaterThanOrEqual(4.5);
      for (const other of kinds.slice(i + 1)) {
        expect(apart(k, other), `${k} and ${other}`).toBeGreaterThanOrEqual(0.09);
      }
    }
  });

  it.each(['kind-indigo', 'kind-fuchsia'])('%s is no state', (kind) => {
    for (const s of ['ok', 'watch', 'degraded', 'failing', 'unknown']) {
      expect(apart(kind, s), s).toBeGreaterThanOrEqual(0.15);
    }
  });
});
