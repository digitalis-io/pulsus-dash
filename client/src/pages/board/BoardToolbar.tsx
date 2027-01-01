/**
 * The board toolbar (plan #61 Part B §4.4), under the page header and right-aligned. View: the
 * time since the last refresh, Share and Edit board. Edit: Add panel, Add widget (plan #198 Part 3a
 * §4.4), Add section (Part C), Tags (plan #216 Part 2b §4.2), Variables (#300), Save current time range, Discard, Save
 * and Done. In Edit mode the toolbar is a tray (`data-mode`, #282 Part 2a §4.3).
 */
import { useEffect, useState } from 'react';
import { Input } from 'react-aria-components';
import { preloadRoute } from '../../app/routeModules';
import { formatHourMinute } from '../../i18n/format';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { Tooltip } from '../../kit/Tooltip';
import { ShareView } from '../../shell/ShareView';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import type { WidgetDef } from '../../widgets/registry';
import { AddWidgetMenu } from './AddWidgetMenu';
import styles from './Board.module.css';
import { BoardTagsButton } from './BoardTagsButton';
import { BoardVariablesButton, type BoardVariablesButtonProps } from './BoardVariablesButton';

/** The server's limit of a note. */
const NOTE_MAX = 500;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** `Updated 5 s ago`, `Updated 3 min ago`, else `Updated at 14:05` in the zone. */
export function updatedText(nowMs: number, anchorMs: number, timeZone: string): string {
  const ago = Math.max(0, nowMs - anchorMs);
  if (ago < MINUTE) return t('board.updatedSeconds', { n: Math.floor(ago / SECOND) });
  if (ago < HOUR) return t('board.updatedMinutes', { n: Math.floor(ago / MINUTE) });
  return t('board.updatedAt', { time: formatHourMinute(anchorMs, timeZone) });
}

/** The time since the Context's anchor, re-rendered every second. */
function Updated() {
  const clock = useClock();
  const { anchorMs, timeZone } = useTimeContext();
  const [now, setNow] = useState(() => clock.now());
  useEffect(() => {
    const id = setInterval(() => {
      setNow(clock.now());
    }, SECOND);
    return () => {
      clearInterval(id);
    };
  }, [clock]);
  return (
    <span className={cx(styles['updated'])}>
      {updatedText(Math.max(now, anchorMs), anchorMs, timeZone)}
    </span>
  );
}

export type BoardToolbarProps =
  /** Null: the user's role can't edit boards. */
  | { mode: 'view'; onEdit: (() => void) | null; onHistory: () => void }
  | {
      mode: 'edit';
      /** A save or Discard's reload is in flight: every edit control is disabled. */
      busy: boolean;
      dirty: boolean;
      savesTime: boolean;
      /** The draft saves a refresh or a zone (board spec v13, #294). */
      savesRefreshZone: boolean;
      onAdd: () => void;
      /** A widget kind from Add widget. */
      onAddWidget: (def: WidgetDef) => void;
      onAddSection: () => void;
      /** The draft's tags. */
      tags: readonly string[];
      /** A save's error at `/tags` (its text), else null. */
      tagsError: string | null;
      onTags: (tags: readonly string[]) => void;
      /** The draft's variables and what their editor's preview reads (#300). */
      variables: Omit<BoardVariablesButtonProps, 'busy'>;
      onSaveTime: (on: boolean) => void;
      onSaveRefreshZone: (on: boolean) => void;
      /** The note that goes with the next save, in the board's history. */
      note: string;
      onNote: (note: string) => void;
      onDiscard: () => void;
      onSave: () => void;
      onDone: () => void;
    };

export function BoardToolbar(props: BoardToolbarProps) {
  if (props.mode === 'view') {
    return (
      <div
        role="group"
        aria-label={t('board.actions')}
        className={cx(styles['toolbar'])}
        data-mode="view"
      >
        <Updated />
        <Tooltip label={t('board.historyHint')} placement="bottom end">
          <Button
            variant="ghost"
            onHoverStart={() => {
              preloadRoute('boardHistory');
            }}
            onPress={props.onHistory}
          >
            <Icon name="history" />
            <span className={cx(styles['historyName'])}>{t('board.history')}</span>
          </Button>
        </Tooltip>
        <ShareView />
        {props.onEdit !== null && (
          <Button variant="primary" onPress={props.onEdit}>
            {t('board.edit')}
          </Button>
        )}
      </div>
    );
  }
  const { busy, dirty } = props;
  return (
    <div
      role="group"
      aria-label={t('board.actions')}
      className={cx(styles['toolbar'])}
      data-mode="edit"
    >
      <Button onPress={props.onAdd} isDisabled={busy} data-board-add="">
        <Icon name="plus" />
        {t('board.addPanel')}
      </Button>
      <AddWidgetMenu label={t('board.addWidget')} busy={busy} onAdd={props.onAddWidget} />
      <Button onPress={props.onAddSection} isDisabled={busy}>
        <Icon name="plus" />
        {t('board.addSection')}
      </Button>
      <BoardTagsButton
        tags={props.tags}
        error={props.tagsError}
        busy={busy}
        onChange={props.onTags}
      />
      <BoardVariablesButton {...props.variables} busy={busy} />
      <Checkbox isSelected={props.savesTime} onChange={props.onSaveTime} isDisabled={busy}>
        {t('board.saveTime')}
      </Checkbox>
      <Checkbox
        isSelected={props.savesRefreshZone}
        onChange={props.onSaveRefreshZone}
        isDisabled={busy}
      >
        {t('board.saveRefreshZone')}
      </Checkbox>
      <div className={cx(styles['saving'])}>
        {/* Its room is kept, so that the first change moves nothing. */}
        <Input
          aria-label={t('board.note')}
          placeholder={t('board.note')}
          className={cx(styles['saveNote'])}
          data-off={dirty ? undefined : ''}
          maxLength={NOTE_MAX}
          value={props.note}
          readOnly={busy}
          onChange={(e) => {
            props.onNote(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && dirty) props.onSave();
          }}
        />
        <Button onPress={props.onDiscard} isDisabled={busy || !dirty}>
          {t('board.discard')}
        </Button>
        <Button variant="primary" onPress={props.onSave} isDisabled={busy || !dirty}>
          {t('board.save')}
        </Button>
        <Button onPress={props.onDone} isDisabled={busy}>
          {t('board.done')}
        </Button>
      </div>
    </div>
  );
}
