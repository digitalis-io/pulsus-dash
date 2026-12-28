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
    expect([b?.left, b?.variables]).toEqual([[], []]);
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
