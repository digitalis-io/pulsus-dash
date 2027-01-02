/**
 * The panel editor (#90): a modal workspace over the dimmed board that fills the viewport less a
 * margin (kit `ModalDialog` size `workspace`, owner decision 2026-12-01; T08-017's modal
 * exception). On a wide screen, two columns: on the left, a live preview of the draft panel, drawn
 * through the board panel's own query and `ChartFrame` path, over Query language and the queries;
 * on the right, Title, Visualisation and its options. The preview's height and the column split
 * move with their separators (`EditorSplit`). On a narrow screen, one column under a sticky preview. Every change updates the draft at once; the field errors of the last
 * invalid save show under their controls (T08-008). Esc, Done or a click outside closes it, and the
 * page returns focus with `focusAfterEditor`. The board behind is `aria-hidden` while it is open, so
 * the save status is mirrored at its foot. For PromQL the Query field is the PromQL editor with the
 * metric picker (plan #64 §3.8, A.10): the text goes to the draft on every change and runs on Run,
 * the Run keys or leaving the field; the dialog owns the preview's run, which shares the board
 * panel's key (the run text and the panel's width). After Visualisation come Unit (#290), Thresholds
 * and Legend (plan #64 Part B §3.10); every vis edit merges into the panel's `vis`, so a kind change keeps
 * them, and keeps only the options and values the new kind allows (`withKind`, board spec v3). A
 * bar chart has its options field in place of Legend (plan #173 Part 3b §4.5). A stored kind this
 * version does not draw (`PENDING_KINDS`) shows as a disabled option. They change the spec, not the
 * query key: the preview reruns nothing, except a bar chart's baseline offset. For LogQL the Query
 * field is the LogQL editor (plan #67 §3.5) with the same run rules; a language change keeps the
 * text, and the Auto option names what the preview's answer draws (Logs for log lines). A line or
 * stat has the Overrides section (#565); its draft cards are kept here, and closing with one asks once.
 */
import {
  memo,
  useCallback,
  useDeferredValue,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DataPanelSpec, DataVisKind, FieldError, QueryLang } from '../../api/types';
import type { PanelPatch } from '../../boards/editorState';
import { implicitNulls as implicitNullsOf, panelView } from '../../boards/panelRun';
import { FIELD_KINDS, PERCENT_KINDS } from '../../boards/fields';
import { tableData } from '../../boards/tableData';
import {
  fieldMessage,
  descriptionUnsupported,
  fieldColourUnsupported,
  fieldStyleUnsupported,
  fieldsUnsupported,
  INSTANT_V29_KINDS,
  kindFieldMessage,
  legendFormatUnsupported,
  legendListRefused,
  legendTableRefused,
  logDisplayRefused,
  statInstantUnsupported,
  stepUnsupported,
  styleUnsupported,
  unitsUnsupported,
} from '../../boards/fieldMessages';
import { valuesOfTable, valuesOfView, type FieldValues } from '../../boards/fieldValues';
import { FIELD_PROPS, isDraft, type FieldCard } from '../../boards/fieldsEditor';
import { changeKind, heldProps, type HeldFields } from '../../boards/heldFields';
import { PENDING_KINDS, runsInstant } from '../../boards/options';
import { fieldInfosOf } from '../../boards/panelFields';
import { belowBy, panelLegend } from '../../boards/legend';
import { usePanelWidth } from '../../boards/panelWidths';
import { onPhone } from '../../boards/useLegendLayout';
import {
  isMultiQuery,
  panelQueries,
  primaryQuery,
  withQueries,
  type RunTexts,
} from '../../boards/panelQueries';
import { useFieldCards } from '../../boards/useFieldCards';
import { tp } from '../../boards/t';
import type { PanelRun } from '../../boards/usePanelRun';
import { usePanelRuns } from '../../boards/usePanelRuns';
import type { Unit, ValueRange, VisKind, VisSpec } from '../../engine/api';
import { unitLabel } from '../../i18n/format';
import { useElementWidth } from '../../explore/useElementWidth';
import { t, type MessageId } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { panelCard } from './panelCard';
import { Select } from '../../kit/Select';
import { DescriptionField } from './DescriptionField';
import { TitleField } from './TitleField';
import { autoVis, EDITOR_VIS } from '../../vis/autovis';
import type { FieldInfo } from '../../vis/fields';
import { columnInfos, withFormats } from '../../vis/table/columns';
import type { TableField } from '../../vis/table/model';
import { resultLabelNames } from '../../vis/legendFormat';
import { BarchartOptionsField } from './BarchartOptionsField';
import { HistogramOptionsField } from './HistogramOptionsField';
import { PieOptionsField } from './PieOptionsField';
import { BargaugeOptionsField } from './BargaugeOptionsField';
import { BulletOptionsField, GaugeOptionsField } from './GaugeOptionsField';
import { useAfterFirstFrame } from './afterFirstFrame';
import styles from './Board.module.css';
import { propName } from './FieldControls';
import { FieldsSection, type FieldsSectionProps } from './FieldsSection';
import { PanelPreview } from './PanelFrame';
import { MappingDraftsContext, useMappingDrafts } from './mappingDrafts';
import { MappingsSection } from './MappingsSection';
import { TableOptionsField } from './TableOptionsField';
import { useColumnFormat } from './useColumnFormat';
import { PanelQueriesField, type PanelQueriesFieldProps } from './PanelQueriesField';
import { SplitHandle, useEditorSplits } from './EditorSplit';
import { percentOf, stepsInForce } from '../../vis/thresholds';
import { ThresholdsField } from './ThresholdsField';
import { LegendField } from './LegendField';
import { ShownField } from './ShownField';
import { LegendFormatField } from './LegendFormatField';
import { LogDisplayField } from './LogDisplayField';
import { StatOptionsField } from './StatOptionsField';
import { StateOptionsField } from './StateOptionsField';
import { MinStepField } from './StepFields';
import stepStyles from './StepFields.module.css';
import { StyleSection, type DrawnScale } from './StyleSection';
import { usePreviewVis } from './usePreviewVis';
import { UnitField } from './UnitField';

const LANGS: readonly { id: QueryLang; label: MessageId }[] = [
  { id: 'promql', label: 'editor.lang.promql' },
  { id: 'logql', label: 'editor.lang.logql' },
];

const VIS_LABELS: Readonly<Record<VisKind, MessageId>> = {
  line: 'editor.vis.line',
  bars: 'editor.vis.bars',
  heatmap: 'editor.vis.heatmap',
  stat: 'editor.vis.stat',
  barchart: 'editor.vis.barchart',
  pie: 'editor.vis.pie',
  geomap: 'editor.vis.geomap',
  stateTimeline: 'editor.vis.stateTimeline',
  bargauge: 'editor.vis.bargauge',
  histogram: 'editor.vis.histogram',
  gauge: 'editor.vis.gauge',
  bullet: 'editor.vis.bullet',
};

const NO_UNIT: Unit = { kind: 'none' };

type VisEdit = (
  next: DataPanelSpec['vis'],
  o?: { typing?: true; held?: HeldFields | null },
) => void;

/** The Scale option of the left axis a line spec draws (VIZ-014's auto log included). */
function drawnScaleOf(spec: VisSpec): DrawnScale {
  const s = spec.kind === 'line' ? spec.axes?.find((a) => a.side === 'left')?.scale : undefined;
  if (s === undefined || s.kind === 'linear') return 'linear';
  if (s.kind === 'log') return s.base === 2 ? 'log2' : 'log10';
  return 'symlog';
}

/**
 * `children` from the animation frame after this mounts: the Unit field appears a frame after a
 * kind change from Logs, so the preview's cached chart still paints in the first frame (#90 E13).
 * With `frames`, from the frame of that number.
 */
function AfterFirstFrame({ frames, children }: { frames?: number; children: ReactNode }) {
  return useAfterFirstFrame(frames) ? children : null;
}

/** `value` by its JSON: the same object while the JSON is unchanged, so memoised children skip. */
function useStable<T>(value: T): T {
  const key = JSON.stringify(value);
  return useMemo(() => JSON.parse(key) as T, [key]);
}

/** `vis` without the member `key` (absent, not undefined: the saved spec has no such key). */
function without(
  vis: DataPanelSpec['vis'],
  key: 'thresholds' | 'legend' | 'options',
): DataPanelSpec['vis'] {
  return Object.fromEntries(Object.entries(vis).filter(([k]) => k !== key)) as DataPanelSpec['vis'];
}

/**
 * A multi-query panel's language error (#204): the first `…/queries/<i>/lang` error, which the one
 * language select stands for.
 */
function langError(fields: readonly FieldError[], pointer: string): string | null {
  const f = fields.find(
    (x) => x.pointer.startsWith(`${pointer}/queries/`) && x.pointer.endsWith('/lang'),
  );
  return f === undefined ? null : fieldMessage(f.messageKey);
}

/** A stored pending kind as a disabled option, so the Select shows it (#173 Part 1). */
function pendingKind(kind: DataVisKind): { id: DataVisKind; label: string; disabled: true }[] {
  const label = PENDING_KINDS.has(kind) ? PENDING_LABELS[kind] : undefined;
  return label === undefined ? [] : [{ id: kind, label: t(label), disabled: true }];
}

const KINDS: readonly { id: DataVisKind; label: MessageId }[] = [
  { id: 'auto', label: 'editor.vis.auto' },
  { id: 'line', label: 'editor.vis.line' },
  { id: 'bars', label: 'editor.vis.bars' },
  { id: 'heatmap', label: 'editor.vis.heatmap' },
  { id: 'stat', label: 'editor.vis.stat' },
  { id: 'barchart', label: 'editor.vis.barchart' },
  { id: 'histogram', label: 'editor.vis.histogram' },
  { id: 'pie', label: 'editor.vis.pie' },
  { id: 'stateTimeline', label: 'editor.vis.stateTimeline' },
  // The map with its option defaults (plan #234 Part 3 §2): no options fieldset yet.
  { id: 'geomap', label: 'editor.vis.geomap' },
  { id: 'table', label: 'editor.vis.table' },
  { id: 'bargauge', label: 'editor.vis.bargauge' },
  { id: 'gauge', label: 'editor.vis.gauge' },
  { id: 'bullet', label: 'editor.vis.bullet' },
  { id: 'logs', label: 'editor.vis.logs' },
];

/** The labels of the kinds not drawn yet (`PENDING_KINDS`): shown, disabled, only when stored. */
const PENDING_LABELS: Readonly<Partial<Record<DataVisKind, MessageId>>> = {
  pie: 'editor.vis.pie',
  bargauge: 'editor.vis.bargauge',
};

interface VisExtrasProps {
  vis: DataPanelSpec['vis'];
  /** Another visualisation was just chosen: the shown fields stay as they are for this render. */
  hold: boolean;
  /** The query's missing-data default from the preview's answer (#411 §4.2); null before one. */
  implicitNulls: 'gap' | 'zero' | null;
  /** The left axis's scale as the preview draws it: the Style section's Scale placeholder. */
  drawnLeftScale: DrawnScale;
  /** Whether the preview draws a series on the right axis; null before a result (#565). */
  rightDrawn: boolean | null;
  /** The preview's fields as the overrides' matchers read them; null before a result (#565). */
  infos: readonly FieldInfo[] | null;
  /** Their values, which the mappings offer (#423). */
  values: FieldValues | null;
  /** `FieldsSectionProps.title`. */
  tileTitle: string;
  /** The Overrides section's cards, its drafts included, and whether closing asked about them. */
  cards: readonly FieldCard[];
  held: HeldFields | null;
  onCards: (next: readonly FieldCard[], kind: DataVisKind) => void;
  asked: boolean;
  /** The table's columns as the preview shows them (#888); null before a result, or for another kind. */
  columns: readonly TableField[] | null;
  /** Shows the settings of a column in the Overrides section. */
  onColumnCard: (field: string) => string | null;
  /** The card it goes to, a new object each time. */
  goTo: { readonly card: number } | null;
  onWent: () => void;
  /** The panel's primary language: the Query type's Instant is PromQL's (#551). */
  lang: QueryLang;
  /** A gauge's or bullet's scale as the preview resolved it: Min's and Max's placeholders. */
  drawnScale: ValueRange | null;
  /** The scales of its tiles or bars, own ones too (#565); null for another kind. */
  scales: FieldsSectionProps['scales'];
  /** The panel's refs (a table's Join by, #414). */
  refs: readonly string[];
  unit: Unit;
  /** The preview's query was rated: the Unit field's hint (#290 §4.4). */
  rateApplied: boolean;
  /** The kind the preview draws after Auto (null before it has drawn): the Unit field's hint. */
  drawnKind: VisKind | null;
  /** The label names of the preview's result: the Legend name field's hint (#204). */
  labels: readonly string[];
  /** The field errors under the panel's `/vis`. */
  fields: readonly FieldError[];
  pointer: string;
  readOnly: boolean;
  /** Why the panel's legend, set to the right, is below on the board (#888); null: it isn't. */
  legendBelow: ReturnType<typeof belowBy>;
  onVis: VisEdit;
}

/** `memo`'s test for a part that can be held: the same props by identity, or it stays as it is. */
function heldOrSame<P extends { readonly hold: boolean }>(a: P, b: P): boolean {
  return b.hold || (Object.keys(b) as (keyof P)[]).every((k) => Object.is(a[k], b[k]));
}

/** The step of what `run` shows: a log volume's own, a metric's as the server took it; null before an answer. */
function drawnStep(run: PanelRun): number | null {
  const o = run.outcome;
  if (o === null) return run.stream?.state?.series?.stepMs ?? null;
  if (o.result.kind === 'series' && o.result.source === 'range') return o.result.stepMs;
  return o.planned.stepMs ?? run.stepMs;
}

/** The query language and the queries: held like `VisExtras`, and memoised, so a run's progress in
 * the preview does not draw them again (#864). */
const QueriesPane = memo(function QueriesPane({
  panel,
  tenant,
  runTexts,
  runs,
  stepMs,
  fields,
  pointer,
  readOnly,
  onChange,
  onRun,
  onDegraded,
}: {
  hold: boolean;
  panel: DataPanelSpec;
  tenant: string;
  runTexts: RunTexts;
  runs: PanelQueriesFieldProps['runs'];
  /** The step of the preview's answer; null before one. */
  stepMs: number | null;
  fields: readonly FieldError[];
  pointer: string;
  readOnly: boolean;
  onChange: (patch: PanelPatch) => void;
  onRun: (texts: RunTexts) => void;
  onDegraded: (degraded: boolean) => void;
}) {
  const errorAt = (suffix: string): string | null => {
    const f = fields.find((x) => x.pointer === `${pointer}${suffix}`);
    if (f === undefined) return null;
    return stepUnsupported(f) ? tp('board.save.stepUnsupported') : fieldMessage(f.messageKey);
  };
  // Log lines have no step: only a setting that is there already can be seen and taken away.
  const steps = panel.vis.kind !== 'logs' || panel.minStep !== undefined;
  return (
    <div className={cx(styles['editorQueries'])} data-editor-queries="">
      <div className={stepStyles['row']}>
        <div className={cx(styles['editorLang'])}>
          <Select
            label={t('editor.lang')}
            value={primaryQuery(panel).lang}
            options={LANGS.map((l) => ({ id: l.id, label: t(l.label) }))}
            onChange={(lang) => {
              // Every data ref has the panel's language (#204).
              onChange(
                withQueries(
                  panel,
                  panelQueries(panel).map((q) => {
                    if (q.lang === 'expression') return q;
                    // A rankBy is PromQL's (board.query.rankBy.lang, #543).
                    const { rankBy, ...rest } = q;
                    return lang === 'promql' && rankBy !== undefined
                      ? { ...rest, lang, rankBy }
                      : { ...rest, lang };
                  }),
                ),
              );
            }}
            error={errorAt('/query/lang') ?? langError(fields, pointer)}
            isDisabled={readOnly}
          />
        </div>
        {steps && (
          <MinStepField
            value={panel.minStep}
            stepMs={stepMs}
            instant={runsInstant(panel.vis)}
            error={errorAt('/minStep')}
            readOnly={readOnly}
            onChange={(minStep) => {
              onChange({ minStep });
            }}
          />
        )}
      </div>
      <PanelQueriesField
        panel={panel}
        tenant={tenant}
        runTexts={runTexts}
        runs={runs}
        errorAt={errorAt}
        readOnly={readOnly}
        onChange={onChange}
        onRun={onRun}
        onDegraded={onDegraded}
      />
    </div>
  );
}, heldOrSame);

/** The Visualisation field, memoised (#864). */
const KindSelect = memo(function KindSelect({
  kind,
  autoLabel,
  oneQuery,
  error,
  readOnly,
  onKind,
}: {
  kind: DataVisKind;
  autoLabel: string;
  oneQuery: boolean;
  error: string | null;
  readOnly: boolean;
  onKind: (kind: DataVisKind) => void;
}) {
  return (
    <Select
      label={t('editor.vis')}
      value={kind}
      options={[
        ...KINDS.map((k) => ({
          id: k.id,
          label: k.id === 'auto' ? autoLabel : t(k.label),
          ...(k.id === 'logs' && !oneQuery ? { disabled: true as const } : {}),
        })),
        ...pendingKind(kind),
      ]}
      onChange={onKind}
      error={error}
      isDisabled={readOnly}
    />
  );
});

/**
 * Unit (#290 §4.4, every data kind but logs), Thresholds and Legend (§3.10); for a bar chart,
 * Thresholds and its options field instead of Legend (plan #173 Part 3b §4.5). Memoised, with stable props from the editor, so an edit
 * elsewhere in the dialog (title, language, query) does not render them again
 * (`bench:rooms-long-tasks`).
 */
const VisExtras = memo(function VisExtras({
  vis,
  unit,
  rateApplied,
  drawnKind,
  drawnScale,
  scales,
  implicitNulls,
  drawnLeftScale,
  rightDrawn,
  labels,
  refs,
  fields,
  infos,
  values,
  tileTitle,
  cards,
  held,
  onCards,
  asked,
  columns,
  onColumnCard,
  goTo,
  onWent,
  pointer,
  readOnly,
  lang,
  legendBelow,
  onVis,
}: VisExtrasProps) {
  const errorAt = useCallback(
    (suffix: string): string | null => {
      const f = fields.find((x) => x.pointer === `${pointer}${suffix}`);
      if (f === undefined) return null;
      // An older server's refusal of the unit (#290 §4.4) or of a legend name (#204), as the board
      // shows it.
      if (unitsUnsupported(f)) return t('board.save.unitsUnsupported');
      if (fieldsUnsupported(f)) return t('board.save.fieldsUnsupported');
      if (fieldStyleUnsupported(f)) return t('board.save.fieldStyleUnsupported');
      if (fieldColourUnsupported(f)) return tp('board.save.fieldColourUnsupported');
      if (styleUnsupported(f)) return t('board.save.styleUnsupported');
      if (legendFormatUnsupported(f)) return t('board.save.legendFormatUnsupported');
      if (legendTableRefused(vis, f)) return tp('board.save.legendTableUnsupported');
      if (legendListRefused(vis, f)) return t('board.save.legendListUnsupported');
      if (logDisplayRefused(vis, f)) return t('board.save.logDisplayUnsupported');
      if (statInstantUnsupported(f)) {
        return t(
          vis.kind === 'table'
            ? 'board.save.tableInstantUnsupported'
            : INSTANT_V29_KINDS.includes(vis.kind)
              ? 'board.save.instantKindsUnsupported'
              : 'board.save.statInstantUnsupported',
        );
      }
      return fieldMessage(f.messageKey);
    },
    [fields, pointer, vis],
  );
  // Stable, so a change of the query's language draws neither section again.
  const styleErrorAt = useCallback((suffix: string) => errorAt(`/vis${suffix}`), [errorAt]);
  const fieldsErrorAt = useCallback((suffix: string) => errorAt(`/vis/fields${suffix}`), [errorAt]);
  // After Style on a line, after the columns of a table, after Thresholds on the others (T28 §4.2).
  const overrides = FIELD_KINDS.includes(vis.kind) && (
    <AfterFirstFrame frames={2}>
      <div className={cx(styles['editorWide'])}>
        <FieldsSection
          vis={vis}
          title={tileTitle}
          cards={cards}
          onCards={onCards}
          fields={infos}
          values={values}
          refs={refs}
          implicitNulls={implicitNulls}
          scales={scales}
          held={held}
          errorAt={fieldsErrorAt}
          readOnly={readOnly}
          asked={asked}
          goTo={goTo}
          onWent={onWent}
          onVis={onVis}
        />
      </div>
    </AfterFirstFrame>
  );
  return (
    <>
      {vis.kind !== 'logs' && (
        <AfterFirstFrame>
          <div className={cx(styles['editorWide'])}>
            <UnitField
              vis={vis}
              rateApplied={rateApplied}
              drawnKind={drawnKind}
              errorAt={(suffix) => errorAt(`/vis/unit${suffix}`)}
              readOnly={readOnly}
              onVis={onVis}
            />
          </div>
        </AfterFirstFrame>
      )}
      {/* The Style section, after Unit, for line panels only (#411; bars gain it with #69). */}
      {vis.kind === 'line' && (
        <div className={cx(styles['editorWide'])}>
          <StyleSection
            vis={vis}
            implicitNulls={implicitNulls}
            drawnLeftScale={drawnLeftScale}
            rightDrawn={rightDrawn}
            errorAt={styleErrorAt}
            readOnly={readOnly}
            onVis={onVis}
          />
        </div>
      )}
      {vis.kind === 'line' && overrides}
      {/* A state timeline's states are its mappings', and a histogram has no thresholds (T21 §5). */}
      {vis.kind === 'stateTimeline' ? (
        <div className={cx(styles['editorWide'])}>
          <StateOptionsField
            vis={vis}
            errorAt={(suffix) => errorAt(`/vis/options/${suffix}`)}
            readOnly={readOnly}
            onVis={onVis}
          />
        </div>
      ) : vis.kind === 'histogram' ? null : (
        <div className={cx(styles['editorWide'])}>
          <ThresholdsField
            value={vis.thresholds}
            onChange={(thresholds) => {
              onVis(thresholds === undefined ? without(vis, 'thresholds') : { ...vis, thresholds });
            }}
            errorAt={(suffix) => errorAt(`/vis/thresholds${suffix}`)}
            unit={unit}
            readOnly={readOnly}
            {...(PERCENT_KINDS.includes(vis.kind) ? { percent: percentOf(vis) } : {})}
          />
        </div>
      )}
      {FIELD_KINDS.includes(vis.kind) && (
        <AfterFirstFrame frames={3}>
          <div className={cx(styles['editorWide'])}>
            <MappingsSection
              vis={vis}
              infos={infos}
              values={values}
              errorAt={fieldsErrorAt}
              readOnly={readOnly}
              onVis={onVis}
            />
          </div>
        </AfterFirstFrame>
      )}
      {vis.kind !== 'line' && vis.kind !== 'table' && overrides}
      {vis.kind === 'geomap' || vis.kind === 'stateTimeline' ? null : vis.kind === 'histogram' ? (
        <div className={cx(styles['editorWide'])}>
          <HistogramOptionsField
            options={vis.options}
            errorAt={(key) => errorAt(`/vis/options/${key}`)}
            readOnly={readOnly}
            lang={lang}
            onChange={(options) => {
              onVis(options === undefined ? without(vis, 'options') : { ...vis, options });
            }}
          />
        </div>
      ) : vis.kind === 'pie' ? (
        <div className={cx(styles['editorWide'])}>
          <PieOptionsField
            options={vis.options}
            errorAt={(key) => errorAt(`/vis/options/${key}`)}
            readOnly={readOnly}
            lang={lang}
            onChange={(options) => {
              onVis(options === undefined ? without(vis, 'options') : { ...vis, options });
            }}
          />
        </div>
      ) : vis.kind === 'table' ? (
        <div className={cx(styles['editorWide'])}>
          <TableOptionsField
            options={vis.options}
            labels={labels}
            refs={refs}
            columns={columns}
            onFormat={onColumnCard}
            thresholds={(stepsInForce(vis)?.steps.length ?? 0) > 0}
            errorAt={(key) => errorAt(`/vis/options/${key}`)}
            readOnly={readOnly}
            onChange={(options) => {
              onVis(options === undefined ? without(vis, 'options') : { ...vis, options });
            }}
          />
        </div>
      ) : vis.kind === 'bargauge' ? (
        <div className={cx(styles['editorWide'])}>
          <BargaugeOptionsField
            options={vis.options}
            errorAt={(key) => errorAt(`/vis/options/${key}`)}
            readOnly={readOnly}
            lang={lang}
            onChange={(options) => {
              onVis(options === undefined ? without(vis, 'options') : { ...vis, options });
            }}
          />
        </div>
      ) : vis.kind === 'gauge' || vis.kind === 'bullet' ? (
        <div className={cx(styles['editorWide'])}>
          {(() => {
            const Field = vis.kind === 'gauge' ? GaugeOptionsField : BulletOptionsField;
            return (
              <Field
                options={vis.options}
                errorAt={(key) => errorAt(`/vis/options/${key}`)}
                readOnly={readOnly}
                scale={drawnScale}
                unitSuffix={unitLabel(unit)}
                onChange={(options) => {
                  onVis(options === undefined ? without(vis, 'options') : { ...vis, options });
                }}
              />
            );
          })()}
        </div>
      ) : vis.kind === 'barchart' ? (
        <div className={cx(styles['editorWide'])}>
          <BarchartOptionsField
            options={vis.options}
            errorAt={(key) => errorAt(`/vis/options/${key}`)}
            readOnly={readOnly}
            lang={lang}
            onChange={(options) => {
              onVis(options === undefined ? without(vis, 'options') : { ...vis, options });
            }}
          />
        </div>
      ) : (
        <div className={cx(styles['editorWide'])}>
          <LegendField
            vis={vis}
            errorAt={(suffix) => errorAt(`/vis/legend${suffix}`)}
            readOnly={readOnly}
            below={legendBelow}
            onVis={onVis}
          />
        </div>
      )}
      <ShownField vis={vis} error={errorAt('/vis/shown')} readOnly={readOnly} onVis={onVis} />
      {vis.kind === 'table' && overrides}
      {vis.kind === 'stat' && (
        <div className={cx(styles['editorWide'])}>
          <StatOptionsField
            vis={vis}
            errorAt={(key) => errorAt(`/vis/options/${key}`)}
            readOnly={readOnly}
            onVis={onVis}
          />
        </div>
      )}
      {vis.kind === 'logs' && (
        <div className={cx(styles['editorWide'])}>
          <LogDisplayField
            vis={vis}
            errorAt={(key) => errorAt(`/vis/options/${key}`)}
            readOnly={readOnly}
            onVis={onVis}
          />
        </div>
      )}
      {/* Every kind that names series (#204): not a heatmap's buckets or a log panel. */}
      {vis.kind !== 'logs' && vis.kind !== 'heatmap' && (
        <div className={cx(styles['editorWide'])}>
          <LegendFormatField
            vis={vis}
            labels={labels}
            error={errorAt('/vis/legendFormat')}
            readOnly={readOnly}
            onVis={onVis}
          />
        </div>
      )}
    </>
  );
}, heldOrSame);

export interface PanelEditorProps {
  /** A data panel: a widget opens no editor here (plan #198 Part 1 §4.2). */
  panel: DataPanelSpec;
  /** The preview's data query. */
  tenant: string;
  /** The panel's JSON pointer (`/panels/0`, `/sections/1/panels/2`). */
  pointer: string;
  fields: readonly FieldError[];
  readOnly: boolean;
  /** The page's save status line, mirrored in the dialog: the board behind is aria-hidden. */
  statusText: string;
  /** The texts the preview and the panel behind run, by ref (§4.4; #204). */
  runTexts: RunTexts;
  /** Runs of the same text (plan #67 §3.5): a LogQL stream preview's new pager each. */
  runSeq?: number;
  /** The Query field failed to load an import: the preview runs degraded (#147). */
  runDegraded: boolean;
  /** The PromQL Query field reports whether its imports failed (#147). */
  onDegraded: (degraded: boolean) => void;
  /** Run `texts`: BoardPage sets the run texts, or reruns them when they are already the run texts. */
  onRun: (texts: RunTexts) => void;
  /** What the panel's kind refuses of its field overrides, held until the draft is saved (#565). */
  held?: HeldFields | null;
  /** `held` when the edit changes it. */
  onChange: (patch: PanelPatch, held?: HeldFields | null) => void;
  onRemove: () => void;
  onClose: () => void;
  /** Asked before the dialog closes: false keeps it open (`ModalDialog`'s `onCloseRequest`). */
  onCloseRequest?: () => boolean;
}

/** What is held of the overrides, and until when. */
function heldText(held: HeldFields): string {
  const names = heldProps(held, FIELD_PROPS).map(propName).join(', ');
  const n = held.overrides.length;
  return n === 0
    ? t('editor.fields.held', { names })
    : t(n === 1 ? 'editor.fields.heldOf.one' : 'editor.fields.heldOf', { names, n });
}

export function PanelEditor({
  panel,
  tenant,
  pointer,
  fields,
  readOnly,
  statusText,
  runTexts,
  runSeq = 0,
  runDegraded,
  onDegraded,
  onRun,
  held = null,
  onChange,
  onRemove,
  onClose,
  onCloseRequest,
}: PanelEditorProps) {
  const errorAt = (suffix: string): string | null => {
    const f = fields.find((x) => x.pointer === `${pointer}${suffix}`);
    if (f === undefined) return null;
    if (descriptionUnsupported(f)) return tp('board.save.descriptionUnsupported');
    // An older server's refusal of a map panel (plan #234 Part 1 §4.5), as the board shows it.
    return suffix === '/vis/kind'
      ? kindFieldMessage(panel.vis.kind, f.messageKey)
      : fieldMessage(f.messageKey);
  };
  // The panel's own body width, so the preview sends what the panel sends; its own as a fallback.
  const [previewBody, ownWidth] = useElementWidth<HTMLDivElement>();
  const shared = usePanelWidth(panel.id);
  const legendWidth = shared ?? ownWidth;
  const legendBelow = belowBy(
    legendWidth !== null && onPhone() ? 0 : legendWidth,
    panel.grid.h,
    panelLegend(panel.vis),
  );
  const { run, refs, ranks, badSteps, wide } = usePanelRuns({
    tenant,
    panel,
    texts: runTexts,
    enabled: true,
    widthPx: shared ?? ownWidth,
    runSeq,
    editing: false,
    degraded: runDegraded,
  });
  const outcome = run.outcome;
  const visFields = useAfterFirstFrame();
  // The preview frame's unit, for the threshold label placeholders.
  const { unit, drawnKind, drawnScale, scales, implicitNulls, drawnLeftScale, rightDrawn } =
    useMemo(() => {
      const v = panelView(run, panel.vis, '', 'preview');
      if (v.kind !== 'frame') {
        const bars = v.kind === 'bargauge' ? v.model.spec : null;
        return {
          unit: NO_UNIT,
          drawnKind: null,
          drawnScale: null,
          scales: bars === null ? null : { all: bars.scale, own: bars.tileScale },
          implicitNulls: null,
          drawnLeftScale: 'linear' as const,
          rightDrawn: null,
        };
      }
      const tiles = v.spec.kind === 'gauge' || v.spec.kind === 'bullet' ? v.spec : null;
      // The query's own missing-data default (#411 §4.2), never the stored `nulls`; and the left
      // axis's scale as drawn, so the editor names VIZ-014's auto log.
      return {
        unit: v.spec.unit,
        drawnKind: v.vis,
        drawnScale: tiles?.scale ?? null,
        scales: tiles === null ? null : { all: tiles.scale, own: tiles.tileScale },
        implicitNulls: implicitNullsOf(v.result),
        drawnLeftScale: drawnScaleOf(v.spec),
        rightDrawn:
          v.spec.kind === 'line' &&
          Object.values(v.spec.seriesStyle ?? {}).some((s) => s.axis === 'right'),
      };
    }, [run, panel.vis]);
  // The Overrides section (#565): its cards, and the preview's fields before any display name.
  const [cards, setCards] = useFieldCards(panel.vis);
  const { kind: visKind, legendFormat, options } = panel.vis;
  // A table's fields are its columns (#888): from the same rows as the preview's.
  const table = useMemo(
    () => (visKind === 'table' ? tableData(panel, refs) : null),
    [visKind, panel, refs],
  );
  const [infos, values] = useMemo((): [readonly FieldInfo[] | null, FieldValues | null] => {
    if (table !== null)
      return table.results.length === 0
        ? [null, null]
        : [columnInfos(table.model, table.sources), valuesOfTable(table.model)];
    if (!FIELD_KINDS.includes(visKind)) return [null, null];
    const bare = {
      kind: visKind,
      ...(legendFormat === undefined ? {} : { legendFormat }),
      ...(options === undefined ? {} : { options }),
    };
    const view = panelView(run, bare, '', 'preview');
    return [fieldInfosOf(view, run.outcome?.sources), valuesOfView(view)];
  }, [table, run, visKind, legendFormat, options]);
  // Only where it colours a tile, so a title being typed draws no section again.
  const byTitle =
    visKind === 'stat' &&
    (infos?.length === 1 || infos?.some((f) => Object.keys(f.labels).length === 0) === true);
  const tileTitle = byTitle ? panel.title : '';
  const columns = useMemo(
    () =>
      table === null || table.results.length === 0
        ? null
        : withFormats(table.model, panel.vis, table.sources).fields,
    [table, panel.vis],
  );
  // The cards the last close asked about: a draft is never dropped in silence. Any edit asks anew.
  const [askedOf, setAskedOf] = useState<readonly FieldCard[] | null>(null);
  const { drafts: mappingDrafts, ask: askMappings } = useMappingDrafts();
  const closeRequest = (): boolean => {
    const drafts = !readOnly && FIELD_KINDS.includes(visKind) && cards.some(isDraft);
    const cardAsks = drafts && askedOf !== cards;
    if (cardAsks) setAskedOf(cards);
    // What is typed for a mapping and not stored counts as well.
    if (askMappings() || cardAsks) return false;
    return onCloseRequest?.() ?? true;
  };
  // Stable props for `VisExtras`: the latest `onChange`, the unit and the `/vis` errors by value.
  const latestOnChange = useRef(onChange);
  const latestOnRun = useRef(onRun);
  const latestVis = useRef(panel.vis);
  const latestHeld = useRef(held);
  useLayoutEffect(() => {
    latestOnChange.current = onChange;
    latestOnRun.current = onRun;
    latestVis.current = panel.vis;
    latestHeld.current = held;
  });
  // Whether the last vis edit was a keystroke in a text field: only then does the preview wait
  // (`usePreviewVis`, #411 §4.1); the draft itself is written at once.
  const typing = useRef(false);
  const onVis = useCallback<VisEdit>((next, o) => {
    // An edit of the fields that are about to be replaced: never brings their kind back.
    if (next.kind !== latestVis.current.kind) return;
    typing.current = o?.typing === true;
    if (o?.held === undefined) latestOnChange.current({ vis: next });
    else latestOnChange.current({ vis: next }, o.held);
  }, []);
  const onCards = useCallback(
    (next: readonly FieldCard[], kind: DataVisKind) => {
      // As `onVis`: a card of the old kind's fields goes with them.
      if (kind === latestVis.current.kind) setCards(next);
    },
    [setCards],
  );
  // A table column's settings, from its header in the preview or its row in the Columns list (#888).
  const { onColumn, onColour, onColumnCard, goTo, onWent } = useColumnFormat({
    cards,
    setCards,
    infos,
    vis: panel.vis,
    held,
    onVis: (next, nextHeld, byKey) => {
      typing.current = byKey;
      if (nextHeld === held) onChange({ vis: next });
      else onChange({ vis: next }, nextHeld);
    },
  });
  const onKind = useCallback((kind: DataVisKind) => {
    typing.current = false;
    const to = changeKind(latestVis.current, latestHeld.current, kind);
    latestOnChange.current({ vis: to.vis }, to.held);
  }, []);
  // The queries' edits: a legend name that moves to the panel goes into the vis of now.
  const onPanelEdit = useCallback((patch: PanelPatch) => {
    const name = patch.vis?.legendFormat;
    latestOnChange.current(
      name === undefined ? patch : { ...patch, vis: { ...latestVis.current, legendFormat: name } },
    );
  }, []);
  const onRunNow = useCallback((texts: RunTexts) => {
    latestOnRun.current(texts);
  }, []);
  const previewVis = usePreviewVis(panel.vis, typing);
  const previewPanel = useMemo(() => ({ ...panel, vis: previewVis }), [panel, previewVis]);
  // Choosing a visualisation shows it in the next frame; its own fields replace the old ones in a
  // render after that one, so the two are never one task (#864). Any other edit shows at once.
  const formKind = useDeferredValue(visKind);
  const stableUnit = useStable(unit);
  const stableScales = useStable(scales);
  const labels = useStable(
    useMemo(() => (outcome === null ? [] : resultLabelNames(outcome.result)), [outcome]),
  );
  const visErrors = useStable(fields.filter((f) => f.pointer.startsWith(`${pointer}/vis/`)));
  const refList = useStable(panelQueries(panel).map((q) => q.ref));
  const primaryLang: QueryLang = primaryQuery(panel).lang;
  // A LogQL answer (plan #67 §3.5): a stream answer draws log lines, a metric answer a line.
  const streamPhase = run.stream?.state?.phase ?? null;
  const steps = (stepsInForce(panel.vis)?.steps.length ?? 0) > 0;
  const hasTarget = panel.vis.options?.target !== undefined;
  const autoLabel = useMemo(() => {
    if (streamPhase === 'streams') return t('explore.vis.auto', { vis: t('editor.vis.logs') });
    if (streamPhase === 'series' || outcome?.logKind === 'series') {
      return t('explore.vis.auto', { vis: t(VIS_LABELS.line) });
    }
    const vis =
      outcome === null || outcome.logKind !== undefined
        ? null
        : autoVis({
            histogram: outcome.planned.histogram,
            rateApplied: outcome.planned.rateApplied,
            result: outcome.result,
            // The draft preview's set (T22-031): a value against a threshold or target is a bullet.
            available: EDITOR_VIS,
            thresholds: steps,
            target: hasTarget,
          }).vis;
    return vis === null ? t('editor.vis.auto') : t('explore.vis.auto', { vis: t(VIS_LABELS[vis]) });
  }, [outcome, streamPhase, steps, hasTarget]);
  // T22 §4.8.3: the notice under the kind select when Auto would give a bullet.
  const autoBullet =
    panel.vis.kind === 'auto' && drawnKind === 'bullet'
      ? t(steps ? 'editor.vis.autoBullet' : 'editor.vis.autoBulletTarget')
      : null;
  // The workspace's splits (owner decision 2026-12-01), as custom properties the CSS sizes from.
  const workspace = useRef<HTMLDivElement>(null);
  const mainColumn = useRef<HTMLDivElement>(null);
  const [splits, setSplit] = useEditorSplits();
  useLayoutEffect(() => {
    const el = workspace.current;
    if (el === null) return;
    el.style.setProperty('--editor-preview-share', String(splits.preview));
    el.style.setProperty('--editor-main-share', String(splits.main));
  }, [splits]);
  return (
    <ModalDialog
      title={t('editor.title')}
      icon="pencil"
      isOpen
      size="workspace"
      origin={() => panelCard(document, panel.id)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onCloseRequest={closeRequest}
    >
      <div className={cx(styles['editorBody'])}>
        <div ref={workspace} className={cx(styles['editorWorkspace'])} data-editor-workspace="">
          <div ref={mainColumn} className={cx(styles['editorMain'])}>
            <div className={cx(styles['editorPreview'])}>
              <PanelPreview
                panel={previewPanel}
                run={run}
                refs={refs}
                ranks={ranks}
                badSteps={badSteps}
                wide={wide}
                bodyRef={previewBody}
                {...(readOnly ? {} : { onColumn, onColour })}
              />
            </div>
            <SplitHandle
              which="preview"
              label={t('editor.splitPreview')}
              value={splits.preview}
              container={() => mainColumn.current}
              onChange={setSplit}
            />
            <QueriesPane
              hold={formKind !== visKind}
              panel={panel}
              tenant={tenant}
              runTexts={runTexts}
              runs={refs}
              stepMs={drawnStep(run)}
              fields={fields}
              pointer={pointer}
              readOnly={readOnly}
              onChange={onPanelEdit}
              onRun={onRunNow}
              onDegraded={onDegraded}
            />
          </div>
          <SplitHandle
            which="main"
            label={t('editor.splitColumns')}
            value={splits.main}
            container={() => workspace.current}
            onChange={setSplit}
          />
          <div className={cx(styles['editorFields'])} data-editor-options="">
            <TitleField
              value={panel.title}
              onChange={(title) => {
                onChange({ title });
              }}
              error={errorAt('/title')}
              readOnly={readOnly}
            />
            <DescriptionField
              value={panel.description}
              onChange={(description) => {
                onChange({ description });
              }}
              error={errorAt('/description')}
              readOnly={readOnly}
            />
            <KindSelect
              kind={visKind}
              autoLabel={autoLabel}
              // A logs panel has one query (board.queries.kind, #204).
              oneQuery={!isMultiQuery(panel)}
              error={errorAt('/vis/kind')}
              readOnly={readOnly}
              onKind={onKind}
            />
            {autoBullet !== null && (
              <p className={cx(styles['unitHint'])} role="status" data-auto-bullet="">
                {autoBullet}
              </p>
            )}
            {/* Always there: a screen reader reads a text that comes into a status, not a new one. */}
            <p
              className={cx(styles['unitHint'], styles['heldHint'])}
              role="status"
              data-held-fields=""
            >
              {held === null ? null : heldText(held)}
            </p>
            {visFields && (
              <MappingDraftsContext value={mappingDrafts}>
                <VisExtras
                  hold={formKind !== visKind}
                  vis={panel.vis}
                  unit={stableUnit}
                  rateApplied={outcome?.planned.rateApplied === true}
                  drawnKind={drawnKind}
                  drawnScale={drawnScale}
                  scales={stableScales}
                  implicitNulls={implicitNulls}
                  drawnLeftScale={drawnLeftScale}
                  rightDrawn={rightDrawn}
                  infos={infos}
                  values={values}
                  tileTitle={tileTitle}
                  cards={cards}
                  held={held}
                  onCards={onCards}
                  asked={askedOf === cards}
                  columns={columns}
                  onColumnCard={onColumnCard}
                  goTo={goTo}
                  onWent={onWent}
                  labels={labels}
                  refs={refList}
                  fields={visErrors}
                  pointer={pointer}
                  readOnly={readOnly}
                  lang={primaryLang}
                  legendBelow={legendBelow}
                  onVis={onVis}
                />
              </MappingDraftsContext>
            )}
          </div>
        </div>
        <div className={cx(styles['editorActions'])}>
          <Button onPress={onRemove} isDisabled={readOnly}>
            {t('editor.remove')}
          </Button>
          <p
            role="status"
            aria-label={t('board.saveStatus')}
            className={cx(styles['editorStatus'])}
          >
            {statusText}
          </p>
          <Button variant="primary" slot="close">
            {t('editor.close')}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
