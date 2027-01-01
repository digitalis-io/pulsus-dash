/**
 * `unit:scroll-bars` (VL-029): every scroll bar has the one look of `global.css`. In Chromium a
 * `scrollbar-width` or a `scrollbar-color` on an element replaces it with the browser's own bar, so
 * no other style sheet sets them, nor a `::-webkit-scrollbar`. Three hide their bar: the board tree draws
 * the same one over its rows, the values of a log field scroll within a list that has one, and the levels
 * of the log volume are one line in the head of their section.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const SHARED = 'styles/global.css';
const HIDDEN: readonly string[] = [
  'shell/tree/TreeScroller.module.css',
  'pages/explore/logs/LogFields.module.css',
  'pages/explore/logs/LogResults.module.css',
];

const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) =>
  f.endsWith('.css'),
);

const hides = (r: postcss.Rule): boolean =>
  r.nodes.length === 1 && r.nodes[0]?.toString() === 'display: none';

function own(file: string): string[] {
  const found: string[] = [];
  const root = postcss.parse(readFileSync(join(SRC, file), 'utf8'));
  root.walkDecls(/^scrollbar-(width|color)$/, (d) => {
    if (!(HIDDEN.includes(file) && d.value === 'none')) found.push(`${file}: ${d.toString()}`);
  });
  root.walkRules(/::-webkit-scrollbar/, (r) => {
    if (!(HIDDEN.includes(file) && hides(r))) found.push(`${file}: ${r.selector}`);
  });
  return found;
}

describe('unit:scroll-bars', () => {
  it('no style sheet but global.css styles a scroll bar', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((f) => f !== SHARED).flatMap(own)).toEqual([]);
  });

  it('global.css sets scrollbar-width only for engines without ::-webkit-scrollbar', () => {
    const outside: string[] = [];
    postcss
      .parse(readFileSync(join(SRC, SHARED), 'utf8'))
      .walkDecls(/^scrollbar-(width|color)$/, (d) => {
        const at = d.parent?.parent;
        const params = at?.type === 'atrule' ? (at as postcss.AtRule).params : '';
        if (params !== 'not selector(::-webkit-scrollbar)') outside.push(d.toString());
      });
    expect(outside).toEqual([]);
  });
});
