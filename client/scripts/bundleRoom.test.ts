/**
 * unit:bundle-room (#777, #810): the rules that keep the bundle's savings, on small graphs and files.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { devInProduction, styleFindings, unusedPackageCode } from './lib/bundleRoom.ts';

const NM = '/repo/client/node_modules';

describe('unit:bundle-room', () => {
  it('each line icon is one line with its licence comment and no class (each ships as a file)', () => {
    const dir = fileURLToPath(new URL('../src/icons/', import.meta.url));
    const icons = readdirSync(dir).filter((f) => f.endsWith('.svg'));
    expect(icons.length).toBeGreaterThan(0);
    for (const f of icons) {
      expect(readFileSync(`${dir}${f}`, 'utf8'), f).toMatch(
        /^<!-- @license lucide-static v[\d.]+ - ISC --><svg (?![^>]*class=)[^\n]*<\/svg>\n$/,
      );
    }
  });

  it("the UI faces are the files of tools/fonts/slim.py, not the packages' (#810)", () => {
    const dir = fileURLToPath(new URL('../src/assets/fonts/', import.meta.url));
    const sources = readFileSync(`${dir}SOURCES.md`, 'utf8');
    let bytes = 0;
    for (const f of ['inter-latin-wght-normal.woff2', 'jetbrains-mono-latin-wght-normal.woff2']) {
      const data = readFileSync(`${dir}${f}`);
      bytes += data.length;
      const sha = createHash('sha256').update(data).digest('hex');
      expect(
        sources.split('\n').find((l) => l.startsWith(`| \`${f}\``)),
        f,
      ).toContain(sha);
    }
    // 66 612 when written; the packages' files are 88 660.
    expect(bytes).toBeLessThan(68_000);
  });

  it.each([
    `${NM}/@prometheus-io/codemirror-promql/dist/esm/client/prometheus.js`,
    `${NM}/@prometheus-io/codemirror-promql/dist/esm/lint/hybrid.js`,
    `${NM}/lru-cache/dist/esm/index.js`,
    `${NM}/@internationalized/date/dist/private/calendars/HebrewCalendar.mjs`,
    `${NM}/react-draggable/build/cjs/cjs.js`,
    `${NM}/react-draggable/build/cjs/Draggable.js`,
    `${NM}/react-resizable/build/ResizableBox.js`,
    `${NM}/react-resizable/build/propTypes.js`,
    `${NM}/commonmark/lib/render/html.js`,
    `${NM}/commonmark/lib/render/xml.js`,
  ])('unused-package-code: %s', (id) => {
    const f = unusedPackageCode({ 'assets/a.js': ['/repo/client/src/a.ts', id] });
    expect(f.map((x) => [x.rule, x.subject])).toEqual([['unused-package-code', id]]);
  });
  it('the code that stays is no finding', () => {
    expect(
      unusedPackageCode({
        'assets/a.js': [
          `${NM}/@prometheus-io/codemirror-promql/dist/esm/complete/hybrid.js`,
          `${NM}/@internationalized/date/dist/private/calendars/GregorianCalendar.mjs`,
          `${NM}/react-draggable/build/cjs/cjs.mjs`,
          `${NM}/react-resizable/build/Resizable.js`,
          `${NM}/commonmark/lib/blocks.js`,
          '/repo/client/src/slim/promqlClient.ts',
        ],
      }),
    ).toEqual([]);
  });

  it('dev-in-production: only a build without the dev pages is a production build', () => {
    const graph = { 'assets/index.js': ['/repo/client/src/dev/messages.ts'] };
    const index = { 'index.html': { file: 'assets/index.js', isEntry: true } };
    expect(devInProduction(index, graph).map((f) => f.rule)).toEqual(['dev-in-production']);
    const stub = { ...index, 'src/dev/GalleryPage.tsx': { file: 'assets/g.js' } };
    expect(devInProduction(stub, graph)).toEqual([]);
  });

  it('long-class-name', () => {
    const css: Record<string, string> = {
      'assets/a.css': '._card_1swtt_8{gap:1px}',
      'assets/b.css': '._k3f0,.react-grid-item,.cm-editor{gap:1px}._k3f1a:hover{gap:0}',
    };
    const f = styleFindings(
      ['index.html', 'assets/x.svg', ...Object.keys(css)],
      (p) => css[p] ?? '',
    );
    expect(f.map((x) => [x.rule, x.subject])).toEqual([['long-class-name', '._card_1swtt_8']]);
  });
});
