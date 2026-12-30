/**
 * A link's Compare and Re-sync dialog (#674 §4.2; ALR-096, ALR-094, T16-036): opened from a
 * panel's alert rows, the drawer's link chip and the rule page's Boards card.
 *
 * It reads a pair, the link's drift and the rule head with equal ETags (`readLinkPair`), never the
 * cached head (r1 #2). Compare shows the per-ref diff of the rule's and the panel's queries;
 * Re-sync adds what it does, and the before and after previews of the exact spec the server saves
 * (`resyncedSpec`, each query in its own language, r3 #1). A spec the server would refuse says so in
 * both views and cannot be confirmed. Confirm sends the pair's ETag and `expect` (`resyncLink`): the server
 * refuses under its link lock when the board moved (r1 #1); a pair that would preview the same is
 * sent again, else the new pair is shown to confirm again (r2 #1). Every success takes one path:
 * the rule cache, the overlays and the rule list refreshed, `onResynced` with what to announce,
 * then closed; a link found in sync meanwhile is that success, unchanged (r1 #3).
 *
 * Layout: an `editor` dialog; the drift line in the degraded tint with a 3 px edge; a mono 12 px
 * diff table with 6 px cells (deletions in the failing tint, struck; additions in the ok tint,
 * underlined; `Mark`/`Highlight` in forced colours); two 160 px preview cards on `surface-2`.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCan } from '../../app/can';
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react';
import { FigureCells } from './BacktestFigures';
import { BacktestNotice } from './BacktestNotice';
import { noticeOf } from '../../alerts/useRuleBacktest';
import { averagedNote, useBacktest } from '../../alerts/backtest';
import { draftFromSpec } from '../../alerts/draft';
import { severityHealth } from '../../alerts/states';
import { errorMessage } from '../../alerts/fieldErrors';
import { formatSpan } from '../../i18n/span';
import { textDiff, type DiffPart } from '../../alerts/links/diff';
import {
  replaces,
  readLinkPair,
  resyncedSpec,
  resyncNotes,
  resyncRefusals,
  resyncLink,
  specPreviewDraft,
  type LinkPair,
  type ResyncNote,
} from '../../alerts/links/resync';
import { linkStateTexts } from '../../alerts/links/text';
import { durationMs, useRulePreviewRun } from '../../alerts/preview';
import { checkRuleSpec, type AlertRuleSpec } from '../../alerts/spec';
import { ta } from '../../alerts/t';
import {
  ForbiddenError,
  isApiError,
  RuleManagedError,
  type AlertRule,
  type LinkDrift,
} from '../../api/types';
import { useApi } from '../../app/providers';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import { StateEncoding } from '../../theme/stateEncoding';
import { RulePreview } from '../alerts/RulePreview';
import styles from './LinkDriftDialog.module.css';

export interface LinkDriftDialogProps {
  readonly uid: string;
  readonly board: string;
  readonly panel: string;
  /** "‹board› › ‹panel›", for the title. */
  readonly where: string;
  readonly view: 'compare' | 'resync';
  /** Why Confirm is unavailable (unsaved edits elsewhere), or null. */
  readonly resyncBlocked: string | null;
  /** The saved rule and the text to announce ("Re-synced: version n"). */
  readonly onResynced: (rule: AlertRule, message: string) => void;
  readonly onClose: () => void;
}

/** A refusal's text, and whether Try again (a fresh pair) can help. */
function refusalOf(e: unknown): { readonly text: string; readonly retry: boolean } {
  if (e instanceof RuleManagedError) return { text: ta('alerts.drift.managed'), retry: false };
  if (e instanceof ForbiddenError) {
    return {
      text: ta(
        e.permission === 'board.read'
          ? 'alerts.drift.boardForbidden'
          : 'alerts.drift.ruleForbidden',
      ),
      retry: false,
    };
  }
  if (isApiError(e, 'scopeDenied')) return { text: ta('alerts.editor.scopeDenied'), retry: false };
  if (isApiError(e, 'notFound')) return { text: ta('alerts.drift.notFound'), retry: false };
  const field = isApiError(e, 'invalid') ? e.fields[0] : undefined;
  if (field !== undefined) return { text: errorMessage(field.messageKey), retry: true };
  if (isApiError(e, 'unavailable')) return { text: ta('alerts.drift.tooNew'), retry: true };
  return { text: ta('alerts.drift.failed'), retry: true };
}

function Parts({ parts }: { readonly parts: readonly DiffPart[] }): JSX.Element {
  return (
    <code className={cx(styles['code'])}>
      {parts.map((x, i) =>
        x.kind === 'del' ? (
          <del key={i} className={cx(styles['del'], StateEncoding.failing.className)}>
            {x.text}
          </del>
        ) : x.kind === 'add' ? (
          <ins key={i} className={cx(styles['ins'], StateEncoding.ok.className)}>
            {x.text}
          </ins>
        ) : (
          <span key={i}>{x.text}</span>
        ),
      )}
    </code>
  );
}

/** The data interval of a side's query, if it has one. */
function Interval({
  text,
  raised = false,
}: {
  readonly text: string | undefined;
  readonly raised?: boolean;
}): JSX.Element | null {
  if (text === undefined) return null;
  return (
    <span className={cx(styles['missing'])}>
      {ta(raised ? 'alerts.drift.intervalRaised' : 'alerts.drift.interval', { interval: text })}
    </span>
  );
}

/** A query that stays, and what its interval is raised to. */
function SameRow(p: {
  readonly query: string;
  readonly text: string;
  readonly raised: string | undefined;
}): JSX.Element {
  return (
    <tr data-ref={p.query} data-same="">
      <th scope="row">{p.query}</th>
      <td colSpan={2}>
        <code className={cx(styles['code'])}>{p.text}</code>
        <span className={cx(styles['same'])}>{ta('alerts.drift.same')}</span>
        <Interval text={p.raised} raised />
      </td>
    </tr>
  );
}

/**
 * The per-ref diff of the rule's and the panel's sides, and the expressions of the rule outside the link whose
 * interval a re-sync to `after` raises.
 */
function DiffTable({
  pair,
  after,
}: {
  readonly pair: LinkPair;
  readonly after: AlertRuleSpec;
}): JSX.Element {
  const { drift, head } = pair;
  const others = head.spec.queries.flatMap((q) => {
    const ms = after.queries.find((x) => x.ref === q.ref)?.scrapeMs;
    return ms === undefined || ms === q.scrapeMs || drift.refs.some((r) => r.ref === q.ref)
      ? []
      : [{ ...q, raised: formatSpan(0, ms) }];
  });
  return (
    <table className={cx(styles['diff'])} data-link-diff="">
      <thead>
        <tr>
          <th scope="col" className={cx(styles['refCol'])}>
            {ta('alerts.drift.ref')}
          </th>
          <th scope="col">
            {ta('alerts.drift.ruleSide', {
              n: head.version,
              source: drift.source.boardVersion,
            })}
          </th>
          <th scope="col">{ta('alerts.drift.panelSide', { version: drift.boardVersion ?? '' })}</th>
        </tr>
      </thead>
      <tbody>
        {drift.refs.map((r) => {
          // The drift has no rule side of a query that the rule has outside its part of the link.
          const rule = r.rule ?? head.spec.queries.find((q) => q.ref === r.ref);
          const panel = r.panel;
          // What the re-sync raises the rule's interval to (ADR-0092).
          const raised =
            rule !== undefined && panel?.scrapeMs !== undefined
              ? formatSpan(0, panel.scrapeMs)
              : undefined;
          if (rule !== undefined && panel !== undefined && !replaces(head.spec, r)) {
            return <SameRow key={r.ref} query={r.ref} text={rule.text} raised={raised} />;
          }
          const d =
            rule !== undefined && panel !== undefined ? textDiff(rule.text, panel.text) : null;
          const langs = rule !== undefined && panel !== undefined && rule.lang !== panel.lang;
          return (
            <tr key={r.ref} data-ref={r.ref}>
              <th scope="row">{r.ref}</th>
              <td>
                {rule === undefined ? (
                  <span className={cx(styles['missing'])}>{ta('alerts.drift.notInRule')}</span>
                ) : (
                  <>
                    {langs && <span className={cx(styles['lang'])}>{rule.lang}</span>}
                    <Parts parts={d?.rule ?? [{ kind: 'del', text: rule.text }]} />
                    <Interval
                      text={rule.scrapeMs === undefined ? undefined : formatSpan(0, rule.scrapeMs)}
                    />
                  </>
                )}
              </td>
              <td>
                {panel === undefined ? (
                  <span className={cx(styles['missing'])}>{ta('alerts.drift.notOnPanel')}</span>
                ) : (
                  <>
                    {langs && <span className={cx(styles['lang'])}>{panel.lang}</span>}
                    <Parts parts={d?.panel ?? [{ kind: 'add', text: panel.text }]} />
                    {/* Of a query that the rule gets; one that it has names what it is raised to (ADR-0092). */}
                    {rule === undefined && <Interval text={panel.dataInterval} />}
                    <Interval text={raised} raised />
                  </>
                )}
              </td>
            </tr>
          );
        })}
        {others.map((q) => (
          <SameRow key={q.ref} query={q.ref} text={q.text} raised={q.raised} />
        ))}
      </tbody>
    </table>
  );
}

/** The step a spec's preview runs at before any class floor. */
function stepOf(spec: AlertRuleSpec): number | null {
  const q = spec.queries.find((x) => x.ref === spec.condition.ref);
  return q?.planStepMs ?? durationMs(spec.interval);
}

/**
 * The before and after previews of a re-sync, each with its backtest figures over 7 days (#673
 * §4.6; ALR-096 AC 3): the head's spec and the re-synced one, each query in its own language, on
 * the saved rule's grid.
 */
function Previews(p: {
  readonly head: AlertRule;
  readonly after: AlertRuleSpec;
  readonly afterOk: boolean;
}): JSX.Element {
  const { window: w } = useTimeContext();
  const binding = p.head.spec.tenant ?? '';
  const before = useRulePreviewRun(binding, specPreviewDraft(p.head.spec), w);
  const after = useRulePreviewRun(binding, p.afterOk ? specPreviewDraft(p.after) : null, w);
  // The lines are the head's condition, which a re-sync keeps.
  const draft = useMemo(() => draftFromSpec(p.head.spec), [p.head.spec]);
  const clock = useClock();
  const [openedAt] = useState(() => clock.now());
  const figures = {
    before: useCardBacktest(p.head.spec, p.head.uid, openedAt, true),
    after: useCardBacktest(p.after, p.head.uid, openedAt, p.afterOk),
  };
  const cards = [
    {
      id: 'before',
      label: ta('alerts.drift.before', { n: p.head.version }),
      run: before,
      step: stepOf(p.head.spec),
      bt: figures.before,
    },
    {
      id: 'after',
      label: ta('alerts.drift.after', { n: p.head.version + 1 }),
      run: after,
      step: stepOf(p.after),
      bt: figures.after,
    },
  ];
  return (
    <div className={cx(styles['previews'])}>
      {cards.map((c) => (
        <section
          key={c.id}
          className={cx(styles['preview'])}
          aria-label={c.label}
          data-preview={c.id}
        >
          <h3 className={cx(styles['previewLabel'])}>{c.label}</h3>
          <RulePreview
            draft={draft}
            data={c.run.data}
            error={c.run.error}
            fetching={c.run.fetching}
            runnable={c.id === 'before' || p.afterOk}
            candidateStepMs={c.step}
            presets={false}
          />
          {c.bt !== null && (
            <FigureCells
              figures={c.bt.figures}
              current={c.bt.figures !== null}
              health={severityHealth(p.head.spec.severity)}
              contextLoading={c.bt.status === 'contextLoading'}
            />
          )}
          {c.bt !== null && (
            <BacktestNotice
              {...noticeOf(c.bt, c.bt.simFailed, draft.condition.type === 'sloBurn')}
            />
          )}
          {c.bt !== null && averagedNote(c.bt.averaged) !== null && (
            <p className={cx(styles['explain'])} data-backtest-averaged="">
              {averagedNote(c.bt.averaged)}
            </p>
          )}
        </section>
      ))}
    </div>
  );
}

/** A card's backtest: `spec` over the 7 days before the dialog opened, on the rule's grid. */
function useCardBacktest(spec: AlertRuleSpec, uid: string, openedAt: number, on: boolean) {
  const draft = useMemo(() => draftFromSpec(spec), [spec]);
  const preview = useMemo(() => specPreviewDraft(spec), [spec]);
  const iv = durationMs(spec.interval) ?? 60_000;
  const toMs = Math.floor(openedAt / iv) * iv;
  // A card that cannot preview (a refused spec) asks nothing: no owner team, no read.
  const run = useBacktest(
    draft,
    on ? draft.ownerTeam : '',
    uid,
    { fromMs: toMs - 7 * 86_400_000, toMs },
    { preview },
  );
  return on ? run : null;
}

/** What a re-sync, or a link in sync, leaves different from the panel. */
function Notes(p: { readonly pair: LinkPair; readonly after: AlertRuleSpec }): JSX.Element | null {
  const notes = resyncNotes(p.pair.head.spec, p.after, p.pair.drift);
  if (notes.length === 0) return null;
  return (
    <div
      className={cx(styles['driftLine'], StateEncoding.watch.className)}
      role="note"
      data-resync-notes=""
    >
      {notes.map((n) => (
        <span key={`${n.kind} ${n.kind === 'keepsInterval' ? '' : n.variable} ${n.refs.join()}`}>
          {noteText(n)}
        </span>
      ))}
    </div>
  );
}

function noteText(n: ResyncNote): string {
  const refs = n.refs.join(', ');
  switch (n.kind) {
    case 'narrower':
      return ta('alerts.drift.narrower', { refs, variable: `$${n.variable}`, pattern: n.pattern });
    case 'differs':
      return ta('alerts.drift.differs', { refs, variable: `$${n.variable}` });
    case 'keepsInterval':
      return ta('alerts.drift.keepsInterval', {
        refs,
        interval: n.interval,
        own: formatSpan(0, n.ms),
      });
  }
}

/** The drifted link's body: its state, the diff, and in the Re-sync view what it does and both previews. */
function Drifted(p: {
  readonly pair: LinkPair;
  readonly view: 'compare' | 'resync';
  readonly after: AlertRuleSpec;
  readonly afterError: string | null;
}): JSX.Element {
  const { drift, head } = p.pair;
  return (
    <>
      <p
        className={cx(styles['driftLine'], StateEncoding.degraded.className)}
        data-drift={drift.link.drift}
      >
        {linkStateTexts(drift.link).map((t) => (
          <span key={t}>{t}</span>
        ))}
      </p>
      <DiffTable pair={p.pair} after={p.after} />
      <Notes pair={p.pair} after={p.after} />
      {p.afterError !== null && (
        <p className={cx(styles['error'], StateEncoding.failing.className)} role="alert">
          {p.afterError}
        </p>
      )}
      {p.view === 'resync' && (
        <>
          <p className={cx(styles['explain'])}>
            {ta('alerts.drift.explain', {
              n: head.version + 1,
              version: drift.boardVersion ?? '',
            })}
            {drift.link.drift !== 'panel' && (
              <>
                {' '}
                <strong className={cx(StateEncoding.degraded.className)}>
                  {ta('alerts.drift.explainRule')}
                </strong>
              </>
            )}
          </p>
          <Previews head={head} after={p.after} afterOk={p.afterError === null} />
        </>
      )}
    </>
  );
}

export function LinkDriftDialog(p: LinkDriftDialogProps): JSX.Element {
  const mayWrite = useCan('alert.rule.write');
  const api = useApi();
  const queryClient = useQueryClient();
  const blockedId = useId();
  const [view, setView] = useState(p.view);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // Shown above the new pair after a re-confirm.
  const [reconfirm, setReconfirm] = useState(false);
  // The last confirm's refusal, until the next confirm or Try again.
  const [refused, setRefused] = useState<unknown>(null);
  const { uid, board, panel } = p;
  const pairKey = useMemo(() => ['alertRuleLinkPair', uid, board, panel], [uid, board, panel]);
  const pairQ = useQuery({
    queryKey: pairKey,
    queryFn: ({ signal }) => readLinkPair(api, uid, board, panel, signal),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const pair = pairQ.data;
  const state: LinkDrift['link']['state'] | null = pair?.drift.link.state ?? null;

  // A link found in sync: the overlays catch up.
  useEffect(() => {
    if (state === 'inSync') void queryClient.invalidateQueries({ queryKey: ['data', 'alerts'] });
  }, [state, queryClient]);

  const after = useMemo(
    () => (pair === undefined ? null : resyncedSpec(pair.head.spec, pair.drift)),
    [pair],
  );
  const afterError = useMemo(() => {
    if (after === null || pair === undefined) return null;
    const f = resyncRefusals(pair.head.spec, after, pair.drift)[0] ?? checkRuleSpec(after)[0];
    return f === undefined ? null : errorMessage(f.messageKey);
  }, [after, pair]);

  const tryAgain = (): void => {
    setRefused(null);
    setReconfirm(false);
    void pairQ.refetch();
  };

  const confirm = (): void => {
    if (pair === undefined || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setRefused(null);
    setReconfirm(false);
    resyncLink(api, uid, board, panel, pair).then(
      (out) => {
        busyRef.current = false;
        setBusy(false);
        if (out.kind === 'saved') {
          queryClient.setQueryData(['alertRule', uid], out.rule);
          void queryClient.invalidateQueries({ queryKey: ['data', 'alerts'] });
          void queryClient.invalidateQueries({ queryKey: ['alertRules'] });
          p.onResynced(
            out.rule,
            ta(out.changed ? 'alerts.drift.done' : 'alerts.drift.doneElsewhere', {
              n: out.rule.version,
            }),
          );
          p.onClose();
          return;
        }
        queryClient.setQueryData(pairKey, out.pair);
        if (out.kind === 'reconfirm') setReconfirm(true);
      },
      (e: unknown) => {
        busyRef.current = false;
        setBusy(false);
        setRefused(e);
      },
    );
  };

  let body: JSX.Element;
  let canResync = false;
  if (pairQ.isPending || (pairQ.isFetching && pair === undefined)) {
    body = (
      <p className={cx(styles['message'])} aria-busy="true">
        {ta('alerts.drift.loading')}
      </p>
    );
  } else if (pair === undefined) {
    const r = refusalOf(pairQ.error);
    body = (
      <div className={cx(styles['notice'], StateEncoding.failing.className)} role="alert">
        <p className={cx(styles['message'])}>{r.text}</p>
        {r.retry && (
          <Button variant="ghost" onPress={tryAgain}>
            {ta('alerts.drift.retry')}
          </Button>
        )}
      </div>
    );
  } else if (state === 'drifted') {
    canResync = mayWrite;
    body = (
      <Drifted pair={pair} view={view} after={after ?? pair.head.spec} afterError={afterError} />
    );
  } else if (state === 'inSync') {
    body = (
      <>
        <DiffTable pair={pair} after={pair.head.spec} />
        <Notes pair={pair} after={pair.head.spec} />
        <p className={cx(styles['message'], StateEncoding.ok.className)} role="status">
          {ta('alerts.drift.inSync')}
        </p>
      </>
    );
  } else {
    body = (
      <p className={cx(styles['driftLine'], StateEncoding.degraded.className)} role="status">
        {state === 'unlinked' ? linkStateTexts(pair.drift.link)[0] : ta('alerts.drift.tooNew')}
      </p>
    );
  }
  const refusal = refused === null ? null : refusalOf(refused);
  const blocked = p.resyncBlocked;
  const title = ta(view === 'resync' ? 'alerts.drift.titleResync' : 'alerts.drift.title', {
    where: p.where,
  });

  return (
    <ModalDialog
      title={title}
      icon="link"
      size="editor"
      isOpen
      isDismissable={!busy}
      onCloseRequest={() => !busyRef.current}
      onOpenChange={(open) => {
        if (!open) p.onClose();
      }}
    >
      <div className={cx(styles['body'])} inert={busy} aria-busy={busy} data-link-dialog={view}>
        {reconfirm && (
          <p className={cx(styles['notice'], StateEncoding.watch.className)} role="status">
            {ta('alerts.drift.reconfirm')}
          </p>
        )}
        {body}
        {refusal !== null && (
          <div className={cx(styles['notice'], StateEncoding.failing.className)} role="alert">
            <p className={cx(styles['message'])}>{refusal.text}</p>
            {refusal.retry && (
              <Button variant="ghost" onPress={tryAgain}>
                {ta('alerts.drift.retry')}
              </Button>
            )}
          </div>
        )}
      </div>
      <footer className={cx(styles['footer'])}>
        {canResync && view === 'resync' && blocked !== null && (
          <span id={blockedId} className={cx(styles['hint'])}>
            {blocked}
          </span>
        )}
        <Button variant="ghost" slot="close" isDisabled={busy}>
          {ta(canResync ? 'alerts.drift.cancel' : 'alerts.drift.close')}
        </Button>
        {canResync && view === 'compare' && (
          <Button
            variant="primary"
            onPress={() => {
              setView('resync');
            }}
          >
            {ta('alerts.drift.resync')}
          </Button>
        )}
        {canResync && view === 'resync' && pair !== undefined && (
          <Button
            variant="primary"
            isDisabled={busy || blocked !== null || afterError !== null}
            {...(blocked === null ? {} : { 'aria-describedby': blockedId })}
            onPress={confirm}
          >
            {ta('alerts.drift.confirm', { n: pair.head.version + 1 })}
          </Button>
        )}
      </footer>
    </ModalDialog>
  );
}
