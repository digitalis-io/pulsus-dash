/** Variables in the titles of panels and sections (#888 A3c, SRF-080). */
import { expect, it } from 'vitest';
import { checkBoardSpec } from '../boards/spec';
import { convertBoard, type Answers } from './convert';
import { readSource } from './read';

type Json = Record<string, unknown>;
let ids = 0;
const panel = (title: string, expr: string): Json => ({
  id: ++ids,
  title,
  type: 'timeseries',
  gridPos: { x: 0, y: ids * 8, w: 12, h: 8 },
  datasource: { type: 'prometheus', uid: 'm' },
  targets: [{ refId: 'A', expr }],
});
const row = (title: string): Json => ({
  id: ++ids,
  title,
  type: 'row',
  gridPos: { x: 0, y: ids * 8, w: 24, h: 1 },
  panels: [],
});
const pod: Json = {
  name: 'pod',
  type: 'custom',
  query: 'a,b,c',
  multi: true,
  includeAll: true,
  current: { value: ['$__all'] },
};
const USES = 'sum(x{pod=~"$pod"})';

async function convert(panels: readonly Json[], ...list: Json[]) {
  const r = await readSource(
    JSON.stringify({ title: 'T', schemaVersion: 39, panels, templating: { list } }),
  );
  if (!r.ok) throw new Error(r.code);
  const answers: Answers = new Map();
  return convertBoard(r.board, answers).map((b) => {
    expect(checkBoardSpec(b.spec)).toEqual([]);
    const notes = [...b.report.board, ...b.report.panels.flatMap((p) => p.notes)];
    return {
      titles: [...b.spec.panels, ...b.spec.sections.flatMap((s) => s.panels)].map((p) => p.title),
      reported: b.report.panels.map((p) => p.title),
      sections: b.spec.sections.map((s) => s.title),
      written: notes.flatMap((n) => (n.code === 'sectionTitle' ? [n.args?.['names']] : [])),
      left: notes.flatMap((n) => (n.code === 'titleVariable' ? [n.args?.['names']] : [])),
      variables: b.spec.variables?.map((v) => v.name) ?? [],
    };
  });
}

it('a title keeps a variable that the board has, on any panel and section, without a note', async () => {
  const [b] = await convert(
    [
      panel('Memory of $pod', USES),
      panel('Nodes near ${pod}s', 'sum(up)'),
      panel('Old [[pod]] and ${pod:csv}', USES),
      row('About $pod'),
      panel('In it', 'sum(up)'),
    ],
    pod,
  );
  expect(b).toEqual({
    titles: ['Memory of $pod', 'Nodes near ${pod}s', 'Old ${pod} and ${pod}', 'In it'],
    reported: ['Memory of $pod', 'Nodes near ${pod}s', 'Old ${pod} and ${pod}', 'In it'],
    sections: ['About $pod'],
    left: [],
    written: [],
    variables: ['pod'],
  });
});

it('by the name it has here', async () => {
  const [b] = await convert(
    [panel('Of $__pod, ${__pod}s', 'sum(x{pod=~"$__pod"})'), row('$__pod')],
    { ...pod, name: '__pod' },
  );
  expect(b).toMatchObject({
    titles: ['Of $v_pod, ${v_pod}s'],
    sections: ['$v_pod'],
    left: [],
    variables: ['v_pod'],
  });
});

it('what it has picked is written in when the board has no such variable', async () => {
  const titles = [panel('Memory of $pod', 'sum(up)'), row('About $pod')];
  const of = async (value: unknown, more: Json = {}) => {
    const [b] = await convert(titles, { ...pod, current: { value }, ...more });
    expect([b?.left, b?.written, b?.variables]).toEqual([[], ['pod'], []]);
    return [...(b?.titles ?? []), ...(b?.sections ?? [])];
  };
  expect(await of('$__all')).toEqual(['Memory of All', 'About All']);
  expect(await of(['b', 'c'])).toEqual(['Memory of b, c', 'About b, c']);
  expect(await of('b', { multi: false })).toEqual(['Memory of b', 'About b']);
  // A data source is no variable here.
  const ds = { name: 'ds', type: 'datasource', query: 'prometheus' };
  const [b] = await convert([panel('Of $ds', 'sum(up)')], {
    ...ds,
    current: { text: 'main', value: 'main' },
  });
  expect([b?.titles, b?.left]).toEqual([['Of main'], []]);
});

it('a panel whose queries have the value for good says that value', async () => {
  const by = { name: 'by', type: 'custom', query: 'ns,pod', current: { value: 'ns' } };
  const [b] = await convert(
    [panel('By $by', 'sum by ($by) (x)'), panel('Of $by', 'sum(x{a="$by"})')],
    by,
  );
  expect(b).toMatchObject({ titles: ['By ns', 'Of $by'], left: [], variables: ['by'] });
});

it('a name that is no variable of the board stays, with a note', async () => {
  const [b] = await convert([panel('$nobody over $__range, $pod', USES), row('$nobody')], pod);
  expect(b).toMatchObject({ titles: ['$nobody over $__range, $pod'], sections: ['$nobody'] });
  expect(b?.left).toEqual(['$nobody', 'nobody, __range'].map((x) => x.replace('$', '')));
});

it('of a board that becomes two, each has what it uses', async () => {
  const many = Array.from({ length: 200 }, () => panel('About $pod', 'sum(up)'));
  const got = await convert([...many, panel('Memory of $pod', USES)], pod);
  expect(got.map((b) => [b.titles.at(-1), b.variables])).toEqual([
    ['About All', []],
    ['Memory of $pod', ['pod']],
  ]);
});

it('a variable that is written into the queries is never a pattern in a title', async () => {
  // 32 variables fit on a board; the last four are written in.
  const of = (i: number, more: Json): Json => ({ ...pod, name: `v${String(i)}`, ...more });
  const list = [
    ...Array.from({ length: 32 }, (_, i) => of(i, {})),
    of(32, {}),
    of(33, { current: { value: ['a', 'b'] } }),
    of(34, { query: 'a.1,b.2,c,d,e', current: { value: ['a.1', 'b.2', 'c', 'd', 'e'] } }),
    of(35, { current: { value: ['b.1'] }, query: 'b.1,c' }),
    of(36, { allValue: '.*' }),
  ];
  const last = list.slice(32).map((v) => String(v['name']));
  const uses = list.map((v) => `x="$${String(v['name'])}"`.replace('=', '=~')).join(', ');
  const [b] = await convert(
    [
      panel(`Uses ${last.map((n) => `$${n}`).join(' / ')}`, `sum(x{${uses}})`),
      panel('Beside $v32', 'sum(up)'),
      row('About $v33 and $v0'),
    ],
    ...list,
  );
  expect(b?.variables).toHaveLength(32);
  expect(b?.titles).toEqual(['Uses All / a, b / a.1, b.2, c +2 / b.1 / All', 'Beside All']);
  expect(b?.sections).toEqual(['About a, b and $v0']);
  expect([b?.written, b?.left]).toEqual([['v33'], []]);
});

it('nor is one whose values are patterns themselves', async () => {
  const odd = { ...pod, name: 'odd', query: 'a.*,b.*', hide: 2 };
  const [b] = await convert([panel('Of $odd', 'sum(x{a=~"$odd"})'), row('$odd')], odd);
  expect([b?.titles, b?.sections]).toEqual([['Of All'], ['All']]);
});
