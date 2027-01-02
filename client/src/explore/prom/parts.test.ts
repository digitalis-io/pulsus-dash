/** `unit:relabel-parts`: what a pattern gives, read as the database reads it. */
import { describe, expect, it } from 'vitest';
import { isNoPattern, relabelled } from './parts';

describe('unit:relabel-parts', () => {
  it.each<readonly [string, string, string, string | null | undefined]>([
    ['web-1', '([^-]*).*', '$1', 'web'],
    ['web-1', '(web)-(\\d)', '${2}x$1', '1xweb'],
    // `$1x` is a group named "1x", which there is none of.
    ['web-1', '([^-]*).*', '$1x', ''],
    ['web-1', '(?P<a>[^-]*).*', '$a', 'web'],
    ['web-1', '(web).*', '$$1 $', '$1 $'],
    ['web-1', '(web).*', '$01', ''],
    ['web-1', 'db', '$1', null],
    ['WEB-1', '(?i)(web).*', '$1', 'WEB'],
    // Nobody can tell here.
    ['web-1', '\\Qweb\\E.*', '$1', undefined],
    ['web-1', '\\pL+.*', '$1', undefined],
    ['web-1', '([[:alpha:]]+)-1', '$1', 'web'],
    ['web-a-b-c', '(?:([a-z]+)-?){4}', '$1', 'c'],
    ['web\n1', '(.*)', '$1', 'web\n1'],
  ])('%s, %s, %s', (value, pattern, write, want) => {
    expect(relabelled(value, pattern, write)).toBe(want);
  });
  it('knows what the database takes for no pattern', () => {
    expect(['(', '(?=a)', '(a)\\1', '(?<!a)b'].map(isNoPattern)).toEqual([true, true, true, true]);
    expect(['(?i)(10.*):.*', '\\Qa(\\E', '(?U)a+', 'a|b'].map(isNoPattern)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});
