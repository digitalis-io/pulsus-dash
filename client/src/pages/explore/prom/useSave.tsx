/**
 * What becomes of the queries of the PromQL page outside of it (SRF-030, SRF-082): an alert on one, a panel of a board with
 * those that are shown, and a link. Gives the menu, what is said of it under the query, and its dialog.
 */
import { useCallback, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import type { ExplorePrefill } from '../../../alerts/draft';
import {
  prefillWithSeed,
  seedFromInspect,
  seriesValuesOf,
  type AlertSeed,
} from '../../../alerts/seed';
import { useCan } from '../../../app/can';
import type { NewPanel } from '../../../boards/addPanel';
import { reading } from '../../../explore/prom/asked';
import { isAlone } from '../../../explore/prom/asks';
import { isFilled, isOfSeveral } from '../../../explore/prom/nowDrawn';
import { forPanel, panelOf, refsOf, whyNoPanel, type PageNow } from '../../../explore/prom/toPanel';
import type { Drawing } from '../../../explore/prom/useDrawing';
import { tb } from '../../../i18n/messages.addToBoard';
import { tq } from '../../../i18n/messages.promPage';
import { t } from '../../../i18n/t';
import type { InspectRequest } from '../../../inspector/types';
import { cx } from '../../../kit/cx';
import { CopyResult } from '../../../shell/CopyResult';
import { useCopyLink } from '../../../shell/useCopyLink';
import { contextSearchString } from '../../../state/contextSearch';
import type { PromAsks } from '../../../state/promParams';
import { useTimeContext } from '../../../state/useTimeContext';
import { buildShareUrl, parseViewUrl } from '../../../state/viewUrl';
import { dialogLoader, LazyDialog } from '../../board/lazyDialog';
import type { AddedTo, AddToBoardDialogProps } from '../../boards/AddToBoardDialog';
import styles from './PromPage.module.css';
import { SaveMenu } from './SaveMenu';

/** Adding to a board (SRF-082) is a chunk of its own, with the tree of the boards. */
const addLoader = dialogLoader<AddToBoardDialogProps>(async () => {
  const m = await import('../../boards/AddToBoardDialog');
  return m.AddToBoardDialog;
});

export interface SaveInput {
  readonly tenant: string;
  readonly asks: PromAsks;
  readonly hand: number;
  readonly drawing: Pick<Drawing, 'now' | 'whole'>;
  /** The kind that was chosen, how a top chooses its lines, how the table is sorted. */
  readonly vis: PageNow['vis'];
  readonly rank: PageNow['rank'];
  readonly sort: PageNow['sort'];
  readonly filters: PageNow['filters'];
  /** The letter of the query whose line the Inspector is about; null: of none. */
  readonly inspected: RefObject<string | null>;
  readonly announce: (words: string) => void;
  /** Something is typed that hasn't run. */
  readonly isTyped: boolean;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  /** Saves what the page asks for under a name; null: this person may not. */
  readonly onQuery: (() => void) | null;
}

export interface Save {
  readonly menu: ReactNode;
  /** What came of it. */
  readonly said: ReactNode;
  readonly dialog: ReactNode;
  /** An alert on the line that is inspected; null: this person may not. */
  readonly onInspectorAlert: ((req: InspectRequest) => string | null) | null;
}

const NO_PANEL = {
  most: ['save.most', 'save.most'],
  text: ['save.text', 'save.text'],
  reading: ['save.reading', 'save.reading.one'],
  failed: ['save.failed', 'save.failed.one'],
} as const;
const noPanelText = (
  { why, letter }: NonNullable<ReturnType<typeof whyNoPanel>>,
  isSeveral: boolean,
): string => tq(NO_PANEL[why][isSeveral ? 0 : 1], { letter });

/** A tile stands for one line, as the single number does: an alert from it is about that line too. */
function ofLine(req: InspectRequest): InspectRequest {
  if (req.target.type !== 'mark' || req.target.target.kind !== 'stat') return req;
  const { key, labels, name, value, state } = req.target.target.mark;
  return { ...req, target: { type: 'value', key, labels, name, value, tMs: null, state } };
}

export function useSave(p: SaveInput): Save {
  const { tenant, asks, hand, drawing, vis, rank, sort, filters, inspected, announce } = p;
  const { buttonRef: saveRef } = p;
  const { queries, cmp, line } = asks;
  const { now } = drawing;
  const time = useTimeContext();
  const { search } = time;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const mine = queries[hand];
  const q = mine?.text ?? '';
  const letter = mine?.letter ?? '';
  const isSeveral = isOfSeveral(queries);

  // --- an alert ---

  const mayAlert = useCan('alert.rule.write');
  // Create alert (#528 §3.5, T09): the query, the rate chip and the label filters go in
  // navigation state, never in the URL; the search sent keeps only the time context. From the
  // Inspector (#527 §4.1) the inspected series, its entity and a threshold over its values too.
  const createAlert = useCallback(
    (seed: AlertSeed | null, at: number) => {
      const of = queries[at];
      const prefill: ExplorePrefill = {
        lang: 'promql',
        query: of?.text ?? '',
        rate: of?.raw === true ? 'off' : 'on',
        filters: filters.map((f) => ({ label: f.key, value: f.value })),
        // It is a number of the axis on the left, and means nothing for a query of the other one.
        ...(line === null || now.queries[at]?.takesLimit !== true ? {} : { threshold: line }),
      };
      void navigate(`/t/${tenant}/alerts/rules/new${contextSearchString(search)}`, {
        state: { prefill: seed === null ? prefill : prefillWithSeed(prefill, seed) },
      });
    },
    [navigate, tenant, search, queries, now, line, filters],
  );
  const result = drawing.whole.shown?.result;
  const onInspectorAlert = useCallback(
    (req: InspectRequest): string | null => {
      const at = queries.findIndex((x) => x.letter === inspected.current);
      createAlert(
        seedFromInspect(
          ofLine(req),
          (_ref, key) => seriesValuesOf(result, key),
          () => 'A',
        ),
        at < 0 ? hand : at,
      );
      return null;
    },
    [createAlert, result, queries, hand, inspected],
  );

  // --- a panel of a board (SRF-082): what the page shows now ---

  const mayBoard = useCan('board.write');
  const [adding, setAdding] = useState<NewPanel | null>(null);
  const [added, setAdded] = useState<(AddedTo & { readonly q: string }) | null>(null);
  const addedLink = useRef<HTMLAnchorElement>(null);
  /** For which query the filters don't fit in. */
  const [cannotAdd, setCannotAdd] = useState<string | null>(null);
  const onPanel = forPanel(now);
  const no = whyNoPanel(now);
  const onBoard = () => {
    if (no !== null) return;
    const panel = panelOf(now, { filters, line, vis, rank, sort });
    setAdding(panel);
    setCannotAdd(panel === null ? q : null);
  };
  /** Out of the dialog: its menu is gone, so the focus goes to the link of the board, or back to Save. */
  const leaveDialog = (to: AddedTo | null) => {
    setAdding(null);
    if (to !== null) {
      setAdded({ ...to, q });
      announce(tb('done', { board: to.path }));
    }
    // After the dialog's own try, which is in an animation frame.
    requestAnimationFrame(() => {
      setTimeout(() => {
        (to === null ? saveRef : addedLink).current?.focus();
      }, 0);
    });
  };

  // --- a link ---

  const link = useCopyLink();
  const onLink = () => {
    const { anchorMs, timeZone, rest } = time;
    const at = parseViewUrl(pathname, anchorMs, timeZone);
    if (at === null) return;
    link.copy(
      buildShareUrl(
        globalThis.location.origin,
        { route: at.route, context: search },
        { keepRelative: false, anchorMs, timeZone, rest },
      ),
    );
  };

  // --- what is said before ---

  const letters = onPanel.length > 1 ? onPanel.map((x) => x.letter) : [];
  const noBoard = no === null ? null : noPanelText(no, isSeveral);
  const hasRun = !(isAlone(queries) && q.trim() === '');
  const isAlertable = mayAlert && q.trim() !== '';
  const notes = [
    ...(isSeveral && isAlertable ? [tq('save.of', { letter })] : []),
    ...(line !== null && isAlertable && now.queries[hand]?.takesLimit !== true
      ? [isSeveral ? tq('save.limit', { letter }) : tq('save.limit.one')]
      : []),
    ...(mayBoard && queries.some((x) => x.hidden && isFilled(x)) ? [tq('save.hidden')] : []),
    ...(mayBoard && refsOf(letters).join('') !== letters.join('') ? [tq('save.letters')] : []),
    ...(cmp === null ? [] : [tq('save.earlier', { cmp })]),
  ];

  return {
    onInspectorAlert: mayAlert ? onInspectorAlert : null,
    menu: (
      <SaveMenu
        buttonRef={saveRef}
        isEnabled={hasRun || p.isTyped}
        hasRun={hasRun}
        onQuery={p.onQuery}
        onAlert={
          mayAlert
            ? () => {
                createAlert(null, hand);
              }
            : null
        }
        onBoard={mayBoard ? onBoard : null}
        runs={
          onPanel.length > 0 &&
          onPanel.every(
            ({ text, isOwn }) => reading(text).root !== null || (reading(text).deep && isOwn),
          )
        }
        noBoard={noBoard}
        noAlert={q.trim() === '' && !isAlone(queries) ? tq('save.blank', { letter }) : null}
        notes={notes}
        onLink={onLink}
      />
    ),
    said: (
      <>
        {cannotAdd === q && filters.length > 0 && <p role="alert">{tb('no.filters')}</p>}
        {added !== null && added.q === q && (
          <p data-added="">
            {tb('done', { board: added.path })}{' '}
            <Link
              ref={addedLink}
              className={cx(styles['undoWord'])}
              // The time of the page, not the board's own: the panel shows what the page did.
              to={{
                pathname: `/t/${tenant}/board/${added.uid}`,
                search: contextSearchString(search),
              }}
            >
              {tb('open', { board: added.title })}
            </Link>
          </p>
        )}
        {link.status !== 'idle' && <CopyResult {...link} />}
      </>
    ),
    dialog: adding !== null && (
      <LazyDialog
        loader={addLoader}
        title={tb('title')}
        failed={t('lazy.failed')}
        onClose={() => {
          leaveDialog(null);
        }}
        props={{
          tenant,
          panel: adding,
          onClose: () => {
            leaveDialog(null);
          },
          onAdded: leaveDialog,
        }}
      />
    ),
  };
}
