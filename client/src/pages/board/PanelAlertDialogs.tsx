/**
 * The panel's alert window, promote dialog and link dialog (#527, #673, #674): the board's alert
 * editing, a dynamic entry of its own (#752) that `PanelAlertAuthoring.tsx` mounts while the board's
 * request names the panel.
 */
import { useContext, useMemo, useState, type JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import { useAlertAuthoring, type AuthoringRequest } from '../../alerts/authoring';
import { BoardAlertsContext } from '../../alerts/boardAlerts';
import {
  defaultConditionRef,
  shownPanel,
  suggestThreshold,
  visibleValues,
  type PanelSource,
} from '../../alerts/fromPanel';
import { listedAll } from '../../alerts/listedAll';
import { typedTexts } from '../../alerts/typedText';
import { seedFromInspect, type AlertSeed } from '../../alerts/seed';
import { ta } from '../../alerts/t';
import { BoardFiltersContext } from '../../boards/boardFilters';
import { BoardRunContext } from '../../boards/boardRunContext';
import { displayedSource } from '../../boards/mergeRuns';
import { panelView } from '../../boards/panelRun';
import { useShownTitle } from '../../boards/useShownTitle';
import type { VisKind } from '../../engine/api';
import { useTimeContext } from '../../state/useTimeContext';
import { LinkDriftDialog } from './LinkDriftDialog';
import { PanelAlertEditor } from './PanelAlertEditor';
import type { PanelAlertMountProps } from './PanelAlertAuthoring';
import { PersonalAlertDialog } from './PersonalAlertDialog';
import { PromoteThresholdsDialog } from './PromoteThresholdsDialog';

export type PanelAlertDialogProps = PanelAlertMountProps;

interface Decided {
  readonly request: AuthoringRequest | null;
  readonly answer: 'unlinked' | 'shared' | null;
  readonly linkable: boolean;
}

/**
 * The panel's alert window, promote dialog or link dialog (#674: Compare and Re-sync of a row),
 * while the board's request names this panel.
 */
export function PanelAlertDialog(p: PanelAlertDialogProps): JSX.Element | null {
  const authoring = useAlertAuthoring();
  const title = useShownTitle(p.panel.title);
  const { announce, personal } = useContext(BoardAlertsContext);
  const request = authoring?.request ?? null;
  // Decided once per request (#879): the answer to a board in Personal, and whether the board was seen
  // outside Personal, which opens the window. An open window is never taken away again.
  const [at, setAt] = useState<Decided>({ request: null, answer: null, linkable: false });
  if (at.request !== request) setAt({ request, answer: null, linkable: !personal });
  else if (!personal && !at.linkable) setAt({ ...at, linkable: true });
  const setAnswer = (answer: Decided['answer']): void => {
    setAt((d) => ({ ...d, answer }));
  };
  if (authoring === null || request === null || request.panelId !== p.panel.id) return null;
  if (request.kind === 'link') {
    return (
      <LinkDriftDialog
        key={`link:${request.uid}:${request.view}`}
        uid={request.uid}
        board={authoring.board.uid}
        panel={p.panel.id}
        where={ta('alerts.boards.where', {
          board: authoring.board.title,
          panel: title === '' ? p.panel.id : title,
        })}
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
  if (request.kind !== 'edit' && at.answer === null && !at.linkable) {
    return (
      <PersonalAlertDialog
        tenant={p.tenant}
        board={authoring.board.uid}
        onUnlinked={() => {
          setAnswer('unlinked');
        }}
        onShared={(text) => {
          announce(text);
          setAnswer('shared');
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
      unlinked={at.answer === 'unlinked'}
      gone={personal && at.linkable && at.answer !== 'unlinked' && request.kind !== 'edit'}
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
    readonly unlinked: boolean;
    /** The board went to Personal, or was found there, while the window was open. */
    readonly gone: boolean;
    readonly saved: DataPanelSpec | null;
    readonly onClose: () => void;
  },
): JSX.Element {
  const { vars, states, labels } = useContext(BoardRunContext);
  const filters = useContext(BoardFiltersContext)?.filters;
  const { window: w } = useTimeContext();
  // What the window opened with: the panel, its run and its seed do not move under the draft.
  const [opened] = useState<PanelSource>(() => ({
    board: p.board,
    panel: shownPanel(p.saved ?? p.panel, states),
    stepMs: p.run.stepMs,
    vars,
    listed: listedAll(p.saved ?? p.panel, vars, states, labels),
    texts: typedTexts(p.saved ?? p.panel, states, labels),
    filters: (filters ?? []).map((f) => ({ label: f.key, value: f.value })),
    unlinked: p.unlinked,
  }));
  const src = useMemo(
    (): PanelSource => (p.gone ? { ...opened, unlinked: true } : opened),
    [opened, p.gone],
  );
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
  const notice = p.gone ? ta('alerts.personal.now') : null;
  if (p.request.kind === 'promote') {
    return (
      <PromoteThresholdsDialog
        src={src}
        tenant={p.tenant}
        resolved={resolved}
        notice={notice}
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
      notice={notice}
      onClose={p.onClose}
    />
  );
}
