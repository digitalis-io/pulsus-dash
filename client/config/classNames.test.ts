/**
 * unit:class-names (#777): a build's CSS module class names are short, distinct per module and
 * class, and the same for the same sources.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertDistinctTags, classNamer, moduleTag, shortClassNames } from './classNames.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

describe('unit:class-names', () => {
  it('three digits for the module, then the class number; stable for one path', () => {
    const name = classNamer('/repo/client/');
    const a = name('card', '/repo/client/src/A.module.css');
    expect(a).toMatch(/^_[0-9a-z]{3}0$/);
    expect(name('title', '/repo/client/src/A.module.css?direct')).toBe(`${a.slice(0, 4)}1`);
    expect(name('card', '/repo/client/src/A.module.css')).toBe(a);
    expect(name('card', '/repo/client/src/B.module.css')).not.toBe(a);
    expect(classNamer('/other/place/')('card', '/other/place/src/A.module.css')).toBe(a);
  });

  it("the Markdown module's names stay legible for the XSS corpus run", () => {
    const name = classNamer('/r/');
    expect(name('flat', '/r/src/security/sanitise/markdown.module.css')).toMatch(
      /^_flat_[0-9a-z]{3}_0$/,
    );
  });

  it('two modules with one tag fail the build, naming both', () => {
    const seen = new Map<string, string>();
    let pair: [string, string] | null = null;
    for (let i = 0; pair === null; i++) {
      const p = `src/M${String(i)}.module.css`;
      const other = seen.get(moduleTag(p));
      if (other !== undefined) pair = [other, p];
      seen.set(moduleTag(p), p);
    }
    const [a, b] = pair;
    expect(() => {
      assertDistinctTags([a, b]);
    }).toThrow(`${a} and ${b} hash to one class-name tag`);
  });

  it("the client's own modules are distinct, and the names are for builds only", () => {
    const plugin = shortClassNames(root);
    expect(plugin.apply).toBe('build');
    expect(() => {
      (plugin.buildStart as () => void)();
    }).not.toThrow();
  });
});
