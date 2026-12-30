/**
 * The Variables dialog's value preview (#300; SRF-017): the list the selected variable would
 * offer, resolved as the board resolves it (`useVariableLists`) over the dialog's variables up to
 * the selected one, so a query variable's list comes from `POST /variables/values` with the board's
 * window and the earlier variables' values. The variables are read 300 ms after the last edit, so
 * typing makes one request, not one per key. A refusal shows the server's message in place; a
 * query the client mirror already refuses shows "Fix the query" and sends nothing.
 */
import { useEffect, useId, useMemo, useState, type ReactElement } from 'react';
import { ApiError, type BoardVariable } from '../../api/types';
import { useVariableLists } from '../../boards/useVariableLists';
import { tp } from '../../boards/t';
import { decodeDefault, variableProblems } from '../../boards/variableEditor';
import { referencedVariables } from '../../boards/variableRefs';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import styles from './BoardVariables.module.css';

/** The settle time of an edit before the preview reads it. */
export const PREVIEW_SETTLE_MS = 300;
/** At most this many values are listed; the count above gives the rest. */
const SHOWN = 50;

export interface VariablePreviewProps {
  readonly tenant: string;
  readonly uid: string;
  /** The dialog's variables up to and including the selected one (last). */
  readonly defs: readonly BoardVariable[];
  readonly address: ReadonlyMap<string, readonly string[]>;
  readonly timeReady: boolean;
}

function errorText(e: unknown): string {
  return e instanceof ApiError && e.message !== '' ? e.message : t('variables.unavailable');
}

export function VariablePreview(p: VariablePreviewProps): ReactElement {
  const headingId = useId();
  const [settled, setSettled] = useState(p.defs);
  useEffect(() => {
    const id = setTimeout(() => {
      setSettled(p.defs);
    }, PREVIEW_SETTLE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [p.defs]);
  const stale = settled !== p.defs;
  // The selected variable's list is asked for only when its name and query have no problem; a
  // query the client refuses is not sent (the earlier variables still resolve).
  const ready = useMemo(() => {
    const here = variableProblems(settled).fields.at(-1);
    return here !== undefined && !here.has('name') && !here.has('query');
  }, [settled]);
  const defs = useMemo(() => (ready ? settled : settled.slice(0, -1)), [ready, settled]);
  const legacy = useMemo(() => {
    const defined = new Set(defs.map((d) => d.name));
    const refs = defs.flatMap((d) =>
      d.query === undefined ? [] : referencedVariables(d.query.text),
    );
    return [...new Set(refs)].filter((n) => !defined.has(n));
  }, [defs]);
  const { states, lists } = useVariableLists({
    tenant: p.tenant,
    uid: p.uid,
    defs,
    address: p.address,
    legacy,
    timeReady: p.timeReady,
  });
  const target = p.defs.at(-1);
  const labelOf = (name: string): string => {
    const d = p.defs.find((x) => x.name === name);
    return d === undefined || d.label === '' ? name : d.label;
  };

  let body: ReactElement;
  if (target === undefined) body = <p />;
  else if (target.kind === 'constant') {
    body = <p className={cx(styles['previewNote'])}>{target.values?.[0] ?? ''}</p>;
  } else if (target.kind === 'text') {
    const text = decodeDefault(target).values[0] ?? '';
    body = (
      <p className={cx(styles['previewNote'])}>{text === '' ? tp('variables.emptyText') : text}</p>
    );
  } else if (stale) {
    body = <p className={cx(styles['previewNote'])}>{t('variables.loading')}</p>;
  } else if (!ready) {
    body = <p className={cx(styles['previewNote'])}>{t('varEditor.previewFix')}</p>;
  } else {
    const state = states.get(target.name);
    const list = lists.get(target.name);
    if (state?.kind === 'waiting') {
      body = (
        <p className={cx(styles['previewNote'])}>
          {t('variables.waiting', { label: labelOf(state.on) })}
        </p>
      );
    } else if (list?.status === 'failed') {
      body = (
        <p className={cx(styles['previewError'])} data-variable-preview-error="">
          {errorText(list.error)}
        </p>
      );
    } else if (list?.status !== 'ready') {
      body = <p className={cx(styles['previewNote'])}>{t('variables.loading')}</p>;
    } else if (list.values.length === 0) {
      body = <p className={cx(styles['previewNote'])}>{t('variables.none')}</p>;
    } else {
      const n = list.values.length;
      body = (
        <>
          <p className={cx(styles['previewNote'])}>
            {list.truncated
              ? t('varEditor.previewTruncated', { n })
              : t('varEditor.previewCount', { n })}
          </p>
          <ul className={cx(styles['previewList'])}>
            {list.values.slice(0, SHOWN).map((v) => (
              <li key={v}>{v}</li>
            ))}
          </ul>
        </>
      );
    }
  }
  return (
    <section aria-labelledby={headingId} className={cx(styles['preview'])}>
      <h3 id={headingId} className={cx(styles['previewTitle'])}>
        {t('varEditor.preview')}
      </h3>
      {body}
    </section>
  );
}
