/**
 * unit:atlas-font-hash, the boot half (#69 Part 1, plan §4.1, §5; VL-011, ADR-0016): an atlas made
 * from another font than the one the manifest verified keeps the engine off (Canvas 2D) and warns
 * once, naming the font; equal hashes pass; a hashed asset name matches its stem.
 */
import { describe, expect, it } from 'vitest';
import { verifyAtlas, type ManifestFile } from './atlas';

const MONO = 'jetbrains-mono-latin-wght-normal.woff2';
const UI = 'inter-latin-wght-normal.woff2';
const MANIFEST: ManifestFile[] = [
  { path: 'assets/jetbrains-mono-latin-wght-normal-Ab12_x.woff2', sha384: 'mono-hash' },
  { path: 'assets/inter-latin-wght-normal-Zz9.woff2', sha384: 'ui-hash' },
  { path: 'index.html', sha384: 'x' },
];

describe('unit:atlas-font-hash (boot)', () => {
  it('passes when every atlas names its font hash', () => {
    const warned: string[] = [];
    const r = verifyAtlas(
      MANIFEST,
      [
        { file: MONO, sha384: 'mono-hash' },
        { file: UI, sha384: 'ui-hash' },
      ],
      (m) => warned.push(m),
    );
    expect(r).toEqual({ ok: true });
    expect(warned).toEqual([]);
  });

  it('a different font keeps the engine off and warns once, naming it', () => {
    const warned: string[] = [];
    const warn = (m: string): void => {
      warned.push(m);
    };
    const sources = [
      { file: MONO, sha384: 'another-hash' },
      { file: UI, sha384: 'ui-hash' },
    ];
    expect(verifyAtlas(MANIFEST, sources, warn)).toEqual({ ok: false, file: MONO });
    expect(verifyAtlas(MANIFEST, sources, warn)).toEqual({ ok: false, file: MONO });
    expect(warned).toEqual([`pulsus engine atlas stale: ${MONO}`]);
  });

  it('a font the manifest does not list is stale too', () => {
    const r = verifyAtlas(
      [MANIFEST[2] as ManifestFile],
      [{ file: UI, sha384: 'ui-hash' }],
      () => undefined,
    );
    expect(r).toEqual({ ok: false, file: UI });
  });

  it('without a manifest (a dev server) there is nothing to compare', () => {
    expect(verifyAtlas(null, [{ file: UI, sha384: 'x' }], () => undefined)).toEqual({ ok: true });
  });
});
