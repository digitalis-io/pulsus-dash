/**
 * The Queries card of the rule editor (#528 §4.1, §4.2; T09-004 editor reuse, T07 §4.14 v1): the
 * tenant the rule queries (absent = the organisation's default), the rule's one data language, and
 * refs A–D, each a PromQL or LogQL editor (Explore's, through the panel editor's fields) or an
 * expression of the data refs (`A / B`). A query runs on Run, Mod+Enter, Shift+Enter or blur
 * (`useQueryFieldRun`), an expression on Enter or blur; the preview reads the texts that ran. A data
 * interval (#888) comes from a panel: it is kept, and shown with Remove. So are the values of the board variables
 * that the queries name, in words.
 */
import { useId, type JSX } from 'react';
import type { DraftQuery, QueryRef, RuleDraft } from '../../alerts/draft';
import { lengthened, type ShortWindow } from '../../alerts/shortWindows';
import type { Diagnostic } from '../../editor/lang/types';
import { formatSpan } from '../../i18n/span';
import { t } from '../../i18n/t';
import { ta } from '../../alerts/t';
import { boundRows } from '../../alerts/typedText';
import { Button } from '../../kit/Button';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { PanelLogqlField } from '../board/PanelLogqlField';
import { PanelQueryField } from '../board/PanelQueryField';
import styles from './Alerts.module.css';
import { ShortWindowNote } from './ShortWindowNote';

const REFS: readonly QueryRef[] = ['A', 'B', 'C', 'D'];
const NO_DIAGNOSTICS: readonly Diagnostic[] = Object.freeze([]);

export interface RuleQueriesFieldProps {
  readonly draft: RuleDraft;
  /** The binding the editors complete against (the draft's tenant, else the default). */
  readonly binding: string;
  readonly tenants: readonly string[];
  readonly defaultTenant: string;
  /** What each ref last ran (the preview's texts). */
  readonly runTexts: Readonly<Record<string, string>>;
  readonly onRun: (ref: QueryRef, text: string) => void;
  readonly onChange: (patch: Partial<RuleDraft>) => void;
  /** The tenant chosen: the default one clears the draft's `tenant`. */
  readonly onTenant: (slug: string) => void;
  readonly errorOf: (key: string) => string | null;
  /** The windows that are too short for the data, by ref (`useShortWindows`). */
  readonly short: ReadonlyMap<QueryRef, readonly ShortWindow[]>;
}

/** The first free ref, or null with four. */
function nextRef(qs: readonly DraftQuery[]): QueryRef | null {
  return REFS.find((r) => !qs.some((q) => q.ref === r)) ?? null;
}

/** `q` without its data interval: rates span at least four of 15 s again. */
function withoutInterval(q: DraftQuery): DraftQuery {
  const rest: { -readonly [K in keyof DraftQuery]: DraftQuery[K] } = { ...q };
  delete rest.scrapeMs;
  return rest;
}

export function RuleQueriesField(p: RuleQueriesFieldProps): JSX.Element {
  const titleId = useId();
  const { draft, onChange } = p;
  const qs = draft.queries;
  const set = (queries: readonly DraftQuery[]): void => {
    onChange({ queries });
  };
  const at = (i: number, q: DraftQuery): DraftQuery[] => qs.map((x, j) => (j === i ? q : x));
  const dataRefs = qs.filter((q) => q.kind === 'query').length;
  const bound = boundRows(draft.keep);
  const full = nextRef(qs) === null;
  const add = (kind: 'query' | 'expression'): void => {
    const ref = nextRef(qs);
    if (ref === null) return;
    set([...qs, { ref, kind, text: '' }]);
  };
  const remove = (i: number): void => {
    set(qs.filter((_, j) => j !== i));
  };
  const tenant = draft.tenant ?? p.defaultTenant;

  const field = (q: DraftQuery, i: number): JSX.Element => {
    const runText = p.runTexts[q.ref] ?? '';
    const error = p.errorOf(`query:${String(i)}`);
    if (q.kind === 'expression') {
      const unrun = q.text !== runText;
      return (
        <div className={cx(styles['exprField'])}>
          <TextField
            label={ta('alerts.queries.expression', { ref: q.ref })}
            mono
            value={q.text}
            placeholder={ta('alerts.queries.expressionHint')}
            autoComplete="off"
            onChange={(text) => {
              set(at(i, { ...q, text }));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') p.onRun(q.ref, q.text);
            }}
            onBlur={(e) => {
              if (e.target.value !== runText) p.onRun(q.ref, e.target.value);
            }}
            error={error}
          />
          {unrun && q.text !== '' && (
            <p className={cx(styles['hint'])} role="status">
              {t('panelEditor.unrun')}
            </p>
          )}
        </div>
      );
    }
    const common = {
      tenant: p.binding,
      value: q.text,
      runText,
      diagnostics: NO_DIAGNOSTICS,
      error,
      readOnly: false,
      label: ta('alerts.queries.query', { ref: q.ref }),
      onChange: (text: string) => {
        set(at(i, { ...q, text }));
      },
      onRun: (text: string) => {
        p.onRun(q.ref, text);
      },
    };
    return draft.lang === 'promql' ? (
      <>
        <PanelQueryField {...common} />
        <Checkbox
          isSelected={q.rate === 'off'}
          onChange={(off) => {
            const rest: DraftQuery = {
              ref: q.ref,
              kind: q.kind,
              text: q.text,
              ...(q.planStepMs === undefined ? {} : { planStepMs: q.planStepMs }),
              ...(q.scrapeMs === undefined ? {} : { scrapeMs: q.scrapeMs }),
            };
            set(at(i, off ? { ...rest, rate: 'off' } : rest));
          }}
        >
          {ta('alerts.queries.rateOff')}
        </Checkbox>
      </>
    ) : (
      <PanelLogqlField {...common} />
    );
  };

  return (
    <section
      className={cx(styles['card'], styles['queriesCard'])}
      aria-labelledby={titleId}
      data-rule-card=""
      data-target="queries"
    >
      <div className={cx(styles['cardHeader'])}>
        <h2 id={titleId} className={cx(styles['cardTitle'])}>
          {ta('alerts.queries.title')}
        </h2>
        <div
          data-target="tenant"
          data-tenant-chip=""
          className={cx(styles['tenantChip'], styles['inline'])}
        >
          <Select
            label={ta('alerts.queries.tenant')}
            value={tenant}
            options={p.tenants.map((slug) => ({
              id: slug,
              label: slug === p.defaultTenant ? ta('alerts.queries.tenantDefault', { slug }) : slug,
            }))}
            onChange={p.onTenant}
            error={p.errorOf('tenant')}
          />
        </div>
        <span className={cx(styles['spacer'])} />
        <SegmentedControl
          label={ta('alerts.queries.language')}
          value={draft.lang}
          options={[
            { id: 'promql', label: ta('alerts.queries.promql') },
            { id: 'logql', label: ta('alerts.queries.logql') },
          ]}
          onChange={(lang) => {
            onChange({ lang });
          }}
        />
      </div>
      {bound.length > 0 && (
        <p className={cx(styles['hint'])} data-rule-bound="">
          {ta('alerts.queries.bound', { what: bound.map((b) => b.text).join('; ') })}
        </p>
      )}
      <div className={cx(styles['refs'])}>
        {qs.map((q, i) => (
          <div key={q.ref} className={cx(styles['ref'])} data-target={`query:${String(i)}`}>
            <span className={cx(styles['refLetter'])} aria-hidden="true">
              {q.ref}
            </span>
            <div className={cx(styles['refBody'])}>
              {field(q, i)}
              {q.text === p.runTexts[q.ref] && (
                <ShortWindowNote
                  short={p.short.get(q.ref) ?? []}
                  onUse={() => {
                    const text = lengthened(q, p.short.get(q.ref) ?? []);
                    if (text === null) return;
                    set(at(i, { ...q, text }));
                    p.onRun(q.ref, text);
                  }}
                />
              )}
              {q.scrapeMs !== undefined && (
                <div className={cx(styles['inline'])}>
                  <span className={cx(styles['hint'])}>
                    {ta('alerts.queries.interval', { interval: formatSpan(0, q.scrapeMs) })}
                  </span>
                  <Button
                    aria-label={ta('alerts.queries.intervalRemoveOf', { ref: q.ref })}
                    onPress={() => {
                      set(at(i, withoutInterval(q)));
                    }}
                  >
                    {ta('alerts.queries.intervalRemove')}
                  </Button>
                </div>
              )}
            </div>
            {qs.length > 1 && (
              <IconButton
                icon="x"
                aria-label={ta('alerts.queries.remove', { ref: q.ref })}
                isDisabled={q.kind === 'query' && dataRefs === 1}
                onPress={() => {
                  remove(i);
                }}
              />
            )}
          </div>
        ))}
      </div>
      {p.errorOf('queries') !== null && (
        <p role="alert" className={cx(styles['cardError'])}>
          {p.errorOf('queries')}
        </p>
      )}
      <div className={cx(styles['refActions'])}>
        <Button
          isDisabled={full}
          onPress={() => {
            add('query');
          }}
        >
          {ta('alerts.queries.add')}
        </Button>
        <Button
          isDisabled={full}
          onPress={() => {
            add('expression');
          }}
        >
          {ta('alerts.queries.addExpression')}
        </Button>
      </div>
    </section>
  );
}
