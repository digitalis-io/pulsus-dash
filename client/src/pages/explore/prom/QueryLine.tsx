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
import type { Note } from '../../../explore/prom/notes';
import { Icon } from '../../../kit/Icon';
import type { PromQuery } from '../../../state/promParams';
import { SmallButton } from '../browse/TrayRow';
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
  readonly lines: Lines;
}

/** What can be done with the queries. `byKey`: the focus goes along. */
export interface Lines {
  readonly hand: number;
  /** One query without a letter. */
  readonly isAlone: boolean;
  readonly queries: readonly (Pick<PromQuery, 'letter' | 'text' | 'hidden'> & {
    /** What is wrong with it, or why it shows nothing; null: it shows. */
    readonly note: Note | null;
  })[];
  readonly onHand: (at: number, byKey: boolean) => void;
  readonly onOut: (at: number, byKey: boolean) => void;
  readonly onHide: (at: number) => void;
  /** Null: there are as many as can be. */
  readonly onAdd: ((byKey: boolean) => void) | null;
  readonly onCopy: ((at: number, byKey: boolean) => void) | null;
}

/** A key's click has no place. */
const isKey = (e: { readonly detail: number }): boolean => e.detail === 0;

/** Hides a query, makes it once more, takes it out. */
function LineTools({ l, at }: { readonly l: Lines; readonly at: number }): JSX.Element | null {
  const q = l.queries[at];
  if (q === undefined) return null;
  const { letter } = q;
  const { onCopy, onAdd } = l;
  const eye = tq(q.hidden ? 'query.show' : 'query.hide', { letter });
  return (
    <span className={cx(styles['lineTools'])}>
      {!l.isAlone && (q.hidden || q.text.trim() !== '') && (
        <SmallButton
          icon="eye"
          aria-label={eye}
          data-hidden-query={q.hidden ? '' : undefined}
          onClick={() => {
            l.onHide(at);
          }}
        />
      )}
      {q.text.trim() !== '' && (
        <SmallButton
          icon="copy"
          aria-label={tq('query.copy', { letter })}
          aria-disabled={onCopy === null ? true : undefined}
          data-tip={onCopy === null ? tq('query.most') : tq('query.copy.tip')}
          onClick={(e) => {
            onCopy?.(at, isKey(e));
          }}
        />
      )}
      {l.isAlone && q.text.trim() !== '' && (
        <SmallButton
          icon="plus"
          aria-label={tq('query.new')}
          data-tip={tq('query.new.tip')}
          onClick={(e) => {
            onAdd?.(isKey(e));
          }}
        />
      )}
      {!l.isAlone && (
        <SmallButton
          icon="x"
          aria-label={tq('query.remove', { letter })}
          onClick={(e) => {
            l.onOut(at, isKey(e));
          }}
        />
      )}
    </span>
  );
}

/** A query that isn't in hand: a press takes it. */
function OtherQuery({ l, at }: { readonly l: Lines; readonly at: number }): JSX.Element | null {
  const noteId = useId();
  const q = l.queries[at];
  if (q === undefined) return null;
  const { letter, note } = q;
  const isBlank = q.text.trim() === '';
  const text = isBlank ? tq('query.blank') : q.text;
  return (
    <div
      className={cx(styles['other'])}
      data-query={letter}
      data-off={q.hidden || isBlank ? '' : undefined}
    >
      <button
        type="button"
        className={cx(styles['otherMain'])}
        aria-label={
          tq('query.other', { letter, text }) + (q.hidden ? `, ${tq('query.hidden')}` : '')
        }
        aria-describedby={note === null ? undefined : noteId}
        data-tip={tq('query.switch', { letter })}
        onClick={(e) => {
          l.onHand(at, isKey(e));
        }}
      >
        <span className={cx(styles['letter'])}>{letter}</span>
        {isBlank ? <span>{text}</span> : <code>{text}</code>}
      </button>
      {note !== null && (
        <p id={noteId} role={note.isWrong ? 'alert' : 'status'} className={cx(styles['otherNote'])}>
          {note.text}
        </p>
      )}
      <LineTools l={l} at={at} />
    </div>
  );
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
  const { lines: l } = p;
  const mine = l.queries[l.hand];
  const letter = mine?.letter ?? '';
  const others = (from: number, to: number) =>
    l.queries.map((q, i) =>
      i < from || i >= to ? null : <OtherQuery key={q.letter} l={l} at={i} />,
    );
  return (
    <section
      className={cx(styles['query'])}
      data-several={l.isAlone ? undefined : ''}
      aria-labelledby={titleId}
      data-prom-query=""
      data-run-ready={p.runReady ? '' : undefined}
    >
      <h2 id={titleId} className={cx(styles['srOnly'])}>
        {t('explore.query.title')}
        {!l.isAlone && ` ${letter}`}
      </h2>
      {others(0, l.hand)}
      <div
        className={cx(styles['line'])}
        key="hand"
        data-hand-query={l.isAlone ? undefined : letter}
        data-off={mine?.hidden === true ? '' : undefined}
      >
        {!l.isAlone && (
          <span
            className={cx(styles['letter'])}
            data-in-hand=""
            data-tip={tq('query.hand', { letter })}
          >
            {letter}
          </span>
        )}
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
        <LineTools l={l} at={l.hand} />
      </div>
      <div id={statusId} className={cx(styles['status'])}>
        {p.modules.failed ? <p role="alert">{t('explore.query.loadFailed')}</p> : null}
        {p.status}
      </div>
      {others(l.hand + 1, l.queries.length)}
      {!l.isAlone && l.onAdd !== null && (
        <button
          type="button"
          className={cx(styles['addQuery'])}
          data-tip={tq('query.new.tip')}
          onClick={(e) => {
            l.onAdd?.(isKey(e));
          }}
        >
          <Icon name="plus" />
          {tq('query.new')}
        </button>
      )}
    </section>
  );
}
