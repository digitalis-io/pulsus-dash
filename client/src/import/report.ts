/**
 * The report of an import (#888; VIZ-142, SRF-025): what the converter says of a source board, as data. Each
 * note has a code; its text is in `i18n/messages.import.ts`. The report is stored with the board for good, so
 * a code or level is never given another meaning: `CONVERTER` goes up instead.
 *
 * The rank of a note is what may differ (plan #888, review r2 B9):
 * - `missing`: the panel couldn't be converted; it is a text panel with its query.
 * - `approximated`: a number, a state's colour or a selection may differ from the source.
 * - `look`: something isn't drawn, or is drawn otherwise. The numbers are the source's.
 * - `info`: nothing differs, or only the step, which follows the chart's width in both; or the file has a switch that
 *   its editor sets by itself, and only a store that has such data would show it.
 */
import { shown } from './json';
import { scrub } from './links';

/** Raised when the output of the converter changes; stored with each import. */
export const CONVERTER = 16;

export type NoteLevel = 'info' | 'look' | 'approximated' | 'missing';
export type Verdict = 'exact' | 'approximated' | 'missing';

/** Every note code with its rank. */
export const NOTES = {
  // The board.
  memberType: 'look',
  boardLinks: 'look',
  linkCredentials: 'look',
  boardAnnotations: 'look',
  boardTime: 'look',
  boardRefresh: 'info',
  boardZone: 'look',
  boardTags: 'look',
  boardSettings: 'look',
  titleCut: 'look',
  sources: 'approximated',
  variablesCut: 'approximated',
  stepFollowsWidth: 'info',
  minStepDropped: 'info',
  tabs: 'look',
  repeatCopy: 'info',
  boardPart: 'look',
  boardMember: 'look',
  // Panels.
  otherKind: 'approximated',
  kindChanged: 'approximated',
  noPanel: 'missing',
  sqlOnly: 'missing',
  libraryPanel: 'missing',
  variableMissing: 'missing',
  refused: 'missing',
  empty: 'missing',
  logSelector: 'missing',
  languagesSplit: 'look',
  panelTime: 'approximated',
  // Of converters before 8, when a board had no descriptions, in reports that are stored.
  panelDescription: 'look',
  descriptionHtml: 'look',
  descriptionCut: 'look',
  panelLinks: 'look',
  panelAlert: 'look',
  titleVariable: 'look',
  sectionTitle: 'look',
  transformation: 'approximated',
  repeat: 'approximated',
  repeatTotal: 'approximated',
  repeatSame: 'look',
  variable: 'approximated',
  textHtml: 'look',
  textFrames: 'look',
  textVariable: 'look',
  textCut: 'approximated',
  boardList: 'look',
  // Options.
  unit: 'look',
  unitTime: 'approximated',
  decimals: 'look',
  noValue: 'look',
  mappings: 'approximated',
  mappedState: 'approximated',
  mappedLabels: 'approximated',
  mappedLook: 'look',
  mappedReleases: 'approximated',
  mappedNull: 'approximated',
  mappedInfinite: 'info',
  fixedColour: 'look',
  colourByValue: 'look',
  colourScale: 'look',
  thresholdColours: 'approximated',
  thresholdDefault: 'approximated',
  thresholdsConstant: 'approximated',
  thresholdsMixed: 'approximated',
  thresholdsDropped: 'approximated',
  thresholdsPercent: 'info',
  thresholdsAssumed: 'approximated',
  thresholdsRange: 'approximated',
  thresholdZero: 'approximated',
  thresholdBand: 'approximated',
  thresholdsMapped: 'info',
  lineOption: 'look',
  coloursShared: 'look',
  rightPlain: 'look',
  settingValues: 'approximated',
  thresholdsUnread: 'approximated',
  barsField: 'approximated',
  tableRows: 'approximated',
  axisOption: 'look',
  legendValues: 'look',
  legendPlace: 'look',
  legendName: 'look',
  legendVariable: 'look',
  overrideDropped: 'look',
  overrideValues: 'approximated',
  overrideMatcher: 'approximated',
  stackUnsure: 'approximated',
  gradientUnsure: 'look',
  overridesCut: 'approximated',
  reducer: 'approximated',
  reducerPoints: 'approximated',
  allValues: 'approximated',
  fieldFilter: 'approximated',
  statOption: 'look',
  gaugeScale: 'look',
  heatmapRaw: 'approximated',
  statusHistory: 'approximated',
  stateColours: 'approximated',
  histogramOption: 'approximated',
  barsBySeries: 'approximated',
  pieOption: 'look',
  logOption: 'look',
  // Queries.
  hiddenQuery: 'info',
  hiddenShown: 'approximated',
  queryDropped: 'approximated',
  queryCredentials: 'approximated',
  textLeftOut: 'approximated',
  settingCredentials: 'approximated',
  expression: 'approximated',
  expressionDropped: 'approximated',
  format: 'approximated',
  macroAuto: 'info',
  macro: 'approximated',
  minStepUsed: 'approximated',
  minStepRange: 'approximated',
  // Of converters before 4, in reports that are stored: they wrote a minimum step into the text.
  minStepInterval: 'approximated',
  minStepRate: 'approximated',
  minStepRateLeft: 'approximated',
  minStepWindow: 'approximated',
  reservedMetric: 'missing',
  logWindow: 'approximated',
  stepFactor: 'approximated',
  logStep: 'approximated',
  minStepUnsure: 'approximated',
  maxPoints: 'approximated',
  languageGuess: 'approximated',
  otherSource: 'approximated',
  bareSelector: 'info',
  exemplars: 'info',
  instantOnLine: 'approximated',
  instantMixed: 'approximated',
  valueWritten: 'approximated',
  valueFixed: 'info',
  unknownVariable: 'approximated',
  packed: 'approximated',
  split: 'approximated',
  unstacked: 'approximated',
  // Tables.
  columnNames: 'look',
  columnUnits: 'approximated',
  columnOption: 'look',
  columnThresholds: 'approximated',
  joinKey: 'approximated',
  joinLost: 'approximated',
  joinMerged: 'approximated',
  joinInner: 'approximated',
  rowsAfter: 'approximated',
  timeRows: 'look',
  timeTable: 'approximated',
  grouped: 'approximated',
  sortDropped: 'look',
  // Variables.
  varHidden: 'info',
  varUnused: 'info',
  varSource: 'info',
  varAdhoc: 'info',
  varAdhocSet: 'approximated',
  varGroupBy: 'info',
  varFixedList: 'approximated',
  varEmpty: 'approximated',
  varNoLabel: 'info',
  emptyElsewhere: 'approximated',
  varUnchecked: 'approximated',
  varUnresolved: 'approximated',
  varAllWide: 'approximated',
  varFilter: 'info',
  varFilterDropped: 'approximated',
  varQuery: 'approximated',
  varForeign: 'approximated',
  varText: 'approximated',
  varRegexValues: 'approximated',
  varRegexWritten: 'info',
  varNames: 'look',
  varAuto: 'approximated',
  varRenamed: 'info',
  varTooMany: 'approximated',
  varCut: 'approximated',
  varKind: 'approximated',
} as const satisfies Readonly<Record<string, NoteLevel>>;

export type NoteCode = keyof typeof NOTES;

export interface Note {
  readonly code: NoteCode;
  readonly level: NoteLevel;
  /** The JSON pointer, in the file, of what it is about. */
  readonly at: string;
  readonly args?: Readonly<Record<string, string | number>>;
}

export interface PanelReport {
  /** The panel's id in the source. */
  readonly source: string;
  readonly title: string;
  /** Its kind in the source. */
  readonly kind: string;
  /** The ids of the panels made of it. */
  readonly target: readonly string[];
  readonly verdict: Verdict;
  readonly notes: readonly Note[];
  /** The original texts of queries that were changed or have no place. */
  readonly queries?: readonly string[];
}

export interface VariableReport {
  readonly name: string;
  readonly verdict: Verdict;
  readonly notes: readonly Note[];
  /** How many panels use it. */
  readonly panels: number;
}

export interface ImportReport {
  readonly verdicts: Readonly<Record<Verdict, number>>;
  /** Of the exact panels, those with a lost detail (a `look` note). */
  readonly look: number;
  readonly board: readonly Note[];
  readonly variables: readonly VariableReport[];
  readonly panels: readonly PanelReport[];
  /** Original queries, and parts of lesser notes, left out to keep the report under its limit. */
  readonly cut?: number;
}

/** An argument is at most this many code points. */
const MAX_ARG = 300;

export function note(
  code: NoteCode,
  at: string,
  args?: Readonly<Record<string, string | number>>,
): Note {
  const base = { code, level: NOTES[code], at };
  if (args === undefined) return base;
  const cut: Record<string, string | number> = Object.fromEntries(
    Object.entries(args).map(([k, v]): [string, string | number] => {
      if (typeof v === 'number') return [k, v];
      const cps = Array.from(scrub(shown(v)).text);
      return [k, cps.length <= MAX_ARG ? cps.join('') : `${cps.slice(0, MAX_ARG).join('')}…`];
    }),
  );
  return { ...base, args: cut };
}

/** `notes` without repeats, worst first; the order of equals stays. */
export function ordered(notes: readonly Note[]): Note[] {
  const rank: Readonly<Record<NoteLevel, number>> = {
    missing: 0,
    approximated: 1,
    look: 2,
    info: 3,
  };
  const seen = new Set<string>();
  const out = notes.filter((n) => {
    const key = JSON.stringify([n.code, n.args]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}

export function verdictOf(notes: readonly Note[]): Verdict {
  if (notes.some((n) => n.level === 'missing')) return 'missing';
  return notes.some((n) => n.level === 'approximated') ? 'approximated' : 'exact';
}

/** A report is at most this many bytes (the server takes 512 KiB). */
export const MAX_REPORT_BYTES = 480 * 1024;

const bytes = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v)).length;

type Cut = (n: Note) => Note | null;
/** What goes when the queries weren't enough: the arguments of lesser notes, then the lesser notes. */
const SHORTER: readonly Cut[] = [
  (n) => (n.level === 'info' ? null : n),
  (n) => (n.level === 'look' ? { code: n.code, level: n.level, at: n.at } : n),
  (n) => (n.level === 'look' ? null : { code: n.code, level: n.level, at: n.at }),
];

/** The report of its parts; one over the limit loses its longest original queries first, then lesser notes. */
export function makeReport(
  board: readonly Note[],
  variables: readonly VariableReport[],
  panels: readonly PanelReport[],
): ImportReport {
  const verdicts = { exact: 0, approximated: 0, missing: 0 };
  for (const p of panels) verdicts[p.verdict] += 1;
  const look = panels.filter(
    (p) => p.verdict === 'exact' && p.notes.some((n) => n.level === 'look'),
  ).length;
  const all: ImportReport = { verdicts, look, board: ordered(board), variables, panels };
  let size = bytes(all);
  if (size <= MAX_REPORT_BYTES) return all;
  const texts = panels
    .flatMap((p, i) => (p.queries ?? []).map((q, k) => ({ i, k, n: bytes(q) + 1 })))
    .sort((a, b) => b.n - a.n);
  const gone = new Set<string>();
  for (const x of texts) {
    if (size <= MAX_REPORT_BYTES - 32) break;
    gone.add(`${String(x.i)}/${String(x.k)}`);
    size -= x.n;
  }
  let out: ImportReport = {
    ...all,
    panels: panels.map((p, i) => {
      if (p.queries === undefined) return p;
      const queries = p.queries.filter((_, k) => !gone.has(`${String(i)}/${String(k)}`));
      const rest: PanelReport & { queries?: readonly string[] } = { ...p, queries };
      if (queries.length === 0) delete rest.queries;
      return rest;
    }),
    cut: gone.size,
  };
  for (const shorter of SHORTER) {
    if (bytes(out) <= MAX_REPORT_BYTES) break;
    let n = 0;
    const cut = (xs: readonly Note[]): Note[] =>
      xs.flatMap((x) => {
        const y = shorter(x);
        if (y !== x) n += 1;
        return y === null ? [] : [y];
      });
    out = { ...out, panels: out.panels.map((p) => ({ ...p, notes: cut(p.notes) })) };
    out = { ...out, cut: (out.cut ?? 0) + n };
  }
  return out;
}
