/**
 * What of a board only a newer version of the page knows (#888, T11-016): a member, or, from board spec v40 on, a
 * value of a member that is one of a list (`listed.ts`). The server has accepted the board, so such a value is
 * newer, not wrong. The page shows what it knows of the board and saves nothing.
 *
 * What it shows is a board that this version's rules allow (`drawnBoard`): nothing that draws a panel ever meets a
 * value it doesn't know. The stored board stays as it came.
 */
import type { BoardSpec, FieldError, PanelSpec } from '../api/types';
import { unlistedIn } from './listed';
import { checkBoardSpec, isVisKind } from './spec';

/** Whether a newer version wrote `spec`. A number out of its limits, or a text too long, is no sign of it. */
export function isNewerBoard(spec: BoardSpec): boolean {
  let refused: readonly FieldError[] = [];
  const unlisted = unlistedIn(() => {
    refused = checkBoardSpec(spec);
  });
  return (
    refused.some((f) => f.messageKey === 'board.json.unknownKey') ||
    (refused.length > 0 && unlisted.size > 0)
  );
}

/** The kind of a panel that can't be drawn, whatever its own is. */
const NO_KIND = 'newer';
const LANGS: readonly string[] = ['promql', 'logql', 'expression'];

/** Whether only a newer version can draw `p`: its kind, or the language of one of its queries. */
export const isNewerPanel = (p: PanelSpec): boolean =>
  !isVisKind(p.vis.kind) ||
  [p.query, ...(p.queries ?? [])].some((q) => q !== undefined && !LANGS.includes(q.lang));

const cut = new WeakSet<PanelSpec>();
/** Whether `p`, of a `drawnBoard`, is drawn without settings that only a newer version knows. */
export const isCutPanel = (p: PanelSpec): boolean => cut.has(p);

type Rec = Record<string, unknown>;
type FieldSet = NonNullable<NonNullable<PanelSpec['vis']['fields']>['overrides']>[number]['set'];
/** The most settings taken out of a panel before it is given up. */
const MAX_CUTS = 200;
const STATE = /^\/vis\/thresholds\/steps\/\d+\/state$/;

/** A mapping that the rules refuse, and the member they point at. */
const MAPPING = /^\/vis\/options\/mappings\/(\d+)(?:$|\/(match|text|colour)(?:\/|$))/;
/** What a value's state or colour comes from. */
const JUDGES = /^\/vis\/(?:fields|thresholds)(?:\/|$)/;
const UNKNOWN_COLOUR = { role: 'state', state: 'unknown' };

const undrawable = (p: PanelSpec): PanelSpec =>
  ({ ...p, vis: { kind: NO_KIND } }) as unknown as PanelSpec;

/** Takes the member at `path` out of `root`, or, where a member that is needed is missing, what it belongs to. */
function takeOut(root: Rec, path: readonly string[]): readonly string[] {
  const owners: unknown[] = [root];
  for (const k of path) {
    const at = owners.at(-1);
    if (typeof at !== 'object' || at === null || !Object.hasOwn(at, k)) break;
    owners.push((at as Rec)[k]);
  }
  const depth = owners.length - 1;
  const owner = owners[depth - 1];
  const key = path[depth - 1];
  if (key === undefined) return [];
  if (Array.isArray(owner)) owner.splice(Number(key), 1);
  else Reflect.deleteProperty(owner as Rec, key);
  return path.slice(0, depth);
}

// A line's values stay what they are, whatever its options and overrides say.
const isLine = (kind: unknown): boolean => kind === 'line' || kind === 'bars';

/**
 * Takes out of a cut panel's `vis` all that gives a value a state or a colour: what was taken out before may have
 * changed what a value means, or say itself that one is bad. The figures stay.
 */
function judgeNothing(vis: PanelSpec['vis']): void {
  const { kind, fields } = vis;
  delete vis.thresholds;
  delete fields?.defaults?.colour;
  for (const o of fields?.overrides ?? []) delete o.set.colour;
  if (kind === 'stateTimeline') delete vis.options?.mappings;
  if (kind === 'stat') vis.options = { ...vis.options, colourMode: 'none' };
}

/**
 * What the states of `p`'s values come from, beside the values of its steps. The panel's unit too: a tile of another one isn't
 * judged by its thresholds, and without it every tile would be.
 */
function judgedBy(p: PanelSpec): string {
  const { kind, options, thresholds, fields, unit } = p.vis;
  const units = fields?.overrides?.map((o) => (o.set as FieldSet | undefined)?.unit?.id ?? null);
  return JSON.stringify([
    thresholds?.steps.length,
    ...(isLine(kind)
      ? []
      : [options?.reducer, options?.queryType, unit?.id, units?.filter((u) => u !== null)]),
  ]);
}

/**
 * `p` as this version can draw it: itself when its rules allow it, else without what they refuse. A threshold's
 * state becomes `unknown`, since a step that is left out would call its values healthy. What else is left out never makes a bad value a
 * good one: its state is then Unknown, or there is none (`judgeNothing`). A panel that loses a query, or what it can't be without,
 * isn't drawn.
 */
function drawnPanel(p: PanelSpec): PanelSpec {
  if (isNewerPanel(p)) return p;
  const work = structuredClone(p) as unknown as Rec;
  const states: Rec[] = [];
  /** Whether what was taken out may have been part of a judgement, and whether that is settled. */
  let unsure = false;
  let settled = isLine(p.vis.kind);
  const probe = {
    title: 'x',
    panels: [work],
    sections: [],
  };
  for (let n = 0; n < MAX_CUTS; n++) {
    const f = checkBoardSpec(probe).at(0);
    if (f === undefined) {
      if (n === 0) return p;
      const out = work as unknown as PanelSpec;
      if (unsure && !settled) {
        settled = true;
        judgeNothing(out.vis);
        states.length = 0;
        continue;
      }
      for (const s of states) s['state'] = 'unknown';
      // Another number, or a step fewer, under the same thresholds would be a judgement that nobody made.
      if (out.vis.thresholds !== undefined && judgedBy(p) !== judgedBy(out)) {
        // Without them a colour of a field would show that a state had hidden.
        if (isLine(out.vis.kind)) delete out.vis.thresholds;
        else judgeNothing(out.vis);
        states.length = 0;
        continue;
      }
      cut.add(out);
      return out;
    }
    const at = f.pointer.replace(/^\/panels\/0/, '');
    const path = at
      .split('/')
      .slice(1)
      .map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'));
    // A mapping that is left out would leave its values to a later one, which may call them healthy.
    const mapping = MAPPING.exec(at);
    if (mapping !== null) {
      const all = ((work['vis'] as Rec)['options'] as Rec)['mappings'] as Rec[];
      const i = Number(mapping[1]);
      if (mapping[2] === 'colour') Object.assign(all[i] ?? {}, { colour: UNKNOWN_COLOUR });
      else all.splice(i);
      continue;
    }
    if (STATE.test(at)) {
      // A state that the rules know, until they have seen the rest.
      const step = stepOf(work, Number(path[3]));
      step['state'] = 'watch';
      states.push(step);
      continue;
    }
    // A mapping of a state timeline says itself what it lost: a key beside its members is no part of a judgement.
    unsure ||=
      JUDGES.test(at) ||
      (f.messageKey === 'board.json.unknownKey' && !/^\/vis\/options\/mappings\/\d/.test(at));
    const gone = takeOut(work, path);
    const query = gone[0] === 'query' ? 2 : gone[0] === 'queries' ? 3 : 1;
    if (gone.length < query) return undrawable(p);
    if (!Object.hasOwn(work, 'vis') || !Object.hasOwn(work['vis'] as Rec, 'kind'))
      return undrawable(p);
  }
  return undrawable(p);
}

function stepOf(panel: Rec, i: number): Rec {
  const steps = ((panel['vis'] as Rec)['thresholds'] as Rec)['steps'] as Rec[];
  return steps[i] ?? {};
}

/** The refresh that a board opens with, when this version knows it. */
export const drawnRefresh = ({ refresh }: BoardSpec): BoardSpec['refresh'] =>
  refresh === undefined || isNewerBoard({ title: 'x', panels: [], sections: [], refresh })
    ? undefined
    : refresh;

/** The newer board `spec` as this version can show it. Its variables say themselves what they need. */
export function drawnBoard(spec: BoardSpec): BoardSpec {
  const panels = (ps: readonly PanelSpec[]): PanelSpec[] => ps.map(drawnPanel);
  return {
    ...spec,
    panels: panels(spec.panels),
    sections: spec.sections.map((s) => ({ ...s, panels: panels(s.panels) })),
  };
}
