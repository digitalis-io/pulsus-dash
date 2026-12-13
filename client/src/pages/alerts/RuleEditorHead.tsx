/**
 * The rule editor's header row (#528 §4, #627 §4.2): the link chip, the version, the Paused chip
 * of a paused rule (`StateEncoding.unknown`, as the Rules list shows it) and the ⋯ menu of a saved
 * rule with Pause rule or Resume rule and Delete rule….
 */
import type { JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { ta } from '../../alerts/t';
import type { AlertRule } from '../../api/types';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './Alerts.module.css';
import { LinkChip } from './RulesPage';

export function RuleEditorHead(p: {
  readonly head: AlertRule | null;
  readonly linkCount: number;
  /** Pause and Resume are off: managed, saving or locked. */
  readonly actionsOff: boolean;
  /** Delete is off: managed. */
  readonly deleteOff: boolean;
  readonly onPause: (paused: boolean) => void;
  readonly onDelete: () => void;
}): JSX.Element {
  const { head } = p;
  return (
    <div className={cx(styles['editorHead'])}>
      <LinkChip count={p.linkCount} />
      <span className={cx(styles['version'])}>
        {head === null
          ? ta('alerts.editor.unsaved')
          : ta('alerts.editor.version', { n: head.version, who: head.updatedBy.name })}
      </span>
      {head?.paused === true && (
        <span
          className={cx(styles['chip'], styles['chipState'], StateEncoding.unknown.className)}
          data-paused-chip=""
        >
          {ta('alerts.editor.pausedChip')}
        </span>
      )}
      <span className={cx(styles['spacer'])} />
      {head !== null && (
        <MenuTrigger>
          <IconButton icon="ellipsis" aria-label={ta('alerts.editor.menu')} />
          <Popover placement="bottom end">
            <Menu aria-label={ta('alerts.editor.menu')}>
              <MenuItem
                id={head.paused ? 'resume' : 'pause'}
                isDisabled={p.actionsOff}
                onAction={() => {
                  p.onPause(!head.paused);
                }}
              >
                {ta(head.paused ? 'alerts.editor.resume' : 'alerts.editor.pause')}
              </MenuItem>
              <MenuItem id="delete" isDisabled={p.deleteOff} onAction={p.onDelete}>
                {ta('alerts.editor.delete')}
              </MenuItem>
            </Menu>
          </Popover>
        </MenuTrigger>
      )}
    </div>
  );
}
