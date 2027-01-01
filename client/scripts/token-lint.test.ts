import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DRAW_THEIR_OWN, type KitSurfaceLists } from './lib/kitSurfaces.ts';
import { lintCss, lintSurfaces, lintTokens } from './token-lint.ts';

const fixtures = fileURLToPath(new URL('./__fixtures__/token-lint/', import.meta.url));
const clientRoot = fileURLToPath(new URL('..', import.meta.url));

const NONE = { boxes: [], hues: [] };

async function findings(root: string): Promise<string[]> {
  // The list is that of the real tree.
  const list = await (root === clientRoot ? lintTokens(root) : lintTokens(root, NONE));
  return [...new Set(list.map((f) => `${f.rule} ${f.file}:${String(f.line ?? 0)}`))].sort();
}

function at(rule: string, file: string, lines: number[]): string[] {
  return lines.map((l) => `${rule} ${file}:${String(l)}`);
}

const bad = await findings(`${fixtures}bad`);
function only(file: string): string[] {
  return bad.filter((f) => f.split(' ')[1]?.startsWith(`${file}:`));
}

describe('token-lint colour (T05-002)', () => {
  it('reports hex, rgb() and named colours in CSS and TS', () => {
    expect(only('src/shell/Hex.module.css')).toEqual(
      at('colour-literal', 'src/shell/Hex.module.css', [1, 2, 3, 4]),
    );
    expect(only('src/shell/rgb.tsx')).toEqual(at('colour-literal', 'src/shell/rgb.tsx', [1]));
    expect(only('src/state/hex.ts')).toEqual(at('colour-literal', 'src/state/hex.ts', [1]));
    expect(only('src/shell/Named.module.css')).toEqual(
      at('colour-literal', 'src/shell/Named.module.css', [1]),
    );
  });
});

describe('token-lint size and duration (T05-002)', () => {
  it('reports sizes and durations in CSS and UI TS', () => {
    expect(only('src/shell/Size.module.css')).toEqual(
      at('size-literal', 'src/shell/Size.module.css', [1, 2]),
    );
    expect(only('src/kit/size.tsx')).toEqual(at('size-literal', 'src/kit/size.tsx', [1, 2, 3]));
    expect(only('src/shell/Duration.module.css')).toEqual(
      at('duration-literal', 'src/shell/Duration.module.css', [1, 2]),
    );
    expect(only('src/pages/duration.ts')).toEqual(
      at('duration-literal', 'src/pages/duration.ts', [1, 2]),
    );
  });
});

describe('token-lint state tokens (T05-002)', () => {
  it('reports every form of state-token use, computed names and suppressions', () => {
    expect(only('src/shell/Badge.module.css')).toEqual(
      [
        ...at('state-token', 'src/shell/Badge.module.css', [1, 2, 3, 4, 5, 6, 7, 8]),
        ...at('colour-literal', 'src/shell/Badge.module.css', [2]),
      ].sort(),
    );
    expect(only('src/pages/state.ts')).toEqual(
      [
        ...at('state-token', 'src/pages/state.ts', [1, 2, 3, 4]),
        ...at('colour-literal', 'src/pages/state.ts', [4]),
        ...at('computed-token-name', 'src/pages/state.ts', [5]),
      ].sort(),
    );
    expect(only('src/pages/suppressed.ts')).toEqual(
      at('suppressed-token-rule', 'src/pages/suppressed.ts', [1]),
    );
  });
});

describe('token-lint motion source (VL-016 as amended, T08-029)', () => {
  it('reports a reduced-motion media query or query string outside theme/motion', () => {
    expect(only('src/shell/Motion.module.css')).toEqual(
      at('motion-source', 'src/shell/Motion.module.css', [1, 6]),
    );
    expect(only('src/pages/motion.ts')).toEqual(at('motion-source', 'src/pages/motion.ts', [1, 2]));
  });
});

describe('token-lint allowed', () => {
  it('reports nothing for the allowed forms', async () => {
    expect(await findings(`${fixtures}good`)).toEqual([]);
  });
});

describe('token-lint real tree', () => {
  // Lints the whole tree (about 4 s alone): the default 5 s is too tight beside the other files.
  it('reports nothing for src/', async () => {
    expect(await findings(clientRoot)).toEqual([]);
  }, 30_000);
});

describe('unit:shadow-token (VL-004)', () => {
  const shadows = (value: string): number =>
    lintCss('src/kit/X.module.css', `.x {\n  box-shadow: ${value};\n}\n`).filter(
      (f) => f.rule === 'shadow-token',
    ).length;

  it('reports a drop shadow that is not an elevation token', () => {
    expect(shadows('0 2px 6px var(--backdrop)')).toBe(1);
    expect(shadows('var(--elevation-1), 0 1px 2px var(--x)')).toBe(1);
    expect(shadows('var(--elevation-4)')).toBe(1);
  });

  it('allows the elevation tokens, none, inset bars and spread-only rings', () => {
    expect(shadows('var(--elevation-2)')).toBe(0);
    // #282 Part 2a: the card and the failing panel's state elevation.
    expect(shadows('var(--elevation-card)')).toBe(0);
    expect(shadows('var(--elevation-state)')).toBe(0);
    expect(shadows('none')).toBe(0);
    expect(shadows('inset 2px 0 0 var(--accent)')).toBe(0);
    expect(shadows('0 0 0 var(--size-focus-ring) var(--selection)')).toBe(0);
  });

  it('names the rule in its message', () => {
    const [f] = lintCss(
      'src/kit/X.module.css',
      '.x { box-shadow: 0 2px 6px var(--backdrop); }',
    ).filter((x) => x.rule === 'shadow-token');
    expect(f?.message).toBe('drop shadows come only from the elevation tokens (VL-004)');
  });
});

describe('unit:kit-surface (T08 §4.7)', () => {
  const PAGE = 'src/pages/X.module.css';
  const BOX = '.x {\n  background: var(--material-card), var(--surface-1);\n}\n';
  const HEAD = '.x {\n  --hue: var(--section-hue-3);\n}\n';
  const said = (file: string, text: string, lists: KitSurfaceLists = NONE) =>
    lintSurfaces([{ file, text }], lists).map((f) => `${f.rule} ${f.file}:${String(f.line ?? 0)}`);

  it('a page draws no card and no head of a section itself', () => {
    expect(said(PAGE, BOX)).toEqual([`kit-surface ${PAGE}:2`]);
    expect(said(PAGE, '.x {\n  box-shadow: var(--y, var(--elevation-card));\n}')).toEqual([
      `kit-surface ${PAGE}:2`,
    ]);
    expect(said(PAGE, HEAD)).toEqual([`kit-surface ${PAGE}:2`]);
  });

  it('the kit does, and whatever is in a section has its hue', () => {
    expect(said('src/kit/X.module.css', `${BOX}${HEAD}`)).toEqual([]);
    expect(said(PAGE, '.x { color: var(--section-hue, var(--accent)); }')).toEqual([]);
  });

  it('who is listed may, each for its own, and only as long as it does', () => {
    expect(said(PAGE, BOX, { boxes: [PAGE], hues: [] })).toEqual([]);
    expect(said(PAGE, HEAD, { boxes: [], hues: [PAGE] })).toEqual([]);
    expect(said(PAGE, HEAD, { boxes: [PAGE], hues: [] })).toEqual([
      `kit-surface ${PAGE}:2`,
      `kit-surface ${PAGE}:0`,
    ]);
    expect(said(PAGE, '.x { color: var(--text); }', { boxes: [PAGE], hues: [] })).toEqual([
      `kit-surface ${PAGE}:0`,
    ]);
    expect(lintSurfaces([], { boxes: [PAGE], hues: [] })).toHaveLength(1);
  });

  it('the pieces of a card in one rule are a card too, and so is a class of a sheet that is listed', () => {
    const PIECES =
      '.x {\n  border: 1px solid var(--hairline);\n  background: var(--surface-1);\n  box-shadow: var(--elevation-1);\n}\n';
    expect(said(PAGE, PIECES)).toEqual([`kit-surface ${PAGE}:4`]);
    expect(said(PAGE, PIECES, { boxes: [PAGE], hues: [] })).toEqual([]);
    // Something that hangs over the page is no card.
    expect(said(PAGE, PIECES.replace('elevation-1', 'elevation-3'))).toEqual([]);
    const OTHER = 'src/pages/a/Y.module.css';
    const lists = { boxes: [OTHER], hues: [] };
    const taken = (from: string) =>
      lintSurfaces(
        [
          { file: OTHER, text: BOX },
          { file: PAGE, text: `.x {\n  composes: card from '${from}';\n}\n` },
        ],
        lists,
      ).map((f) => `${f.file}:${String(f.line ?? 0)}`);
    expect(taken('./a/Y.module.css')).toEqual([`${PAGE}:2`]);
    expect(taken('../kit/Panel.module.css')).toEqual([]);
  });

  it('none is added to the lists: the numbers go down', () => {
    expect(DRAW_THEIR_OWN.boxes.length).toBe(16);
    expect(DRAW_THEIR_OWN.hues.length).toBe(7);
  });
});
