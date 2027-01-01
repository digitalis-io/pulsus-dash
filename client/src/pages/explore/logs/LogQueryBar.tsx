/**
 * The query of the log page: a row for each text in the lines, always with an empty one to type in; the search box with the
 * other parts of the query as chips; and always the LogQL text under them (SRF-081). What couldn't be done as asked is said below, with a way out where there is one.
 */
import { useId, type JSX, type ReactNode, type Ref, type RefObject } from 'react';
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
import { Icon } from '../../../kit/Icon';
import { IconButton } from '../../../kit/IconButton';
import browse from '../browse/browse.module.css';
import { QueryActions, type Act } from '../browse/QueryActions';
import { QueryFallback } from '../QueryFallback';
import { LineTexts } from './LineTexts';
import styles from './LogBox.module.css';
import { LogChips } from './LogChips';
import { LogSearchBox, type LogSearchBoxHandle, type LogSearchBoxProps } from './LogSearchBox';

export interface LogQueryBarProps {
  readonly box: Omit<LogSearchBoxProps, 'ref' | 'onBack'>;
  readonly boxRef: RefObject<LogSearchBoxHandle | null>;
  readonly draft: Draft;
  /** False when it couldn't be made. */
  readonly onEdit: (e: Edit) => boolean;
  readonly notices: readonly Notice[];
  /** Puts a name in place of the one that was typed. */
  readonly onNear: (n: Notice, name: string) => void;
  /** Over the box; null: nothing. */
  readonly over: ReactNode;
  /** Opens the fields where they have no column of their own. */
  readonly fields: ReactNode;
  readonly saved: ReactNode;
  readonly save: ReactNode;
  /** Little room: actions are icons. */
  readonly narrow: boolean;
  /** Null: nothing to undo. */
  readonly onUndo: Act;
  /** Null: there is nothing to clear. */
  readonly onClear: Act;
  /** Create alert (#528 §3.5): opens a new rule with this query; null hides it. */
  readonly onCreateAlert: (() => void) | null;
  readonly onCopyLink: () => void;
  /** What came of copying the link. */
  readonly copied: ReactNode;

  readonly modules: LogqlModules;
  readonly q: string;
  /** What the text field follows. */
  readonly value: string;
  /** As of `LineTexts`. */
  readonly place: string;
  readonly visit: () => string;
  /** Null until the editor chunk has loaded. */
  readonly source: LogSource | null;
  readonly diagnostics: readonly Diagnostic[];
  readonly onDraft: (text: string) => void;
  readonly onRun: () => void;
  readonly onEscape: () => void;
  readonly runReady: boolean;
  readonly status: ReactNode;
  readonly editorRef: Ref<QueryEditorHandle>;
  readonly runButtonRef: Ref<HTMLButtonElement>;
}

export function LogQueryBar({
  boxRef,
  editorRef,
  runButtonRef,
  ...p
}: LogQueryBarProps): JSX.Element {
  const titleId = useId();
  const statusId = useId();
  const Editor = p.modules.editor?.LogQLEditor ?? null;
  const field = {
    value: p.value,
    onChange: p.onDraft,
    onRun: p.onRun,
    label: t('explore.logs.label'),
  };
  return (
    <section
      className={cx(browse['tray'], styles['card'])}
      data-kind="function"
      aria-labelledby={titleId}
      data-log-query=""
    >
      <h2 id={titleId} className={cx(styles['srOnly'])}>
        {t('explore.query.title')}
      </h2>
      {p.over}
      <LineTexts
        draft={p.draft}
        onEdit={p.onEdit}
        diagnostics={p.diagnostics}
        place={p.place}
        visit={p.visit}
      />
      <div className={cx(styles['top'])}>
        <Icon name="compass" className={cx(styles['lead'])} />
        <div className={cx(styles['line'])}>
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
        </div>
        <div className={cx(styles['actions'])}>
          <QueryActions
            onUndo={p.onUndo}
            columns={p.fields}
            onClear={p.onClear}
            saved={p.saved}
            save={p.save}
          />
          {/* With little room it has no row of its own before there is a query. */}
          {p.onCreateAlert !== null && p.narrow && p.q.trim() !== '' && (
            <IconButton
              icon="bell"
              aria-label={t('explore.createAlert')}
              onPress={p.onCreateAlert}
            />
          )}
          {p.onCreateAlert !== null && !p.narrow && (
            <Button isDisabled={p.q.trim() === ''} onPress={p.onCreateAlert}>
              <Icon name="bell" />
              {t('explore.createAlert')}
            </Button>
          )}
        </div>
      </div>
      <div className={cx(styles['text'])}>
        <span className={cx(styles['lang'])}>{t('explore.logs.language')}</span>
        {Editor !== null && p.source !== null ? (
          <Editor
            {...field}
            ref={editorRef}
            className={cx(styles['editor'])}
            onEscape={p.onEscape}
            source={p.source}
            diagnostics={p.diagnostics}
            placeholder={p.narrow ? tl('text.placeholder.short') : t('explore.logs.placeholder')}
            enterRuns
            wrap
          />
        ) : p.modules.editorFailed ? (
          <div className={cx(styles['fallback'])}>
            <QueryFallback {...field} ref={editorRef} />
          </div>
        ) : (
          // The text itself, where the editor will have it: nothing jumps when that comes.
          <div className={cx(styles['editor'], styles['placeholder'])}>
            {p.value === '' ? t('explore.query.loading') : p.value}
          </div>
        )}
        <IconButton
          icon="link"
          aria-label={tl('text.copyLink')}
          isDisabled={p.q.trim() === ''}
          onPress={p.onCopyLink}
        />
        <Button
          variant="primary"
          ref={runButtonRef}
          isDisabled={!p.runReady}
          aria-describedby={statusId}
          onPress={p.onRun}
        >
          {t('explore.query.run')}
        </Button>
      </div>
      <div id={statusId} className={cx(styles['notices'])}>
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
        {p.copied}
      </div>
    </section>
  );
}
