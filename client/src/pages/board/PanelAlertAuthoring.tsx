/**
 * A board panel's alert entries (#527 §4.1): the panel menu's Add alert… and, with display
 * thresholds, Promote thresholds to alerts…, each refused with its reason as a muted second line
 * while `addAlertBlock` says so; and the alert window or the promote dialog, mounted by the panel
 * whose id the board's request names. Both read the board's authoring context, which changes with
 * the board's state: they are their own components, so the panel frame itself does not re-render
 * with it (#111).
 */
import { useContext, useState, type JSX, type ReactNode } from 'react';
import type { DataPanelSpec } from '../../api/types';
import { useAlertAuthoring, type AuthoringRequest } from '../../alerts/authoring';
import { BoardAlertsContext } from '../../alerts/boardAlerts';
import {
  addAlertBlock,
  defaultConditionRef,
  suggestThreshold,
  visibleValues,
  type PanelSource,
} from '../../alerts/fromPanel';
import { seedFromInspect, type AlertSeed } from '../../alerts/seed';
import { ta } from '../../alerts/t';
import { CAPABILITIES } from '../../app/capabilities';
import { BoardFiltersContext } from '../../boards/boardFilters';
import { BoardRunContext } from '../../boards/boardRunContext';
import { displayedSource } from '../../boards/mergeRuns';
import { panelView } from '../../boards/panelRun';
import type { PanelRun } from '../../boards/usePanelRun';
import { cx } from '../../kit/cx';
import { MenuItem } from '../../kit/Menu';
import type { VisKind } from '../../engine/api';
import { useTimeContext } from '../../state/useTimeContext';
import styles from './Board.module.css';
import { LinkDriftDialog } from './LinkDriftDialog';
import { PanelAlertEditor } from './PanelAlertEditor';
import { PromoteThresholdsDialog } from './PromoteThresholdsDialog';

/** The panel menu's alert items; nothing outside a board or with alerting off. */
export function PanelAlertMenuItems({ panel }: { readonly panel: DataPanelSpec }): ReactNode {
  const authoring = useAlertAuthoring();
  const { vars } = useContext(BoardRunContext);
  if (authoring === null || !CAPABILITIES.alerting) return null;
  const block = addAlertBlock(panel, authoring.savedPanel(panel.id), vars);
  const reason =
    block === null ? null : (
      <span className={cx(styles['menuReason'])}>{ta(`alerts.panel.block.${block}`)}</span>
    );
  const promote = (panel.vis.thresholds?.steps.length ?? 0) > 0;
  return (
    <>
      <MenuItem
        id="add-alert"
        textValue={ta('alerts.panel.add')}
        isDisabled={block !== null}
        onAction={() => {
          authoring.open({ kind: 'create', panelId: panel.id });
        }}
      >
        {ta('alerts.panel.add')}
        {reason}
      </MenuItem>
      {promote && (
        <MenuItem
          id="promote-thresholds"
          textValue={ta('alerts.panel.promote')}
          isDisabled={block !== null}
          onAction={() => {
            authoring.open({ kind: 'promote', panelId: panel.id });
          }}
        >
          {ta('alerts.panel.promote')}
          {reason}
        </MenuItem>
      )}
    </>
  );
}

export interface PanelAlertMountProps {
  readonly panel: DataPanelSpec;
  readonly tenant: string;
  readonly run: PanelRun;
  /** The panel's chart, for the alert window. */
  readonly body: () => ReactNode;
}

/**
 * The panel's alert window, promote dialog or link dialog (#674: Compare and Re-sync of a row),
 * while the board's request names this panel.
 */
export function PanelAlertMount(p: PanelAlertMountProps): JSX.Element | null {
  const authoring = useAlertAuthoring();
  const { announce } = useContext(BoardAlertsContext);
  const request = authoring?.request ?? null;
  if (authoring === null || request === null || request.panelId !== p.panel.id) return null;
  if (request.kind === 'link') {
    const title = p.panel.title === '' ? p.panel.id : p.panel.title;
    return (
      <LinkDriftDialog
        key={`link:${request.uid}:${request.view}`}
        uid={request.uid}
        board={authoring.board.uid}
        panel={p.panel.id}
        where={ta('alerts.boards.where', { board: authoring.board.title, panel: title })}
        view={request.view}
        resyncBlocked={null}
        onResynced={(_rule, message) => {
          announce(message);
        }}
        onClose={() => {
          authoring.close();
        }}
      />
    );
  }
  return (
    <Mounted
      key={`${request.kind}:${request.kind === 'edit' ? request.uid : ''}`}
      {...p}
      request={request}
      board={authoring.board}
      saved={authoring.savedPanel(p.panel.id)}
      onClose={() => {
        authoring.close();
      }}
    />
  );
}

function Mounted(
  p: PanelAlertMountProps & {
    readonly request: Exclude<AuthoringRequest, { kind: 'link' }>;
    readonly board: PanelSource['board'];
    readonly saved: DataPanelSpec | null;
    readonly onClose: () => void;
  },
): JSX.Element {
  const { vars } = useContext(BoardRunContext);
  const filters = useContext(BoardFiltersContext)?.filters;
  const { window: w } = useTimeContext();
  // What the window opened with: the panel, its run and its seed do not move under the draft.
  const [src] = useState<PanelSource>(() => ({
    board: p.board,
    panel: p.saved ?? p.panel,
    stepMs: p.run.stepMs,
    vars,
    filters: (filters ?? []).map((f) => ({ label: f.key, value: f.value })),
  }));
  const [seed] = useState<AlertSeed>(() => {
    const outcome = p.run.outcome;
    const r = p.request;
    if (r.kind === 'create' && r.inspect !== undefined) {
      return seedFromInspect(
        r.inspect,
        (ref, key) => visibleValues(outcome, ref, key),
        (key) => (outcome === null ? 'A' : displayedSource(outcome, key).ref),
      );
    }
    const ref = defaultConditionRef(src.panel);
    // A dragged display threshold (#673 §4.5): its value and comparison, as dragged.
    if (r.kind === 'create' && r.threshold !== undefined) {
      return {
        window: { fromMs: w.fromMs, toMs: w.toMs },
        threshold: r.threshold.value,
        op: r.threshold.op,
      };
    }
    return {
      window: { fromMs: w.fromMs, toMs: w.toMs },
      threshold: suggestThreshold(visibleValues(outcome, ref), 'above'),
    };
  });
  // An `auto` panel's resolved kind, as the board draws it: the backtest's (#673 §4.2a).
  const [resolved] = useState<VisKind | null>(() => {
    const v = panelView(p.run, src.panel.vis, src.panel.title);
    return v.kind === 'frame' ? v.vis : null;
  });
  if (p.request.kind === 'promote') {
    return (
      <PromoteThresholdsDialog
        src={src}
        tenant={p.tenant}
        resolved={resolved}
        onClose={p.onClose}
      />
    );
  }
  return (
    <PanelAlertEditor
      request={p.request}
      src={src}
      seed={seed}
      tenant={p.tenant}
      body={p.body()}
      resolved={resolved}
      onClose={p.onClose}
    />
  );
}
