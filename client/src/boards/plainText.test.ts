/** unit:panel-description (VIZ-152): a description as plain text, for its hint and until it is formatted. */
import { describe, expect, it } from 'vitest';
import { plainText } from './plainText';

describe('unit:panel-description plain text', () => {
  it.each([
    ['# Errors', 'Errors'],
    ['###### Six\n####### seven', 'Six\n####### seven'],
    ['> > quoted\n>so', 'quoted so'],
    ['> # both', 'both'],
    ['#1 cause of C# errors', '#1 cause of C# errors'],
    ['**bold** and __bold__, *it* and _it_', 'bold and bold, it and it'],
    ['***both*** and **bold *in* it**', 'both and bold in it'],
    ['`code` and ``a``', 'code and `a`'],
    ['`a*b*c` keeps its marks', 'a*b*c keeps its marks'],
    ['[runbook](https://a.test/x_y_z?a=1)', 'runbook'],
    ['[r](https://a.test/a_(b) "Title")', 'r'],
    ['![chart](https://a.test/x.png)', 'chart'],
    ['[![chart](x.png)](https://a.test)', 'chart'],
    ['[r](<https://a.test/a b>)', 'r'],
    ['Run\n```sh\nmake *all*\n```\nthen', 'Run\nmake all\nthen'],
    ['one\r\ntwo\rthree\n\nfour', 'one two three\nfour'],
    [
      'Above:\n- `300 ms`: [runbook](https://a.test)\n  * 1 s: page\n    somebody\n\n> later',
      'Above:\n• 300 ms: runbook\n• 1 s: page somebody\nlater',
    ],
    ['1. one\n2) two', '1. one\n2) two'],
    ['# Errors\nof checkout\n> and\n> more\nend', 'Errors\nof checkout\nand more\nend'],
  ])('%j is %j', (md, text) => {
    expect(plainText(md)).toBe(text);
  });

  it.each([
    'a_b_c',
    'snake_case_name and _private',
    '2 * 3 * 4',
    '2*3*4',
    '* 5 of * 6',
    '$my_var_ and ${a_b}',
    '[no link] (here)',
    'a `half',
    '<b>x</b> <img src=x onerror=alert(1)>',
    '',
  ])('%j stays', (text) => {
    expect(plainText(text)).toBe(text);
  });

  it('the longest descriptions take no time', () => {
    const parts = [
      '*',
      '**',
      '_',
      '__',
      '`',
      '[',
      '](',
      '![',
      '> ',
      '# ',
      'a_',
      '*a ',
      '[a](',
      '$_',
    ];
    const started = performance.now();
    for (const a of parts)
      for (const b of parts) plainText((a + b).repeat(1000).slice(0, 2000) + 'x');
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
