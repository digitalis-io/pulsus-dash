/**
 * The rule editor's side cards (#528 §4.1, §4.2): Details (title, owner team, severity), Labels &
 * annotations, Notifications (where the alerts go, #764), Boards (the
 * rule's links, each compared with its panel's query, with Pin and Detach) and Rule as YAML (#672:
 * the saved head as its export document, with Copy).
 */
import { useQueries } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HUES } from '../../alerts/hues';
import { queryHash } from '../../alerts/links/hash';
import { ruleYamlDocument } from '../../alerts/ruleYaml';
import { linkStateTexts } from '../../alerts/links/text';
import { SEVERITIES, type Row, type RuleDraft } from '../../alerts/draft';
import { severityState } from '../../alerts/condition';
import type { AlertRuleSpec } from '../../alerts/spec';
import { ruleMeta, useBacktestFirings, type RuleMeta } from '../../alerts/notificationPreview';
import type { BacktestData } from '../../alerts/core/simulate';
import type { LiveSim } from '../board/backtestLive';
import type { AlertRule, Board, PreviewDraft } from '../../api/types';
import { chunkLoader } from '../../app/chunkLoader';
import { useApi } from '../../app/providers';
import { useChunk } from '../../app/useChunk';
import { allPanels } from '../../boards/editorState';
import { panelQueries } from '../../boards/panelQueries';
import { ta, type AlertsMessageId } from '../../alerts/t';
import { Button } from '../../kit/Button';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { LoadFailed } from '../../kit/LoadFailed';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { TextField } from '../../kit/TextField';
import { StateEncoding } from '../../theme/stateEncoding';
import { isDataPanel } from '../../widgets/spec';
import styles from './Alerts.module.css';
import type { NotificationPreviewDrawerProps } from './NotificationPreviewDrawer';
import { FormSection } from './shared/FormSection';
import { RuleDestination } from './RuleDestination';

/** A section of the editor. */
export function RuleCard(p: {
  readonly title: string;
  readonly hue: number;
  readonly target?: string;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <FormSection
      hue={p.hue}
      title={p.title}
      actions={p.aside}
      data-rule-card=""
      {...(p.target === undefined ? {} : { 'data-target': p.target })}
    >
      {p.children}
    </FormSection>
  );
}

type ErrorOf = (key: string) => string | null;

export function DetailsCard(p: {
  readonly draft: RuleDraft;
  readonly onChange: (patch: Partial<RuleDraft>) => void;
  readonly errorOf: ErrorOf;
  /**
   * While a create's outcome is unknown the title is read-only, so every retry posts the title
   * the recovery search looks for (review r4 R4-2).
   */
  readonly titleLocked?: boolean;
}): JSX.Element {
  const { draft, onChange } = p;
  const lockedNote = useId();
  return (
    <RuleCard hue={HUES.rules} title={ta('alerts.details.title')}>
      <div data-target="field:title" className={cx(styles['formRow'])}>
        <TextField
          label={ta('alerts.details.name')}
          value={draft.title}
          autoComplete="off"
          isReadOnly={p.titleLocked === true}
          {...(p.titleLocked === true ? { 'aria-describedby': lockedNote } : {})}
          onChange={(title) => {
            onChange({ title });
          }}
          error={p.errorOf('field:title')}
        />
        {p.titleLocked === true && (
          <p id={lockedNote} className={cx(styles['hint'])}>
            {ta('alerts.details.titleLocked')}
          </p>
        )}
      </div>
      <div data-target="field:ownerTeam" className={cx(styles['formRow'])}>
        <TextField
          label={ta('alerts.details.owner')}
          value={draft.ownerTeam}
          autoComplete="off"
          mono
          placeholder={ta('alerts.details.ownerHint')}
          onChange={(ownerTeam) => {
            onChange({ ownerTeam });
          }}
          error={p.errorOf('field:ownerTeam')}
        />
      </div>
      <div data-target="field:severity" className={cx(styles['severityField'], styles['formRow'])}>
        <span className={cx(styles['fieldLabel'])} aria-hidden="true">
          {ta('alerts.details.severity')}
        </span>
        <SegmentedControl
          label={ta('alerts.details.severity')}
          value={draft.severity}
          options={SEVERITIES.map((s) => {
            const e = StateEncoding[severityState(s)];
            return {
              id: s,
              label: s,
              glyph: (
                <span className={cx(styles['sevGlyph'], e.className)} aria-hidden="true">
                  {e.glyph}
                </span>
              ),
            };
          })}
          onChange={(severity) => {
            onChange({ severity });
          }}
        />
        {p.errorOf('field:severity') !== null && (
          <p className={cx(styles['cardError'])}>{p.errorOf('field:severity')}</p>
        )}
      </div>
    </RuleCard>
  );
}

const FIXED: Readonly<Record<string, AlertsMessageId>> = {
  summary: 'alerts.rows.summary',
  description: 'alerts.rows.description',
  runbook_url: 'alerts.rows.runbook_url',
};

function RowList(p: {
  readonly list: 'labels' | 'annotations';
  readonly rows: readonly Row[];
  readonly onRows: (rows: readonly Row[]) => void;
  readonly errorOf: ErrorOf;
}): JSX.Element {
  const labels = p.list === 'labels';
  const at = (i: number, r: Row): Row[] => p.rows.map((x, j) => (j === i ? r : x));
  return (
    <div className={cx(styles['rows'])} data-target={`rows:${p.list}`}>
      {p.rows.map((r, i) => {
        const n = i + 1;
        const target = `row:${p.list}:${String(i)}`;
        const error = p.errorOf(target);
        const fixed = r.fixed ? (FIXED[r.name] ?? 'alerts.rows.annotations') : undefined;
        if (fixed !== undefined) {
          return (
            <div key={i} className={cx(styles['fixedRow'])} data-target={target}>
              <TextField
                label={ta(fixed)}
                value={r.value}
                autoComplete="off"
                onChange={(value) => {
                  p.onRows(at(i, { ...r, value }));
                }}
                error={error}
              />
            </div>
          );
        }
        return (
          <div key={i} className={cx(styles['pairRow'])}>
            <div data-target={target} className={cx(styles['pairName'])}>
              <TextField
                label={ta(labels ? 'alerts.rows.labelName' : 'alerts.rows.annotationName', { n })}
                value={r.name}
                mono
                autoComplete="off"
                onChange={(name) => {
                  p.onRows(at(i, { ...r, name }));
                }}
                error={error}
              />
            </div>
            <span className={cx(styles['pairEq'])} aria-hidden="true">
              =
            </span>
            <div className={cx(styles['pairValue'])}>
              <TextField
                label={ta(labels ? 'alerts.rows.labelValue' : 'alerts.rows.annotationValue', { n })}
                value={r.value}
                autoComplete="off"
                onChange={(value) => {
                  p.onRows(at(i, { ...r, value }));
                }}
              />
            </div>
            <IconButton
              icon="x"
              aria-label={ta(labels ? 'alerts.rows.removeLabel' : 'alerts.rows.removeAnnotation', {
                n,
              })}
              onPress={() => {
                p.onRows(p.rows.filter((_, j) => j !== i));
              }}
            />
          </div>
        );
      })}
      {p.errorOf(`rows:${p.list}`) !== null && (
        <p role="alert" className={cx(styles['cardError'])}>
          {p.errorOf(`rows:${p.list}`)}
        </p>
      )}
    </div>
  );
}

export function RowsCard(p: {
  readonly draft: RuleDraft;
  readonly onChange: (patch: Partial<RuleDraft>) => void;
  readonly errorOf: ErrorOf;
}): JSX.Element {
  const { draft, onChange } = p;
  return (
    <RuleCard hue={HUES.labels} title={ta('alerts.rows.title')}>
      <h3 className={cx(styles['subTitle'])}>{ta('alerts.rows.labels')}</h3>
      {draft.labels.length === 0 && (
        <p className={cx(styles['hint'])}>{ta('alerts.rows.noLabels')}</p>
      )}
      <RowList
        list="labels"
        rows={draft.labels}
        onRows={(labels) => {
          onChange({ labels });
        }}
        errorOf={p.errorOf}
      />
      <div className={cx(styles['rowActions'])}>
        <Button
          variant="ghost"
          onPress={() => {
            onChange({ labels: [...draft.labels, { name: '', value: '', fixed: false }] });
          }}
        >
          <Icon name="plus" />
          {ta('alerts.rows.addLabel')}
        </Button>
      </div>
      <h3 className={cx(styles['subTitle'])}>{ta('alerts.rows.annotations')}</h3>
      <RowList
        list="annotations"
        rows={draft.annotations}
        onRows={(annotations) => {
          onChange({ annotations });
        }}
        errorOf={p.errorOf}
      />
      <div className={cx(styles['rowActions'])}>
        <Button
          variant="ghost"
          onPress={() => {
            onChange({
              annotations: [...draft.annotations, { name: '', value: '', fixed: false }],
            });
          }}
        >
          <Icon name="plus" />
          {ta('alerts.rows.addAnnotation')}
        </Button>
      </div>
    </RuleCard>
  );
}

/** The notification preview drawer (#709), loaded on first open. */
export const previewDrawerLoader = chunkLoader(
  async () => (await import('./NotificationPreviewDrawer')).default,
);

/** The drawer; if it fails to load, a notice under its button, and the draft stays (#769). */
function LazyPreviewDrawer({
  at,
  ...p
}: NotificationPreviewDrawerProps & { readonly at: Element }): JSX.Element | null {
  const chunk = useChunk(previewDrawerLoader);
  if (chunk.kind === 'loading') return null;
  if (chunk.kind === 'failed') {
    return (
      <LoadFailed load={chunk} onClose={p.onClose}>
        {ta('alerts.notify.previewFailed')}
      </LoadFailed>
    );
  }
  const Drawer = chunk.value;
  // Over the whole page: in its section the sections after it would lie over it.
  return createPortal(<Drawer {...p} />, at);
}

/** What the notification preview reads of the editor (#709 §4.3). */
export interface NotificationPreviewInput {
  readonly head: AlertRule | null;
  readonly dirty: boolean;
  readonly draft: PreviewDraft | null;
  readonly meta: RuleMeta;
  readonly live: LiveSim | null;
  readonly data: BacktestData | null;
}

/** The Preview notification button and its drawer. */
function PreviewButton({ input }: { readonly input: NotificationPreviewInput }): JSX.Element {
  /** Where the drawer stands while it is open. */
  const [at, setAt] = useState<Element | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const firings = useBacktestFirings(input.live, input.data);
  return (
    <>
      <Button
        ref={opener}
        onPress={(e) => {
          setAt(e.target.closest('[data-rule-editor]') ?? document.body);
        }}
      >
        {ta('alerts.notify.preview')}
      </Button>
      {at !== null && (
        <LazyPreviewDrawer
          at={at}
          head={input.head}
          dirty={input.dirty}
          draft={input.draft}
          meta={input.meta}
          backtest={firings}
          onClose={() => {
            setAt(null);
            opener.current?.focus();
          }}
        />
      )}
    </>
  );
}

/**
 * Notifications (§4.2): whether the rule notifies, and where its alerts go (#764). With `preview`,
 * the Preview notification button (#709).
 */
export function NotificationsCard(p: {
  readonly draft: RuleDraft;
  /** The saved rule's; absent for a new one. */
  readonly uid: string | undefined;
  /** Its links open a new tab: a board's drawer holds the unsaved alert. */
  readonly newTab?: boolean;
  readonly onNotify: (on: boolean) => void;
  readonly preview?: NotificationPreviewInput;
}): JSX.Element {
  const { title, severity, labels, notify } = ruleMeta(p.draft);
  return (
    <RuleCard hue={HUES.routes} title={ta('alerts.notify.title')}>
      <Checkbox isSelected={notify} onChange={p.onNotify}>
        {ta('alerts.notify.on')}
      </Checkbox>
      {notify ? (
        <RuleDestination
          newTab={p.newTab === true}
          rule={{
            ...(p.uid === undefined ? {} : { uid: p.uid }),
            title,
            severity,
            labels: { ...labels },
          }}
        />
      ) : (
        <p className={cx(styles['notifyLine'])}>{ta('alerts.notify.off')}</p>
      )}
      {p.preview !== undefined && <PreviewButton input={p.preview} />}
    </RuleCard>
  );
}

/**
 * One link of the Boards card as shown: titles, the server's state (#674 §4.1: in sync, drifted or
 * unlinked) and, while the server has not checked it, the client's query comparison.
 */
interface LinkView {
  readonly board: string;
  readonly panel: string;
  readonly where: string;
  readonly compare: 'same' | 'different' | 'unverified';
  /** The server's state, null while unverified (or from a previous release). */
  readonly status: AlertRule['linkStatus'][number] | null;
}

function linkViews(
  spec: AlertRuleSpec | null,
  head: AlertRule | null,
  boards: readonly (Board | undefined)[],
): LinkView[] {
  return (spec?.links ?? []).map((l, i) => {
    const b = boards[i];
    const status = head?.linkStatus.find((s) => s.board === l.board && s.panel === l.panel);
    const boardTitle =
      b?.title ?? status?.boardTitle ?? ta('alerts.boards.missingBoard', { uid: l.board });
    let panelTitle = ta('alerts.boards.missingPanel', { id: l.panel });
    let compare: LinkView['compare'] = 'unverified';
    const found =
      b === undefined ? undefined : allPanels(b.spec).find((x) => x.panel.id === l.panel);
    if (spec !== null && found !== undefined && isDataPanel(found.panel)) {
      panelTitle = found.panel.title;
      try {
        const ph = queryHash(
          panelQueries(found.panel).map((q) => ({ ref: q.ref, lang: q.lang, text: q.text })),
          l.refs,
        );
        compare = ph === queryHash(spec.queries, l.refs) ? 'same' : 'different';
      } catch {
        compare = 'different';
      }
    }
    return {
      board: l.board,
      panel: l.panel,
      where: ta('alerts.boards.where', { board: boardTitle, panel: panelTitle }),
      compare,
      status: status === undefined || status.state === 'unverified' ? null : status,
    };
  });
}

export function BoardsCard(p: {
  readonly tenant: string;
  /** The saved rule's spec (links as stored), null for a new rule. */
  readonly spec: AlertRuleSpec | null;
  readonly head: AlertRule | null;
  /** Why Pin and Detach are unavailable (unsaved or dirty), or null. */
  readonly blocked: string | null;
  /** The rule is managed from its source (#672): Re-sync is disabled too. */
  readonly managed?: boolean;
  readonly busy: boolean;
  readonly onPin: () => void;
  readonly onDetach: (board: string, panel: string, where: string) => void;
  /** Opens the link's Compare or Re-sync dialog (#674 §4.4). */
  readonly onCompare: (board: string, panel: string, where: string) => void;
  readonly onResync: (board: string, panel: string, where: string) => void;
  /** One save that removes every link (ALR-101, §4.3). */
  readonly onDetachAll: () => void;
  readonly notice: ReactNode;
  readonly errorOf: ErrorOf;
}): JSX.Element {
  const api = useApi();
  const blockedId = useId();
  const links = p.spec?.links ?? [];
  const boards = useQueries({
    queries: links.map((l) => ({
      queryKey: ['board', p.tenant, l.board],
      queryFn: ({ signal }: { signal: AbortSignal }) => api.getBoard(p.tenant, l.board, signal),
      retry: false,
      staleTime: 30_000,
    })),
  });
  const views = linkViews(
    p.spec,
    p.head,
    boards.map((b) => b.data),
  );
  const disabled = p.blocked !== null || p.busy;
  const described = p.blocked === null ? {} : { 'aria-describedby': blockedId };
  return (
    <RuleCard hue={HUES.rules} title={ta('alerts.boards.title')} target="links">
      {views.length === 0 ? (
        <p className={cx(styles['hint'])}>
          <span className={cx(styles['noneWord'])}>{ta('alerts.boards.none')}</span>{' '}
          {ta('alerts.boards.noneHint')}
        </p>
      ) : (
        <ul className={cx(styles['linkList'])}>
          {views.map((v, i) => (
            <li
              key={`${v.board}/${v.panel}`}
              className={cx(styles['linkRow'])}
              data-link-row={String(i)}
              data-target={`link:${String(i)}`}
              tabIndex={-1}
            >
              <span className={cx(styles['linkWhere'])} title={v.where}>
                {v.where}
              </span>
              {v.status === null ? (
                <span className={cx(styles['linkCompare'])} data-compare={v.compare}>
                  {v.compare === 'same'
                    ? ta('alerts.boards.same')
                    : v.compare === 'different'
                      ? ta('alerts.boards.different')
                      : ta('alerts.boards.unverified')}
                </span>
              ) : (
                <span
                  className={cx(
                    styles['linkState'],
                    v.status.state === 'inSync' ? undefined : StateEncoding.degraded.className,
                  )}
                  data-link={v.status.state}
                >
                  {linkStateTexts(v.status).map((t) => (
                    <span key={t}>{t}</span>
                  ))}
                </span>
              )}
              <span className={cx(styles['linkButtons'])}>
                {v.status?.state === 'drifted' && (
                  <>
                    <Button
                      variant="ghost"
                      isDisabled={p.busy}
                      aria-label={`${ta('alerts.drift.compare')} · ${v.where}`}
                      onPress={() => {
                        p.onCompare(v.board, v.panel, v.where);
                      }}
                    >
                      {ta('alerts.drift.compare')}
                    </Button>
                    <Button
                      variant="ghost"
                      isDisabled={p.busy || p.managed === true}
                      {...(p.managed === true ? described : {})}
                      aria-label={`${ta('alerts.drift.resync')} · ${v.where}`}
                      onPress={() => {
                        p.onResync(v.board, v.panel, v.where);
                      }}
                    >
                      {ta('alerts.drift.resync')}
                    </Button>
                  </>
                )}
                <Button
                  variant="ghost"
                  isDisabled={disabled}
                  aria-label={ta('alerts.boards.detach', { where: v.where })}
                  {...described}
                  onPress={() => {
                    p.onDetach(v.board, v.panel, v.where);
                  }}
                >
                  {ta('alerts.boards.detachShort')}
                </Button>
              </span>
              {p.errorOf(`link:${String(i)}`) !== null && (
                <span className={cx(styles['cardError'])}>{p.errorOf(`link:${String(i)}`)}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {p.errorOf('links') !== null && (
        <p role="alert" className={cx(styles['cardError'])}>
          {p.errorOf('links')}
        </p>
      )}
      <div className={cx(styles['rowActions'])}>
        <Button isDisabled={disabled} onPress={p.onPin} {...described}>
          {ta('alerts.boards.pin')}
        </Button>
        {views.length > 0 && (
          <Button variant="ghost" isDisabled={disabled} onPress={p.onDetachAll} {...described}>
            {ta('alerts.boards.detachAll')}
          </Button>
        )}
        {p.blocked !== null && (
          <span id={blockedId} className={cx(styles['hint'])}>
            {p.blocked}
          </span>
        )}
      </div>
      {p.notice}
    </RuleCard>
  );
}

/** How long Copy reads Copied. */
const COPIED_MS = 2_000;

/**
 * Rule as YAML (#672 §4.3, ALR-103): the saved head (never the draft) as its canonical YAML
 * document, which equals that rule's document in an export, with Copy. A new rule has none yet.
 */
export function RuleYamlCard({ head }: { readonly head: AlertRule | null }): JSX.Element {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const id = window.setTimeout(() => {
      setCopied(false);
    }, COPIED_MS);
    return () => {
      window.clearTimeout(id);
    };
  }, [copied]);
  const text = head === null ? null : ruleYamlDocument(head.uid, head.folder ?? 'root', head.spec);
  return (
    <RuleCard
      hue={HUES.rules}
      title={ta('alerts.yaml.title')}
      aside={
        text === null ? undefined : (
          <Button
            variant="ghost"
            className={cx(styles['yamlCopy'])}
            onPress={() => {
              // Without a clipboard (an insecure context) or when refused, the text stays
              // selectable in the card; nothing else is to be done.
              Promise.resolve()
                .then(() => navigator.clipboard.writeText(text))
                .then(
                  () => {
                    setCopied(true);
                  },
                  () => undefined,
                );
            }}
          >
            <Icon name={copied ? 'check' : 'copy'} />
            {ta(copied ? 'alerts.yaml.copied' : 'alerts.yaml.copy')}
          </Button>
        )
      }
    >
      {text === null ? (
        <p className={cx(styles['hint'])}>{ta('alerts.yaml.unsaved')}</p>
      ) : (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- it scrolls
        <pre className={cx(styles['yamlBlock'])} tabIndex={0} data-rule-yaml="">
          {text}
        </pre>
      )}
    </RuleCard>
  );
}
