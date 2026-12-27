/**
 * Pin to a board (#528 §3.4, §4.1, #627 §4.3; ALR-101): choose a board, then a new chart on it or
 * one of its charts. New chart on this board comes first: a line chart of the rule's queries the
 * server adds to the board's first section (disabled when the condition is one query of a ref other
 * than A, `newPanelRefusal`). Each existing chart says whether it shows the same query as the
 * rule's condition (= Same query), a different one, or cannot carry the link (another language, a
 * missing ref, pinned already: shown, disabled). Pin hands the page the target (`PinTarget`); the
 * page pins through the route. A rule managed from its source shows its badge and Pin is disabled
 * (#672, T11-019).
 */
import { useQuery } from '@tanstack/react-query';
import { useState, type JSX } from 'react';
import { Label, RadioButton, RadioField, RadioGroup, Text } from 'react-aria-components';
import {
  newPanelRefusal,
  pinCandidate,
  type PinCandidate,
  type PinTarget,
} from '../../alerts/links/pin';
import type { AlertRuleSpec } from '../../alerts/spec';
import { useApi } from '../../app/providers';
import { allPanels } from '../../boards/editorState';
import { managedLabel } from '../../alerts/managed';
import { ta } from '../../alerts/t';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { useBoards } from '../../shell/SidebarBoards';
import { isDataPanel } from '../../widgets/spec';
import styles from './Alerts.module.css';
import { ManagedBadge } from './ManagedBadge';

export interface PinDialogProps {
  readonly tenant: string;
  /** The saved rule's spec. */
  readonly spec: AlertRuleSpec;
  /** The rule's managing source (#672): when managed, the badge and Pin disabled. */
  readonly managedBy?: string;
  readonly onCancel: () => void;
  readonly onPin: (target: PinTarget, boardTitle: string) => void;
}

/** The new chart's radio value (no panel id: they match `[a-z0-9-]{1,40}`). */
const NEW_CHART = ':new';

function note(c: PinCandidate, ref: string): string {
  if (c.ok) return c.same ? ta('alerts.pin.same') : ta('alerts.pin.different');
  switch (c.reason) {
    case 'otherLanguage':
      return ta('alerts.pin.otherLanguage');
    case 'missingRef':
      return ta('alerts.pin.missingRef', { ref });
    case 'alreadyPinned':
      return ta('alerts.pin.alreadyPinned');
  }
}

export function PinDialog(p: PinDialogProps): JSX.Element {
  const api = useApi();
  const boards = useBoards(p.tenant);
  // The list stops at the 1 000 most recent boards: past that, the server searches (review r1 #9).
  const truncated = boards.data?.truncated === true;
  const [q, setQ] = useState('');
  const found = useQuery({
    queryKey: ['boards', p.tenant, { q }],
    queryFn: ({ signal }) => api.listBoards(p.tenant, signal, { q }),
    enabled: truncated && q.trim() !== '',
  });
  const listed = q.trim() !== '' && found.data !== undefined ? found.data : boards.data;
  const items = listed?.items ?? [];
  const [boardUid, setBoardUid] = useState<string | null>(null);
  // The chosen board stays an option while another search is shown.
  const [chosenTitle, setChosenTitle] = useState<string | null>(null);
  const [panel, setPanel] = useState<string | null>(null);
  const board = useQuery({
    queryKey: ['board', p.tenant, boardUid],
    queryFn: ({ signal }) => api.getBoard(p.tenant, boardUid ?? '', signal),
    enabled: boardUid !== null,
    staleTime: 0,
  });
  const ref = p.spec.condition.ref ?? '';
  const candidates =
    board.data === undefined
      ? []
      : allPanels(board.data.spec)
          .map((x) => x.panel)
          .filter(isDataPanel)
          .map((x) => pinCandidate(p.spec, board.data, x));
  const chosen = candidates.find((c) => c.panel === panel && c.ok);
  // The new chart's radio value: no panel id is empty (ids match [a-z0-9-]{1,40}).
  const newRefusal = newPanelRefusal(p.spec);
  const newChosen = panel === NEW_CHART && newRefusal === null;
  const managed = managedLabel(p.managedBy);

  return (
    <ModalDialog
      title={ta('alerts.pin.title')}
      icon="pin"
      isOpen
      onOpenChange={(open) => {
        if (!open) p.onCancel();
      }}
    >
      <div className={cx(styles['dialogBody'])}>
        {managed !== null && (
          <div className={cx(styles['managedBanner'])} data-managed="">
            <ManagedBadge label={managed} />
          </div>
        )}
        {truncated && (
          <>
            <p className={cx(styles['hint'])}>{ta('alerts.pin.truncated')}</p>
            <TextField
              label={ta('alerts.pin.search')}
              type="search"
              value={q}
              placeholder={ta('alerts.pin.searchHint')}
              autoComplete="off"
              onChange={setQ}
            />
          </>
        )}
        <Select
          label={ta('alerts.pin.board')}
          value={boardUid}
          placeholder={ta('alerts.pin.boardHint')}
          options={[
            ...(boardUid !== null && chosenTitle !== null && !items.some((b) => b.uid === boardUid)
              ? [{ id: boardUid, label: chosenTitle }]
              : []),
            // Alert rules link to shared boards only (#879).
            ...items.filter((b) => !b.personal).map((b) => ({ id: b.uid, label: b.title })),
            ...items
              .filter((b) => b.personal)
              .map((b) => ({
                id: b.uid,
                label: b.title,
                disabled: true,
                group: t('boards.personal'),
              })),
          ]}
          onChange={(uid) => {
            setBoardUid(uid);
            setChosenTitle(listed?.items.find((b) => b.uid === uid)?.title ?? null);
            setPanel(null);
          }}
        />
        {boardUid !== null && board.isPending && (
          <p className={cx(styles['hint'])}>{ta('alerts.pin.loading')}</p>
        )}
        {board.isError && <p role="alert">{ta('alerts.pin.failed')}</p>}
        {board.data !== undefined && candidates.length === 0 && (
          <p className={cx(styles['hint'])}>{ta('alerts.pin.noPanels')}</p>
        )}
        {board.data !== undefined && (
          <RadioGroup
            value={panel}
            onChange={setPanel}
            className={cx(styles['pinPanels'])}
            aria-label={ta('alerts.pin.panels')}
          >
            <Label className={cx(styles['fieldLabel'])}>{ta('alerts.pin.panels')}</Label>
            <RadioField
              value={NEW_CHART}
              isDisabled={newRefusal !== null}
              className={cx(styles['pinPanel'])}
              data-pin-state={newRefusal ?? 'new'}
            >
              <RadioButton className={cx(styles['pinButton'])}>
                <span className={cx(styles['pinDot'])} aria-hidden="true" />
                <span className={cx(styles['pinTitle'])}>{ta('alerts.pin.newPanel')}</span>
              </RadioButton>
              <Text slot="description" className={cx(styles['pinNote'])}>
                {ta(newRefusal === null ? 'alerts.pin.newPanelHint' : 'alerts.pin.newPanelRef')}
              </Text>
            </RadioField>
            {candidates.map((c) => (
              <RadioField
                key={c.panel}
                value={c.panel}
                isDisabled={!c.ok}
                className={cx(styles['pinPanel'])}
                data-pin-state={c.ok ? (c.same ? 'same' : 'different') : c.reason}
              >
                <RadioButton className={cx(styles['pinButton'])}>
                  <span className={cx(styles['pinDot'])} aria-hidden="true" />
                  <span className={cx(styles['pinTitle'])}>{c.title}</span>
                </RadioButton>
                <Text slot="description" className={cx(styles['pinNote'])}>
                  <span aria-hidden="true">{c.ok ? (c.same ? '= ' : '≠ ') : ''}</span>
                  {note(c, ref)}
                </Text>
              </RadioField>
            ))}
          </RadioGroup>
        )}
      </div>
      <div className={cx(styles['dialogActions'])}>
        <Button onPress={p.onCancel}>{ta('alerts.pin.cancel')}</Button>
        <Button
          variant="primary"
          isDisabled={
            (chosen === undefined && !newChosen) || board.data === undefined || managed !== null
          }
          onPress={() => {
            if (board.data === undefined || managed !== null) return;
            if (newChosen) p.onPin({ board: board.data.uid, newPanel: true }, board.data.title);
            else if (chosen !== undefined) {
              p.onPin({ board: board.data.uid, panel: chosen.panel }, board.data.title);
            }
          }}
        >
          {ta('alerts.pin.pin')}
        </Button>
      </div>
    </ModalDialog>
  );
}
