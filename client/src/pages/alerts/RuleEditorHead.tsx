/**
 * The rule editor's header row and footer (#528 §4, #627 §4.2). The header: the link chip, the
 * version, the Paused chip of a paused rule (`StateEncoding.unknown`, as the Rules list shows it)
 * and the ⋯ menu of a saved rule with Pause rule or Resume rule and Delete rule…. The sticky
 * footer: the draft's status, Cancel, Save paused (a new rule) and Save rule (Mod+S).
 */
import { useQuery } from '@tanstack/react-query';
import type { JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { To } from 'react-router';
import { outsideText, stoppedText } from '../../alerts/dataStopped';
import { ta } from '../../alerts/t';
import type { AlertRule } from '../../api/types';
import { useApi } from '../../app/providers';
import { formatDate, formatTime } from '../../i18n/format';
import { t } from '../../i18n/t';
import { Bar, ChipRow } from '../../kit/Bar';
import { Button } from '../../kit/Button';
import { ButtonLink } from '../../kit/ButtonLink';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { useTimeContext } from '../../state/useTimeContext';
import { isApplePlatform } from '../../theme/platform';
import { StateEncoding } from '../../theme/stateEncoding';
import { useToAudit } from '../shared/useToAudit';
import styles from './Alerts.module.css';
import { LinkChip } from './RulesPage';
import { relativeTime } from './shared/relativeTime';
import { SilenceButton } from './silences/SilenceButton';

/** How often the rule page asks what the last evaluation found. */
const SEEN_EVERY_MS = 30_000;

/** The rule as the last evaluation left it. */
function useSeen(head: AlertRule) {
  const api = useApi();
  return useQuery({
    queryKey: ['alertRuleSeen', head.uid],
    queryFn: ({ signal }) => api.getAlertRule(head.uid, signal),
    initialData: head,
    staleTime: SEEN_EVERY_MS,
    refetchInterval: SEEN_EVERY_MS,
    retry: false,
  });
}

/** Says what alerts whose data stopped have open outside, though they are over here (T16-003); also while the rule is paused. */
export function OpenOutsideNote({ head }: { readonly head: AlertRule }): JSX.Element | null {
  const { timeZone } = useTimeContext();
  const { data: seen, dataUpdatedAt: readAt } = useSeen(head);
  if (seen.openOutside === undefined) return null;
  return (
    <p className={cx(styles['outside'], StateEncoding.unknown.className)} data-open-outside="">
      {outsideText(seen.openOutside, readAt, timeZone)}
    </p>
  );
}

/**
 * Says that the rule has no data at present, or that the data of alerts stopped which still fire; nothing of a rule that looks
 * for missing data.
 */
function NoDataChip({ head }: { readonly head: AlertRule }): JSX.Element | null {
  const { timeZone } = useTimeContext();
  const { data: seen, dataUpdatedAt: readAt } = useSeen(head);
  if (seen.paused) return null;
  const stopped = seen.dataStopped;
  if (stopped !== undefined) {
    return (
      <span
        className={cx(styles['chip'], styles['chipState'], StateEncoding.unknown.className)}
        data-data-stopped=""
      >
        {ta('alerts.editor.stoppedChip', {
          stopped: stoppedText(stopped, stopped.count, readAt, timeZone),
        })}
      </span>
    );
  }
  const none = seen.lastEvalStatus === 'noLines' ? 'noLines' : 'noData';
  if (seen.lastEvalStatus !== none || seen.kind === 'absence') return null;
  const at = seen.lastEvalAt;
  return (
    <span
      className={cx(styles['chip'], styles['chipState'], StateEncoding.unknown.className)}
      data-no-data-chip=""
      title={
        at === undefined ? undefined : `${formatDate(at, timeZone)}, ${formatTime(at, timeZone)}`
      }
    >
      {ta(`alerts.editor.${none}Chip`)}
    </span>
  );
}

/** When the rule was changed and last evaluated: the list has no column for them in a narrow window. */
function Times({ head }: { readonly head: AlertRule }): JSX.Element {
  const { timeZone } = useTimeContext();
  const { data: seen, dataUpdatedAt: readAt } = useSeen(head);
  const updated = Date.parse(head.updatedAt);
  const evaluated = seen.lastEvalAt;
  const exact = (ms: number): string => `${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)}`;
  return (
    <span className={cx(styles['version'], styles['times'])} data-rule-times="">
      <span data-relative-time="" title={exact(updated)}>
        {ta('alerts.editor.updated', { time: relativeTime(updated, readAt, timeZone) })}
      </span>
      {evaluated === undefined ? (
        <span>{ta('alerts.editor.neverEvaluated')}</span>
      ) : (
        <span data-relative-time="" title={exact(evaluated)}>
          {ta('alerts.editor.evaluated', { time: relativeTime(evaluated, readAt, timeZone) })}
        </span>
      )}
    </span>
  );
}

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
  const audit = useToAudit();
  return (
    <Bar
      label={ta('alerts.editor.bar')}
      chosen={
        <ChipRow>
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
            {head !== null && <NoDataChip head={head} />}
            {head !== null && <Times head={head} />}
          </div>
        </ChipRow>
      }
      actions={
        <>
          {head !== null && (
            <SilenceButton
              as="bar"
              target={{ rule: { uid: head.uid, title: head.spec.title }, labels: {} }}
            />
          )}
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
                  {audit !== null && (
                    <MenuItem
                      id="audit"
                      onAction={() => {
                        audit.go({ resource: `alert_rule:${head.uid}` });
                      }}
                    >
                      {t('admin.audit.show')}
                    </MenuItem>
                  )}
                  <MenuItem id="delete" isDisabled={p.deleteOff} onAction={p.onDelete}>
                    {ta('alerts.editor.delete')}
                  </MenuItem>
                </Menu>
              </Popover>
            </MenuTrigger>
          )}
        </>
      }
    />
  );
}

export function RuleEditorFooter(p: {
  /** What the footer says of the draft. */
  readonly status: string;
  readonly rulesPath: To;
  /** A new rule: Save paused shows. */
  readonly isNew: boolean;
  readonly saveOff: boolean;
  readonly onSave: () => void;
  readonly onSavePaused: () => void;
}): JSX.Element {
  const apple = isApplePlatform(navigator);
  return (
    <footer className={cx(styles['footer'])} data-rule-footer="">
      <p className={cx(styles['footerMessage'])} role="status">
        {p.status}
      </p>
      <ButtonLink variant="ghost" to={p.rulesPath}>
        {ta('alerts.editor.cancel')}
      </ButtonLink>
      {p.isNew && (
        <Button isDisabled={p.saveOff} onPress={p.onSavePaused}>
          {ta('alerts.editor.savePaused')}
        </Button>
      )}
      <Button
        variant="primary"
        isDisabled={p.saveOff}
        onPress={p.onSave}
        aria-keyshortcuts={apple ? 'Meta+S' : 'Control+S'}
      >
        {ta('alerts.editor.save')}
        <kbd className={cx(styles['kbd'])} aria-hidden="true">
          {ta('alerts.editor.saveHint', { mod: apple ? '⌘' : 'Ctrl' })}
        </kbd>
      </Button>
    </footer>
  );
}
