/**
 * The query of the log page: a row for each text in the lines, always with an empty one to type in; the search box with the
 * other parts of the query as chips; and always the LogQL text under them (SRF-081). What couldn't be done as asked is said below, with a way out where there is one.
 */
import type { JSX, ReactNode, Ref, RefObject } from 'react';
import type { Diagnostic, LogSource } from '../../../editor/lang/types';
import type { Edit } from '../../../editor/lang/logql/edit';
import type { QueryEditorHandle } from '../../../editor/QueryEditorHost';
import type { Draft } from '../../../explore/query/draft';
import type { Notice } from '../../../explore/logs/planBox';
import type { LogqlModules } from '../../../explore/useLogqlModules';
import { tl } from '../../../i18n/messages.logPage';
import { t } from '../../../i18n/t';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { ChipRow } from '../../../kit/Bar';
import { queryEditor, QueryField } from '../../../kit/QueryField';
import { QueryFallback } from '../QueryFallback';
import { LineTexts } from './LineTexts';
import styles from './LogBox.module.css';
import { LogChips } from './LogChips';
import { LogSearchBox, type LogSearchBoxHandle, type LogSearchBoxProps } from './LogSearchBox';

export interface LogAskedProps {
  readonly box: Omit<LogSearchBoxProps, 'ref' | 'onBack'>;
  readonly boxRef: RefObject<LogSearchBoxHandle | null>;
  readonly draft: Draft;
  /** False when it couldn't be made. */
  readonly onEdit: (e: Edit) => boolean;
  readonly diagnostics: readonly Diagnostic[];
  /** As of `LineTexts`. */
  readonly place: string;
  readonly visit: () => string;
}

/** What is asked, in controls. */
export function LogAsked({ boxRef, ...p }: LogAskedProps): JSX.Element {
  return (
    <>
      <LineTexts
        draft={p.draft}
        onEdit={p.onEdit}
        diagnostics={p.diagnostics}
        place={p.place}
        visit={p.visit}
      />
      <ChipRow>
        <LogChips
          draft={p.draft}
          level={p.box.answer?.level?.field ?? null}
          onEdit={p.onEdit}
          onLeave={() => {
            boxRef.current?.focus();
          }}
        />
        <LogSearchBox
          {...p.box}
          ref={boxRef}
          onBack={() => {
            const chips = document.querySelectorAll<HTMLButtonElement>('[data-log-chips] button');
            chips[chips.length - 1]?.focus();
          }}
        />
      </ChipRow>
    </>
  );
}

export interface LogTextProps {
  readonly id: string;
  readonly notices: readonly Notice[];
  /** Puts a name in place of the one that was typed. */
  readonly onNear: (n: Notice, name: string) => void;
  /** Little room. */
  readonly narrow: boolean;
  readonly modules: LogqlModules;
  /** What the text field follows. */
  readonly value: string;
  /** Null until the editor chunk has loaded. */
  readonly source: LogSource | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly onDraft: (text: string) => void;
  readonly onRun: () => void;
  readonly onEscape: () => void;
  readonly status: ReactNode;
  readonly editorRef: Ref<QueryEditorHandle>;
}

/** The same as its text, and what is said of it. */
export function LogText({ editorRef, ...p }: LogTextProps): JSX.Element {
  const Editor = p.modules.editor?.LogQLEditor ?? null;
  const field = {
    value: p.value,
    onChange: p.onDraft,
    onRun: p.onRun,
    label: t('explore.logs.label'),
  };
  return (
    <QueryField
      id={p.id}
      text={p.value}
      hint={t('explore.query.loading')}
      editor={
        Editor !== null && p.source !== null ? (
          <Editor
            {...field}
            ref={editorRef}
            className={queryEditor}
            onEscape={p.onEscape}
            source={p.source}
            diagnostics={p.diagnostics}
            placeholder={p.narrow ? tl('text.placeholder.short') : t('explore.logs.placeholder')}
            enterRuns
            wrap
          />
        ) : p.modules.editorFailed ? (
          <QueryFallback {...field} ref={editorRef} />
        ) : null
      }
    >
      {p.modules.failed ? <p role="alert">{t('explore.query.loadFailed')}</p> : null}
      {p.status}
      {p.notices.map((n) => (
        <p key={n.text} role="status" className={cx(styles['notice'])} data-log-notice="">
          <span>{n.text}</span>
          {n.name !== null &&
            n.near.map((name) => (
              <Button
                key={name}
                onPress={() => {
                  p.onNear(n, name);
                }}
              >
                {tl('box.didYouMean', { name })}
              </Button>
            ))}
        </p>
      ))}
    </QueryField>
  );
}
