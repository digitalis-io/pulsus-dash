/**
 * The query as its text, coloured by the kinds of things in it (VL-030), under the lists that write it. It runs by itself
 * after a press; typed text runs with Enter or Run, which shows while it differs. What came of the last press or run is
 * said below.
 */
import { useId, type JSX, type ReactNode, type Ref } from 'react';
import type { PromQLEditorHandle } from '../../../editor/PromQLEditor';
import type { Diagnostic, PromSource } from '../../../editor/lang/types';
import type { EditorModules } from '../../../explore/useEditorModules';
import { usePhone } from '../../../explore/query/useNarrow';
import { tq } from '../../../i18n/messages.promPage';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { QueryFallback } from '../QueryFallback';
import styles from './PromPage.module.css';

export interface QueryLineProps {
  readonly modules: EditorModules;
  /** The query of the address: the editor follows it. */
  readonly q: string;
  /** Null until the editor chunk has loaded. */
  readonly source: PromSource | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly onDraft: (text: string) => void;
  readonly onRun: () => void;
  readonly onEscape: () => void;
  /** Run is offered: the text differs from what ran, or it has no metric and must be asked for. */
  readonly run: { readonly label: string; readonly note: string | null } | null;
  readonly runReady: boolean;
  /** What is said under the text; null: nothing. */
  readonly status: ReactNode;
  readonly editorRef: Ref<PromQLEditorHandle>;
  readonly runButtonRef: Ref<HTMLButtonElement>;
}

export function QueryLine({ editorRef, runButtonRef, ...p }: QueryLineProps): JSX.Element {
  const titleId = useId();
  const statusId = useId();
  const phone = usePhone();
  const Editor = p.modules.editor?.PromQLEditor ?? null;
  const field = {
    value: p.q,
    onChange: p.onDraft,
    onRun: p.onRun,
    label: t('explore.query.label'),
  };
  return (
    <section
      className={cx(styles['query'])}
      aria-labelledby={titleId}
      data-prom-query=""
      data-run-ready={p.runReady ? '' : undefined}
    >
      <h2 id={titleId} className={cx(styles['srOnly'])}>
        {t('explore.query.title')}
      </h2>
      <div className={cx(styles['line'])}>
        {Editor !== null && p.source !== null ? (
          <Editor
            {...field}
            ref={editorRef}
            className={cx(styles['editor'])}
            onEscape={p.onEscape}
            source={p.source}
            diagnostics={p.diagnostics}
            placeholder={tq(phone ? 'placeholder.short' : 'placeholder')}
            blanks
            enterRuns
            wrap
          />
        ) : p.modules.editorFailed ? (
          <div className={cx(styles['fallback'])}>
            <QueryFallback {...field} ref={editorRef} />
          </div>
        ) : (
          // The text itself, where the editor will have it: nothing jumps when that comes.
          <div
            className={cx(styles['editor'], styles['waiting'])}
            data-empty={p.q === '' || undefined}
          >
            {p.q === '' ? tq(phone ? 'placeholder.short' : 'placeholder') : p.q}
          </div>
        )}
        {p.run !== null && (
          <div className={cx(styles['run'])}>
            {p.run.note !== null && <span>{p.run.note}</span>}
            <Button
              variant="primary"
              ref={runButtonRef}
              isDisabled={!p.runReady}
              aria-describedby={statusId}
              onPress={p.onRun}
            >
              {p.run.label}
            </Button>
          </div>
        )}
      </div>
      <div id={statusId} className={cx(styles['status'])}>
        {p.modules.failed ? <p role="alert">{t('explore.query.loadFailed')}</p> : null}
        {p.status}
      </div>
    </section>
  );
}
