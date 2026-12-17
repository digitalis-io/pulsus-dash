/**
 * A board panel's alert entries (#527 §4.1): the panel menu's Add alert… and, with display
 * thresholds, Promote thresholds to alerts…, each refused with its reason as a muted second line
 * while `addAlertBlock` says so; and the mount of the alert window or the promote dialog, by the
 * panel whose id the board's request names. Both read the board's authoring context, which changes
 * with the board's state: they are their own components, so the panel frame itself does not
 * re-render with it (#111). The window and the dialogs are a dynamic entry (`PanelAlertDialogs-*`,
 * #752): a board loads alert editing only when it opens. The menu's items start its import as the
 * menu opens, and the board's `open` as a request is made, so it is usually in before it renders;
 * until then nothing shows, and a chunk that fails to load shows a notice.
 */
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type { DataPanelSpec } from '../../api/types';
import { useAlertAuthoring } from '../../alerts/authoring';
import { addAlertBlock } from '../../alerts/fromPanel';
import { ta } from '../../alerts/t';
import { CAPABILITIES } from '../../app/capabilities';
import { BoardRunContext } from '../../boards/boardRunContext';
import type { PanelRun } from '../../boards/usePanelRun';
import { cx } from '../../kit/cx';
import { MenuItem } from '../../kit/Menu';
import { ChunkBoundary } from '../../widgets/text/ChunkBoundary';
import styles from './Board.module.css';
import type { PanelAlertDialogProps } from './PanelAlertDialogs';

let loaded: ComponentType<PanelAlertDialogProps> | null = null;
const load = () =>
  import('./PanelAlertDialogs').then((m) => {
    loaded = m.PanelAlertDialog;
    return { default: m.PanelAlertDialog };
  });
const LazyDialog = lazy(load);

/** Starts the alert window's and dialogs' import (a no-op once loaded). */
export function preloadPanelAlertDialogs(): void {
  load().catch(() => undefined);
}

/** The panel menu's alert items; nothing outside a board or with alerting off. */
export function PanelAlertMenuItems({ panel }: { readonly panel: DataPanelSpec }): ReactNode {
  const authoring = useAlertAuthoring();
  const { vars } = useContext(BoardRunContext);
  const on = authoring !== null && CAPABILITIES.alerting;
  // Rendered while the panel menu is open: the alert window's chunk starts with it (#752).
  useEffect(() => {
    if (on) preloadPanelAlertDialogs();
  }, [on]);
  if (!on) return null;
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

/** The panel's alert window, promote dialog or link dialog, while the board's request names it. */
export function PanelAlertMount(p: PanelAlertMountProps): JSX.Element | null {
  const authoring = useAlertAuthoring();
  const request = authoring?.request ?? null;
  if (authoring === null || request === null || request.panelId !== p.panel.id) return null;
  return <DialogSlot {...p} />;
}

/** Fixed at mount: the loaded dialog once its chunk has arrived, else the lazy one. */
function DialogSlot(p: PanelAlertMountProps): JSX.Element {
  const [Dialog] = useState<ComponentType<PanelAlertDialogProps>>(() => loaded ?? LazyDialog);
  return (
    <ChunkBoundary
      fallback={
        <p role="alert" className={cx(styles['notice'])}>
          {ta('alerts.panel.loadFailed')}
        </p>
      }
    >
      <Suspense fallback={null}>
        <Dialog {...p} />
      </Suspense>
    </ChunkBoundary>
  );
}
