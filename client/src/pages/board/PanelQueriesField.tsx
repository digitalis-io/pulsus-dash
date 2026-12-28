/**
 * The panel editor's queries (#204; SRF-030, T07 §4.14 v1, board spec v15): one query is today's
 * Query field. Add query and Add expression add refs B–D (the first free letter, at most four);
 * with two or more, each ref is a block with its letter, Move up, Move down and Remove, its Query
 * field (PromQL or LogQL, `Query B`) or Expression field (`Expression C`, a text such as `A / B`),
 * and its Legend name; every data query has its Data interval (ADR-0092); a PromQL query that may hold a top-k has its Rank series by (#543). Edits go
 * to the draft at once (one data ref left writes `query` again,
 * `withQueries`); a ref runs on its field's Run rules, the others keep their run texts. Every data
 * ref has the panel's language.
 */
import type { JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import type { PanelPatch } from '../../boards/editorState';
import {
  nextRef,
  panelQueries,
  withQueries,
  type QueryRef,
  type RefQuery,
  type RunTexts,
} from '../../boards/panelQueries';
import type { RankBy } from '../../boards/rank';
import type { PanelRun } from '../../boards/usePanelRun';
import type { Diagnostic } from '../../editor/lang/types';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { TextField } from '../../kit/TextField';
import { isLegendFormat } from '../../vis/legendFormat';
import styles from './Board.module.css';
import { PanelLogqlField } from './PanelLogqlField';
import { PanelQueryField } from './PanelQueryField';
import { RankByField } from './RankByField';
import { DataIntervalField } from './StepFields';

export interface PanelQueriesFieldProps {
  readonly panel: DataPanelSpec;
  readonly tenant: string;
  /** What each ref runs now (§4.4). */
  readonly runTexts: RunTexts;
  /** Each ref's own run: its diagnostics. */
  readonly runs: readonly { readonly ref: QueryRef; readonly run: PanelRun }[];
  /** The field error under the panel's pointer at `suffix` (`/query/text`, `/queries/1/text`). */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  readonly onChange: (patch: PanelPatch) => void;
  readonly onRun: (texts: RunTexts) => void;
  readonly onDegraded: (degraded: boolean) => void;
}

const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);

/** `q` without the optional member `key`. */
function omit(q: RefQuery, key: 'rankBy' | 'dataInterval' | 'legendFormat'): RefQuery {
  return Object.fromEntries(Object.entries(q).filter(([k]) => k !== key)) as unknown as RefQuery;
}

/** `q` with `rankBy` (#543), or without the key for mean (undefined). */
function withRankBy(q: RefQuery, rankBy: RankBy | undefined): RefQuery {
  const rest = omit(q, 'rankBy');
  return rankBy === undefined ? rest : { ...rest, rankBy };
}

/** `q` with its data interval (ADR-0092), or without the key. */
function withInterval(q: RefQuery, dataInterval: string | undefined): RefQuery {
  const rest = omit(q, 'dataInterval');
  return dataInterval === undefined ? rest : { ...rest, dataInterval };
}

/** `texts` without `ref`. */
function withoutRef(texts: RunTexts, ref: QueryRef): RunTexts {
  return Object.fromEntries(Object.entries(texts).filter(([r]) => r !== ref));
}

export function PanelQueriesField(p: PanelQueriesFieldProps): JSX.Element {
  const { panel, runTexts, onChange, onRun, readOnly } = p;
  const list = panelQueries(panel);
  const multi = list.length > 1;
  const lang = list.find((q) => q.lang !== 'expression')?.lang ?? 'promql';
  const set = (next: readonly RefQuery[]): void => {
    onChange(withQueries(panel, next));
  };
  const at = (i: number, q: RefQuery): RefQuery[] => list.map((x, j) => (j === i ? q : x));
  const add = (kind: 'query' | 'expression'): void => {
    const ref = nextRef(list);
    if (ref === null) return;
    set([...list, { ref, lang: kind === 'query' ? lang : 'expression', text: '' }]);
    // The new ref runs nothing until its own Run.
    onRun({ ...runTexts, [ref]: '' });
  };
  const move = (i: number, by: -1 | 1): void => {
    const next = [...list];
    const a = next[i];
    const b = next[i + by];
    if (a === undefined || b === undefined) return;
    next[i] = b;
    next[i + by] = a;
    set(next);
  };
  const remove = (i: number): void => {
    const q = list[i];
    if (q === undefined) return;
    const next = list.filter((_, j) => j !== i);
    set(next);
    const only = next.length === 1 ? next[0] : undefined;
    // One data ref left is the one-query form, ref A: it keeps the text it last ran.
    onRun(
      only !== undefined && only.lang !== 'expression'
        ? { A: runTexts[only.ref] ?? only.text }
        : withoutRef(runTexts, q.ref),
    );
  };
  const full = nextRef(list) === null;
  // The list's own errors (2 to 4 refs, none on logs, one of query and queries, a data ref).
  const listError = p.errorAt('/queries');
  const dataRefs = list.filter((q) => q.lang !== 'expression').length;

  const field = (q: RefQuery, i: number): JSX.Element => {
    const pointer = multi ? `/queries/${String(i)}/text` : '/query/text';
    const label = multi ? t('editor.queryRef', { ref: q.ref }) : t('editor.query');
    const run = p.runs.find((r) => r.ref === q.ref)?.run;
    const common = {
      tenant: p.tenant,
      value: q.text,
      runText: runTexts[q.ref] ?? q.text,
      diagnostics: run?.diagnostics ?? NO_DIAGNOSTICS,
      error: p.errorAt(pointer),
      readOnly,
      label,
      onChange: (text: string) => {
        set(at(i, { ...q, text }));
      },
      onRun: (text: string) => {
        onRun({ ...runTexts, [q.ref]: text });
      },
    };
    if (q.lang === 'expression') {
      return (
        <ExpressionField
          label={t('editor.expressionRef', { ref: q.ref })}
          value={q.text}
          runText={common.runText}
          error={common.error}
          readOnly={readOnly}
          onChange={common.onChange}
          onRun={common.onRun}
        />
      );
    }
    const interval = (panel.vis.kind !== 'logs' || q.dataInterval !== undefined) && (
      <DataIntervalField
        queryRef={multi ? q.ref : null}
        value={q.dataInterval}
        error={p.errorAt(pointer.replace(/text$/, 'dataInterval'))}
        readOnly={readOnly}
        onChange={(next) => {
          set(at(i, withInterval(q, next)));
        }}
      />
    );
    return q.lang === 'promql' ? (
      <>
        <PanelQueryField {...common} onDegraded={p.onDegraded} />
        <RankByField
          kind={panel.vis.kind}
          text={q.text}
          value={q.rankBy}
          readOnly={readOnly}
          label={multi ? t('rank.labelRef', { ref: q.ref }) : t('rank.label')}
          onChange={(rankBy) => {
            set(at(i, withRankBy(q, rankBy)));
          }}
        />
        {interval}
      </>
    ) : (
      <>
        <PanelLogqlField {...common} />
        {interval}
      </>
    );
  };

  return (
    <div className={cx(styles['editorWide'], styles['queryRefs'])} data-query-refs="">
      {list.map((q, i) =>
        multi ? (
          <div key={q.ref} className={cx(styles['queryRef'])} data-query-ref={q.ref}>
            <div className={cx(styles['queryRefHeader'])}>
              <span className={cx(styles['queryRefLetter'])} aria-hidden="true">
                {q.ref}
              </span>
              <span className={cx(styles['querySpacer'])} />
              <IconButton
                icon="chevron-up"
                aria-label={t('editor.moveRefUp', { ref: q.ref })}
                isDisabled={readOnly || i === 0}
                onPress={() => {
                  move(i, -1);
                }}
              />
              <IconButton
                icon="chevron-down"
                aria-label={t('editor.moveRefDown', { ref: q.ref })}
                isDisabled={readOnly || i === list.length - 1}
                onPress={() => {
                  move(i, 1);
                }}
              />
              <IconButton
                icon="x"
                aria-label={t('editor.removeRef', { ref: q.ref })}
                // The last data ref stays: an expression needs one (board.queries.expression.only).
                isDisabled={readOnly || (q.lang !== 'expression' && dataRefs === 1)}
                onPress={() => {
                  remove(i);
                }}
              />
            </div>
            {field(q, i)}
            <RefLegendField
              q={q}
              error={p.errorAt(`/queries/${String(i)}/legendFormat`)}
              readOnly={readOnly}
              onChange={(next) => {
                set(at(i, next));
              }}
            />
          </div>
        ) : (
          <div key={q.ref} className={cx(styles['queryRefSingle'])}>
            {field(q, i)}
          </div>
        ),
      )}
      {listError !== null && (
        <p role="alert" className={cx(styles['queryStatus'])}>
          {listError}
        </p>
      )}
      <div className={cx(styles['queryRefActions'])}>
        <Button
          isDisabled={readOnly || full}
          onPress={() => {
            add('query');
          }}
        >
          {t('editor.addQuery')}
        </Button>
        <Button
          isDisabled={readOnly || full}
          onPress={() => {
            add('expression');
          }}
        >
          {t('editor.addExpression')}
        </Button>
      </div>
    </div>
  );
}

/** A ref's Legend name (`queries[i].legendFormat`): the key is removed when the field is cleared. */
function RefLegendField({
  q,
  error,
  readOnly,
  onChange,
}: {
  q: RefQuery;
  error: string | null;
  readOnly: boolean;
  onChange: (next: RefQuery) => void;
}): JSX.Element {
  const local = q.legendFormat !== undefined && !isLegendFormat(q.legendFormat);
  return (
    <TextField
      label={t('editor.legendFormatRef', { ref: q.ref })}
      value={q.legendFormat ?? ''}
      onChange={(next) => {
        const rest = omit(q, 'legendFormat');
        onChange(next === '' ? rest : { ...rest, legendFormat: next });
      }}
      error={error ?? (local ? t('field.board.legendFormat.invalid') : null)}
      placeholder={t('editor.legendFormat.hint')}
      isReadOnly={readOnly}
      autoComplete="off"
    />
  );
}

/**
 * An expression ref's text (T07 §4.14 v1): to the draft on every change; runs on Enter, or when
 * focus leaves it with a text that has not run.
 */
function ExpressionField(p: {
  label: string;
  value: string;
  runText: string;
  error: string | null;
  readOnly: boolean;
  onChange: (text: string) => void;
  onRun: (text: string) => void;
}): JSX.Element {
  const unrun = p.value !== p.runText;
  return (
    <div className={cx(styles['queryField'])}>
      <TextField
        label={p.label}
        mono
        value={p.value}
        onChange={p.onChange}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !p.readOnly) p.onRun(p.value);
        }}
        onBlur={(e) => {
          const text = e.target.value;
          if (!p.readOnly && text !== p.runText) p.onRun(text);
        }}
        error={p.error}
        placeholder={t('editor.expression.placeholder')}
        isReadOnly={p.readOnly}
        autoComplete="off"
      />
      <div className={cx(styles['queryStatus'])}>
        {unrun ? <p role="status">{t('panelEditor.unrun')}</p> : null}
      </div>
    </div>
  );
}
