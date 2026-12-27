/** Links without their secrets (#888; review of A2, 19). */
import { describe, expect, it } from 'vitest';
import { convertBoard } from './convert';
import { safeLink, scrub } from './links';
import { readSource } from './read';

describe('safeLink', () => {
  it.each([
    ['https://u:p@host.example/a?token=abc&x=1#frag', 'https://host.example/a?token=…&x=…#…', true],
    ['//u@host.example/a', '//host.example/a', true],
    ['https://a@b:c@host.example', 'https://host.example', true],
    ['/d/abc/x?var-a=$a&from=now', '/d/abc/x?var-a=…&from=…', false],
    ['https://host.example/a?abcdef', 'https://host.example/a?…', false],
    ['mailto:a@b.example', 'mailto:a@b.example', false],
    ['', '', false],
  ])('%s', (url, text, secret) => {
    expect(safeLink(url)).toEqual({ text, secret });
  });
});

describe('scrub', () => {
  it('takes users and tokens out of the links of a text, and nothing else', () => {
    const s =
      'See [a](https://u:p@h.example/x?api_key=K1&page=2) or http://h.example/?access_token=K2 , a@b.example, 1:2@3';
    expect(scrub(s)).toEqual({
      text: 'See [a](https://h.example/x?api_key=…&page=2) or http://h.example/?access_token=… , a@b.example, 1:2@3',
      secret: true,
    });
    expect(scrub('https://h.example/?page=2').secret).toBe(false);
  });

  it('in linear time', () => {
    for (const x of ['://', '://a', '?a', '@', '?token=', 'a@'.repeat(3)]) {
      const from = performance.now();
      scrub(x.repeat(200_000));
      expect(performance.now() - from, x).toBeLessThan(2000);
    }
  });
});

it('no secret of a link is in the board or the report', async () => {
  const url = 'https://user:s3cr3t@h.example/?token=s3cr3t&q=s3cr3t#s3cr3t';
  const text = `[a](${url.replace('&q=s3cr3t#s3cr3t', '')})`;
  const base = {
    gridPos: { x: 0, y: 0, w: 12, h: 8 },
    links: [{ title: 'L', url }],
    description: text,
  };
  const r = await readSource(
    JSON.stringify({
      title: 'T',
      schemaVersion: 39,
      links: [{ title: 'B', url }],
      panels: [
        { ...base, id: 1, type: 'text', options: { mode: 'markdown', content: text } },
        {
          ...base,
          id: 2,
          type: 'timeseries',
          datasource: { type: 'prometheus' },
          targets: [{ expr: 'sum(x)' }],
          fieldConfig: { defaults: { links: [{ title: text, url }] } },
        },
      ],
    }),
  );
  if (!r.ok) throw new Error(r.code);
  const [b] = convertBoard(r.board, new Map());
  expect(JSON.stringify(b)).not.toContain('s3cr3t');
  expect(b?.report.board.map((n) => n.code)).toContain('linkCredentials');
  for (const p of b?.report.panels ?? [])
    expect(p.notes.map((n) => n.code)).toContain('linkCredentials');
});
