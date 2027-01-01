/**
 * unit:slim-packages (#777): each swapped import is one the installed package still makes, the
 * stand-in exists, and what the app gets through it equals what the package gives.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCalendar, DateFormatter } from '@internationalized/date';
import { describe, expect, it } from 'vitest';
import CommonmarkRenderer from '../src/slim/commonmarkRenderer.ts';
import { createCalendar as slimCalendar } from '../src/slim/createCalendar.ts';
import { HTTPPrometheusClient } from '../src/slim/promqlClient.ts';
import ResizableBox from '../src/slim/resizableBox.ts';
import { slimPackages, SWAPS } from './slimPackages.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Every `import … from` and `require` of the scripts under a package directory. */
function imports(dir: string): [importer: string, source: string][] {
  return readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.m?js$/.test(f))
    .flatMap((f) => {
      const file = join(root, dir, f);
      const text = readFileSync(file, 'utf8');
      return [...text.matchAll(/(?:from\s*|require\()["']([^"']+)["']/g)].map(
        (m): [string, string] => [file, m[1] ?? ''],
      );
    });
}

describe('unit:slim-packages', () => {
  const all = [
    'node_modules/@internationalized/date/dist',
    'node_modules/@prometheus-io/codemirror-promql/dist/esm',
    'node_modules/react-resizable',
    'node_modules/commonmark/lib',
  ].flatMap(imports);

  it.each(SWAPS.map((s) => [s.to, s] as const))('%s: the package makes the import', (to, s) => {
    expect(all.some(([f, source]) => s.importer.test(f) && s.source.test(source))).toBe(true);
    expect(existsSync(join(root, to))).toBe(true);
  });

  it('resolves only those imports, in a build only', () => {
    const plugin = slimPackages(root);
    expect(plugin.apply).toBe('build');
    const resolve = plugin.resolveId as (s: string, i?: string) => string | null;
    const promql = `${root}node_modules/@prometheus-io/codemirror-promql/dist/esm/`;
    expect(resolve('./lint', `${promql}promql.js`)).toBe(`${root}src/slim/promqlLint.ts`);
    expect(resolve('./lint', `${root}src/editor/view.ts`)).toBeNull();
    expect(
      resolve('react-draggable', `${root}node_modules/react-grid-layout/dist/i.mjs`),
    ).toBeNull();
    expect(resolve('./lint')).toBeNull();
  });

  it('the stub API is left out of the http build alone', () => {
    for (const [mode, want] of [
      ['http', `${root}src/slim/stubApi.ts`],
      ['stub', null],
    ] as const) {
      const plugin = slimPackages(root);
      (plugin.configResolved as (c: unknown) => void)({ env: { VITE_API_MODE: mode } });
      const resolve = plugin.resolveId as (s: string, i?: string) => string | null;
      expect(resolve('./StubApi', `${root}src/api/index.ts`)).toBe(want);
      expect(resolve('../api/StubApi', `${root}src/app/providers.tsx`)).toBe(want);
    }
  });

  it("the app's locale has the calendar the stand-in makes", () => {
    const id = new DateFormatter('en-GB').resolvedOptions().calendar;
    expect(id).toBe('gregory');
    expect(slimCalendar()).toStrictEqual(createCalendar(id as 'gregory'));
  });

  it.each([
    ['the PromQL HTTP client', HTTPPrometheusClient],
    ["commonmark's renderers", CommonmarkRenderer],
    ['ResizableBox', ResizableBox],
  ])('%s: the stand-in refuses to be made', (_n, unused) => {
    expect(() => Reflect.construct(unused, []) as unknown).toThrow(/not in this build/);
  });
});
