/** Links without their secrets (#888; review of A2, 19). */
import { describe, expect, it } from 'vitest';
import { convertBoard } from './convert';
import { CREDENTIAL_NAMES, mayHoldSecret, safeLink, scrub } from './links';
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

describe('a foreign text (fourth review)', () => {
  const S = 'S3CR3T';
  it.each(CREDENTIAL_NAMES)('%s is a sign, however it is written', async (name) => {
    const dashed = name.replaceAll(' ', '-');
    const joined = name.replaceAll(' ', '_');
    const texts = [
      `https://h.example/x?${joined}=${S}`,
      `https://h.example/x?a=1&${dashed}=${S}#b`,
      `{"${joined}":"${S}"}`,
      `{ "x": { "${dashed}" : "${S}" } }`,
      `"{\\"${joined}\\":\\"${S}\\"}"`,
      `SELECT * FROM t WHERE ${joined} = '${S}'`,
      `SELECT * FROM t WHERE "${joined}"='${S}'`,
      `f(${joined} => '${S}')`,
      `f(${joined.toUpperCase()}:='${S}')`,
    ];
    for (const query of texts) {
      expect(mayHoldSecret(query), query).toBe(true);
      // The names that take a value out of a link are the same ones.
      expect(scrub(`https://h.example/x?${dashed}=${S}`).secret).toBe(true);
      const target = { refId: 'A', datasource: { type: 'mysql' }, rawSql: query };
      const r = await readSource(
        JSON.stringify({
          title: 'T',
          schemaVersion: 39,
          annotations: { list: [{ name: 'N', datasource: { type: 'mysql' }, query }] },
          panels: [
            { id: 1, type: 'table', targets: [target] },
            { id: 2, type: 'table', targets: [{ ...target, hide: true }] },
          ],
        }),
      );
      if (!r.ok) throw new Error(r.code);
      expect(JSON.stringify(convertBoard(r.board, new Map())), query).not.toContain(S);
    }
  });
  it('four digits after a backslash and u, and no more', () => {
    expect(mayHoldSecret(`\\u0070assword ${S}`)).toBe(true);
    expect(mayHoldSecret(`\\u{70}assword ${S}`)).toBe(true);
  });
  it('an annotation is never run, so its text is as foreign as any', async () => {
    const list = ['prometheus', 'loki'].map((type) => ({
      name: 'N',
      datasource: { type },
      expr: `from(token:"${S}")`,
    }));
    const r = await readSource(JSON.stringify({ title: 'T', panels: [], annotations: { list } }));
    if (!r.ok) throw new Error(r.code);
    expect(JSON.stringify(convertBoard(r.board, new Map()))).not.toContain(S);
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
