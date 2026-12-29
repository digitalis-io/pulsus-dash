/**
 * The Inspector contract (T25 §5): the origin of an inspect, the target union every kind emits, the
 * shared selection and the request the host receives. Every field is `readonly`. A new kind adds a
 * member to `InspectorTarget` and a case to `inspectorModel` (T25-002).
 */
import type { LogLevel } from '../data/logFrame';
import type { CategoryRow, Mark } from '../data/frames';
import type {
  FieldFormat,
  FieldFormats,
  FrameSelection,
  PartFacts,
  RunFacts,
  TimeWindow,
  Unit,
  ValueRange,
} from '../engine/api';
import type { ZoomOrigin } from '../kit/zoomOrigin';
import type { BoardFilter } from '../state/boardParams';
import type { ContextSearch } from '../state/contextSearch';
import type { State } from '../theme/stateColours';
import type { GeoInspectorTarget } from '../vis/geo/targets';
import type { TableRowTarget } from '../vis/table/rowTargetTypes';
import type { BinInspectorTarget } from '../vis/transforms/binTarget';
import type { InspectorAccent } from './accent';
import type { MemberSection } from './members';

export type Labels = Readonly<Record<string, string>>;

export interface InspectOrigin {
  readonly surface: 'board' | 'explore';
  /** The board panel; null on Explore. */
  readonly panelId: string | null;
  readonly title: string;
  /** Board: the panel's `run.expanded`; Explore: `q`; null before a run. */
  readonly query: { readonly lang: 'promql' | 'logql'; readonly text: string } | null;
  readonly window: TimeWindow;
  readonly unit: Unit | null;
  /** A line's field formats by series key (#421, ADR-0071); absent = `unit` for every series. */
  readonly formats?: FieldFormats | null;
  /** The colours of the chart's series or tiles, 0..7 by key, that aren't their usual ones (T28-004, ADR-0095). */
  readonly colours?: Readonly<Record<string, number>>;
}

/**
 * A bar's or a stat tile's inspect (T25-002, T22 §5.1; the tile from #174): the mark, its panel and
 * the window it was reduced over.
 */
export interface InspectTarget {
  readonly panelId: string | null;
  readonly kind: 'barchart' | 'stat' | 'pie' | 'gauge' | 'bullet';
  readonly title: string;
  readonly mark: Mark;
  readonly members: CategoryRow['members'];
  readonly unit: Unit;
  /** The mark's own format (#565, ADR-0071); absent = `unit` at 3 digits. */
  readonly format?: FieldFormat;
  readonly window: TimeWindow;
  readonly query: { readonly lang: 'promql' | 'logql'; readonly text: string } | null;
  /** A gauge's or bullet's (T22-034, #431): the bullet's target (null: none); absent elsewhere. */
  readonly target?: number | null;
  /** A gauge's or bullet's scale (T22-034); absent elsewhere. */
  readonly scale?: ValueRange;
  /** In the state's place: why the panel does not judge the mark (`unjudgedText`); null or absent: it does. */
  readonly unjudged?: string | null;
}

/**
 * A state timeline segment's inspect (T21 §5, T21-009): the part under the pointer ("At <time>"),
 * what is drawn there ("Shown as": the run, or the reduction mark with its members), and the run
 * the selection's interval comes from. `query` is the origin's, filled when the inspect is made.
 */
export interface StateInspectorTarget {
  readonly kind: 'stateRun';
  readonly panelId: string;
  readonly seriesKey: string;
  readonly labels: Labels;
  /** The series' shown name. */
  readonly name: string;
  readonly query: { readonly lang: 'promql' | 'logql'; readonly expanded: string } | null;
  /** Pointer: the clicked instant; keyboard: the focused mark's start. */
  readonly atMs: number;
  readonly selected: PartFacts;
  readonly displayed: RunFacts;
  readonly reason: 'covers' | 'reduced';
  /** The run covering `atMs` (the selection's interval, T21-009). */
  readonly run: RunFacts;
  /** The parts `displayed` holds. */
  readonly parts: number;
}

/** I1's targets, #173's `mark`, #234's `geo`, #170's `stateRun`, #414's `tableRow` and #208's `bin` (T25 §5); #177 adds `flame`. */
export type InspectorTarget =
  | {
      readonly type: 'point';
      readonly vis: 'line' | 'bars';
      readonly key: string;
      readonly labels: Labels;
      readonly name: string;
      readonly tMs: number;
      readonly value: number;
      /** A bar over time: the step it covers (#849). */
      readonly span?: TimeWindow;
    }
  | {
      readonly type: 'bucket';
      /** The bound index. */
      readonly index: number;
      readonly tMs: number;
      readonly toMs: number;
      readonly lower: number | null;
      readonly upper: number;
      readonly count: number;
      /** The steps it is the highest of; absent: one (#857). */
      readonly steps?: number;
      readonly countUnit: Unit;
    }
  | {
      readonly type: 'value';
      readonly key: string | null;
      readonly labels: Labels;
      readonly name: string;
      readonly value: number;
      readonly tMs: number | null;
      readonly state: State | null;
      /** The tile's own format (#421, T28-005); absent: the panel's unit. */
      readonly format?: FieldFormat;
    }
  | {
      readonly type: 'logLine';
      readonly streamKey: string;
      readonly labels: Labels;
      readonly tsNs: bigint;
      readonly level: LogLevel;
      readonly line: string;
      readonly metadata: Labels | null;
      readonly parsed: Labels | null;
    }
  | { readonly type: 'mark'; readonly target: InspectTarget }
  /** A geomap mark, cluster, aggregate or group (T25 §4.9, T24 §5.16; #234 Part 3). */
  | { readonly type: 'geo'; readonly target: GeoInspectorTarget }
  /** A state timeline segment (T21-009, #170). */
  | { readonly type: 'stateRun'; readonly target: StateInspectorTarget }
  /** A table row (T25-002, T22-026; #414): its fields, values, units, states and labels. */
  | { readonly type: 'tableRow'; readonly target: TableRowTarget }
  /** A histogram bin (T21 §5, T21-015, T25-011; #208). */
  | { readonly type: 'bin'; readonly target: BinInspectorTarget };

/** The page selection: the engine seam's `FrameSelection` (ADR-0025). */
export type Selection = FrameSelection;

export interface SelectionSource {
  readonly kind: 'mark' | 'tableRow' | 'brush' | 'member';
  readonly panelId: string | null;
}

/** A deeper view inside the open request (T25 §4.8): its target, selection and breadcrumb title. */
export interface NavView {
  readonly target: InspectorTarget;
  readonly selection: Selection;
  readonly title: string;
}

export interface InspectRequest {
  readonly origin: InspectOrigin;
  readonly target: InspectorTarget;
  readonly selection: Selection;
  readonly source: 'pointer' | 'keyboard';
  readonly returnFocus: HTMLElement | null;
  /**
   * What the sheet zooms open from and closes back into (#282): the pressed log row or chart point.
   * Omitted: the host reads the last press (`lastZoomOrigin`); null: none (the sheet fades).
   */
  readonly zoom?: ZoomOrigin | null;
}

export type PivotId = 'explore' | 'logs' | 'traces' | 'profiles' | 'entity' | 'labelFilter';

export interface Pivot {
  readonly id: PivotId;
  readonly label: string;
  /** Null when unavailable. */
  readonly href: string | null;
  /** Set ⇔ `href` is null. */
  readonly reason: string | null;
  /** Filter keys this pivot does not carry (logs). */
  readonly notCarried: readonly string[];
  /** The Context lines under an enabled chip (T25-010); [] for a disabled one. */
  readonly context: readonly string[];
  /** A Label filter chip's pair (T25 §4.3, #193); absent on every other chip. */
  readonly filter?: BoardFilter;
}

export interface PivotContext {
  readonly search: ContextSearch;
  /** Board `f=`, in URL order; [] on Explore. */
  readonly filters: readonly BoardFilter[];
}

export interface InspectorEnv {
  readonly tenant: string;
  readonly ctx: PivotContext;
  readonly timeZone: string;
  readonly capabilities: {
    readonly investigations: boolean;
    readonly alerting: boolean;
    readonly ai: boolean;
  };
}

export interface InspectorFact {
  readonly label: string;
  readonly value: string;
}

export interface InspectorAction {
  readonly id: 'pin' | 'alert' | 'ai';
  readonly label: string;
  /** Why it is disabled; null when enabled. */
  readonly reason: string | null;
}

export interface InspectorModel {
  readonly heading: string;
  /** `formatClockMs(t)`, or '' without an instant. */
  readonly subheading: string;
  readonly primary: string;
  /** The end of `primary` that is written small: the number beside a mapping's text (T28-005); absent: a unit, if any. */
  readonly aside?: string;
  readonly primaryKind: 'value' | 'line';
  /** A crossed threshold's state (colour and glyph), else null. */
  readonly primaryState: State | null;
  readonly facts: readonly InspectorFact[];
  /** By key. */
  readonly labels: readonly (readonly [string, string])[];
  readonly extraLabels: readonly {
    readonly title: 'Metadata' | 'Parsed';
    readonly labels: readonly (readonly [string, string])[];
  }[];
  readonly members: MemberSection | null;
  readonly pivots: readonly Pivot[];
  readonly query: { readonly lang: 'PromQL' | 'LogQL'; readonly text: string } | null;
  readonly actions: readonly InspectorAction[];
  readonly announce: string;
  readonly copyValue: string;
  /**
   * The context accent (owner decision 2026-12-01, T25 §4.4): the log line's level, the state, the
   * series colour, or none.
   */
  readonly accent: InspectorAccent;
}
