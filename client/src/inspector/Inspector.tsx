/**
 * The Inspector sheet (T25-003, T25-008, T25-011, T25-013, T25-015, T25 §4.8; plan #192 §4.4, plan
 * #234 Part 4 §4.2): a floating translucent sheet over the content column that never reflows it.
 * Its sections are fixed, in order: header, value, details, labels, members (if any), pivots, query
 * and actions. The sheet zooms open from the pressed log row or chart point (#282, `zoom`) over
 * `motion.zoom-open`; a new view (`viewKey`: a new target, a push or a pop) crossfades its content
 * over 150 ms (the outgoing layer is inert); a close shrinks back into the origin while it is on
 * screen, else fades, over `motion.zoom-close` (200 ms). Under reduced motion nothing animates, and every change is instant. With a
 * navigation stack the header shows "Back to ‹previous›" and the path. It collapses to a 40 px tab.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { useNavigate } from 'react-router';
import { formatClockMs } from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { Icon, type IconName } from '../kit/Icon';
import { placeZoom, zoomRect, type ZoomOrigin } from '../kit/zoomOrigin';
import type { LogLevel } from '../data/logFrame';
import { useTimeZone } from '../state/timeZone';
import type { FieldSource } from '../editor/lang/logql/edit';
import { useLineActions } from '../logs/lineActions';
import { LEVEL_GLYPH, LEVEL_NAME } from '../logs/levels';
import { StateEncoding } from '../theme/stateEncoding';
import { labelHue, labelKind, type InspectorAccent, type LabelKind } from './accent';
import { AlertsSection } from './AlertsSection';
import accentStyles from './accent.module.css';
import styles from './Inspector.module.css';
import {
  membersView,
  NO_MEMBERS_STATE,
  pressFewer,
  pressMore,
  type MemberFacts,
  type MemberList,
  type MembersState,
  type MemberSection,
} from './members';
import type { InspectorAction, InspectorModel, NavView, Pivot } from './types';
import { reducedMotion } from '../theme/motion';

/** The crossfade and the close (T25 §4.4): `motion.fast`. */
const FADE_MS = 150;
/** The close (#282): `motion.zoom-close`. */
const CLOSE_MS = 200;
/** The time a double-click may take (the platforms' default), and how far its clicks may lie apart. */
const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_PX = 8;

/**
 * The click that opens or expands the sheet may be the first of a double-click on the chart, and the
 * sheet then lies under the pointer: until the double-click's time is over or the pointer has left
 * `press`, `el` takes no pointer (`data-opening`), so the second click reaches the chart, which
 * zooms out (INT §4.1; #847). Returns its early end.
 */
function passDoubleClick(el: HTMLElement, press: { x: number; y: number } | null): () => void {
  let at = press;
  const onMove = (e: PointerEvent): void => {
    at ??= { x: e.clientX, y: e.clientY };
    if (Math.hypot(e.clientX - at.x, e.clientY - at.y) > DOUBLE_CLICK_PX) end();
  };
  const id = setTimeout(() => {
    end();
  }, DOUBLE_CLICK_MS);
  const end = (): void => {
    clearTimeout(id);
    document.removeEventListener('pointermove', onMove, true);
    el.removeAttribute('data-opening');
  };
  el.setAttribute('data-opening', '');
  document.addEventListener('pointermove', onMove, true);
  return end;
}

/** "Couldn't copy" shows this long (T25-015). */
const COPY_FAILED_MS = 4_000;
/** Why Create alert was refused shows this long (#527 §4.1). */
const REFUSAL_MS = 4_000;

export interface InspectorProps {
  readonly ref?: Ref<HTMLElement | null>;
  readonly model: InspectorModel | null;
  /**
   * The tenant: when it changes, every layer goes at once (no close fade, no outgoing layer), so
   * nothing of the last tenant shows (T25 §8).
   */
  readonly scope: string;
  /** +1 per inspect. */
  readonly seq: number;
  /** The open request's zoom origin (#282); null: the sheet fades. */
  readonly zoom: ZoomOrigin | null;
  /**
   * The shown view's identity (T25 §4.8): it keys the content and the layers, and a change within
   * one `seq` (a push or a pop) focuses the heading.
   */
  readonly viewKey: string;
  /** The `seq` of a keyboard open, whose heading takes focus; null otherwise. */
  readonly focusHeading: number | null;
  /** The navigation stack's titles and pop; null at the root. */
  readonly nav: InspectorNav | null;
  /** A member entry's view to push (`next(i)`); stale pushes are dropped by the host. */
  readonly onEntry: (view: NavView) => void;
  readonly collapsed: boolean;
  readonly onToggleCollapsed: () => void;
  readonly onClose: () => void;
  readonly onEditQuery: () => void;
  readonly resolveMembers: (panelId: string, runId: string) => MemberList | null;
  /** The inspected board panel, whose linked rules the Alerts section lists (#526); else null. */
  readonly panelId?: string | null;
  /**
   * Create alert (#527 §3.4, T25-015): opens the alert of the shown target, or returns why it
   * cannot (shown under the chip for 4 s). Absent: the action's reason says it is unavailable.
   */
  readonly onCreateAlert?: () => string | null;
}

/** The path of the open request's views (T25 §4.8). */
export interface InspectorNav {
  /** The root's heading, then each pushed view's title: `nav.length + 1` entries. */
  readonly titles: readonly string[];
  /** Back to depth `to` (`pop {to}`). */
  readonly onPop: (to: number) => void;
}

interface Layer {
  readonly key: string;
  readonly model: InspectorModel;
}

interface Layers {
  readonly scope: string;
  readonly current: Layer | null;
  readonly leaving: Layer | null;
  readonly closing: boolean;
}

const noLayers = (scope: string): Layers => ({
  scope,
  current: null,
  leaving: null,
  closing: false,
});

type Highlight = typeof import('./highlight');
let highlight: Highlight | null = null;
let highlightLoad: Promise<Highlight | null> | null = null;

/**
 * The highlighters, loaded on the first open (their own small chunk, so the shared route chunk stays
 * within its budget): null until then, and the query and line show as plain text. A failed load
 * keeps them plain; the next open retries.
 */
function useHighlight(): Highlight | null {
  const [m, setM] = useState(highlight);
  useEffect(() => {
    if (m !== null) return;
    let live = true;
    highlightLoad ??= import('./highlight').then(
      (x) => (highlight = x),
      () => {
        highlightLoad = null;
        return null;
      },
    );
    void highlightLoad.then((x) => {
      if (live && x !== null) setM(x);
    });
    return () => {
      live = false;
    };
  }, [m]);
  return m;
}

/** The section titles' icons (owner decision 2026-12-01). */
type SectionId = 'details' | 'labels' | 'members' | 'pivots' | 'query' | 'actions';
const SECTION_ICON: Readonly<Record<SectionId, IconName>> = {
  details: 'list',
  labels: 'tags',
  members: 'list-tree',
  pivots: 'compass',
  query: 'code',
  actions: 'zap',
};

/** The well-known label keys' icons (owner decision 2026-12-01). */
const LABEL_ICON: Readonly<Record<LabelKind, IconName>> = {
  namespace: 'layers',
  pod: 'hexagon',
  service: 'network',
  cluster: 'boxes',
  instance: 'server',
  job: 'briefcase',
  container: 'box',
};

const ACTION_ICON: Readonly<Record<InspectorAction['id'], IconName>> = {
  pin: 'pin',
  alert: 'bell',
  ai: 'sparkles',
};

/** `series-1`…`series-8` as a class that sets `--hue`. */
const hueClass = (i: number): string | undefined => accentStyles[`hue${String((i % 8) + 1)}`];

/** The layer's accent classes: `--ins-accent` (fills, bands, glows) and `--ins-ink` (chips, icons). */
function accentClass(a: InspectorAccent): string | undefined {
  switch (a.kind) {
    case 'level':
      return accentStyles[`level-${a.level}`];
    case 'state':
      return cx(accentStyles['stateAccent'], StateEncoding[a.state].className);
    case 'series':
      return accentStyles[`s${String((a.index % 8) + 1)}`];
    case 'none':
      return undefined;
  }
}

const PIVOT_ICON: Readonly<Record<Pivot['id'], IconName>> = {
  explore: 'chart-line',
  logs: 'scroll-text',
  traces: 'git-branch',
  profiles: 'flame',
  entity: 'box',
  labelFilter: 'filter',
};

/** The layers to show for `model` and `key`, from the last ones (a render-time state update). */
function nextLayers(l: Layers, model: InspectorModel | null, key: string, scope: string): Layers {
  if (l.scope !== scope) {
    return model === null
      ? noLayers(scope)
      : { scope, current: { key, model }, leaving: null, closing: false };
  }
  if (model === null) {
    if (l.current === null || l.closing) return l;
    return reducedMotion()
      ? noLayers(scope)
      : { scope, current: l.current, leaving: null, closing: true };
  }
  if (l.current === null || l.closing) {
    return { scope, current: { key, model }, leaving: null, closing: false };
  }
  if (l.current.key !== key) {
    // A third view drops the older outgoing layer at once: at most two layers.
    return {
      scope,
      current: { key, model },
      leaving: reducedMotion() ? null : l.current,
      closing: false,
    };
  }
  return l.current.model === model ? l : { ...l, current: { key, model } };
}

export function Inspector({
  ref,
  model,
  scope,
  seq,
  zoom,
  viewKey,
  focusHeading,
  nav,
  onEntry,
  collapsed,
  onToggleCollapsed,
  onClose,
  onEditQuery,
  resolveMembers,
  panelId = null,
  onCreateAlert,
}: InspectorProps) {
  const [layers, setLayers] = useState<Layers>(() => noLayers(scope));
  const next = nextLayers(layers, model, viewKey, scope);
  if (next !== layers) setLayers(next);
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const collapseRef = useRef<HTMLButtonElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  /** Focus was inside the sheet when it collapsed or expanded: it moves to the other button. */
  const toggled = useRef(false);
  const leaving = next.leaving;
  const closing = next.closing;

  // The outgoing layer goes after its fade (or at its `transitionend`); a close unmounts after its own.
  useEffect(() => {
    if (leaving === null) return;
    const id = setTimeout(() => {
      setLayers((l) => (l.leaving === leaving ? { ...l, leaving: null } : l));
    }, FADE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [leaving]);
  useEffect(() => {
    if (!closing) return;
    const id = setTimeout(() => {
      setLayers((l) => (l.closing ? noLayers(l.scope) : l));
    }, CLOSE_MS);
    return () => {
      clearTimeout(id);
    };
  }, [closing]);

  // The zoom (#282): an open starts from the request's origin; a close ends in the last open's
  // origin while it is on screen, else it fades (no `data-zoom-close`).
  const sheetRef = useRef<HTMLElement | null>(null);
  const setSheet = useCallback(
    (el: HTMLElement | null) => {
      sheetRef.current = el;
      if (typeof ref === 'function') ref(el);
      else if (ref !== undefined && ref !== null) ref.current = el;
    },
    [ref],
  );
  const lastZoom = useRef<ZoomOrigin | null>(null);
  useLayoutEffect(() => {
    if (zoom !== null) lastZoom.current = zoom;
  }, [zoom]);
  const sheetOpen = next.current !== null && !closing;
  useLayoutEffect(() => {
    const el = sheetRef.current;
    if (el === null) return;
    if (sheetOpen) {
      placeZoom(el, zoomRect(zoom));
      el.removeAttribute('data-zoom-close');
      return;
    }
    if (closing) {
      if (placeZoom(el, zoomRect(lastZoom.current))) el.setAttribute('data-zoom-close', '');
      else el.removeAttribute('data-zoom-close');
    }
    // The open's origin is read once per open, not per new target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheetOpen, closing]);

  // A pointer's inspect that opens the sheet, or expands it from its tab, lets a double-click through.
  // Not the Expand button (the same `seq`), nor a new target in an expanded sheet.
  const endWait = useRef<(() => void) | null>(null);
  const was = useRef({ expanded: false, seq });
  useLayoutEffect(() => {
    const { expanded, seq: lastSeq } = was.current;
    was.current = { expanded: sheetOpen && !collapsed, seq };
    const el = sheetRef.current;
    if (!sheetOpen || el === null) {
      endWait.current?.();
      return;
    }
    if (collapsed || expanded || lastSeq === seq || focusHeading !== null) return;
    endWait.current?.();
    endWait.current = passDoubleClick(el, zoom?.point ?? null);
  }, [sheetOpen, collapsed, seq, focusHeading, zoom]);
  useEffect(
    () => () => {
      endWait.current?.();
    },
    [],
  );

  // A keyboard open focuses the heading, also from the collapsed tab (T25-008).
  useLayoutEffect(() => {
    if (focusHeading !== null) headingRef.current?.focus();
  }, [focusHeading]);

  // A push or a pop (a new view of the same request) focuses the new heading, whatever the open's
  // source (T25-008, T25 §4.8).
  const shown = useRef<{ seq: number; viewKey: string } | null>(null);
  const open = model !== null;
  useLayoutEffect(() => {
    const last = shown.current;
    shown.current = open ? { seq, viewKey } : null;
    if (last !== null && open && last.seq === seq && last.viewKey !== viewKey) {
      headingRef.current?.focus();
    }
  }, [open, seq, viewKey]);

  useLayoutEffect(() => {
    if (!toggled.current) return;
    toggled.current = false;
    (collapsed ? expandRef : collapseRef).current?.focus();
  }, [collapsed]);

  const current = next.current;
  if (current === null) return null;
  const toggle = (): void => {
    const aside = (expandRef.current ?? collapseRef.current)?.closest('aside');
    toggled.current = aside?.contains(document.activeElement) === true;
    onToggleCollapsed();
  };

  return (
    <aside
      ref={setSheet}
      className={cx(styles['sheet'])}
      aria-labelledby={collapsed ? undefined : headingId}
      aria-label={collapsed ? current.model.heading : undefined}
      data-inspector=""
      data-collapsed={collapsed ? '' : undefined}
      data-closing={closing ? '' : undefined}
      aria-hidden={closing ? true : undefined}
      inert={closing}
    >
      {collapsed ? (
        <button
          ref={expandRef}
          type="button"
          className={cx(styles['iconButton'], styles['tab'])}
          aria-label={t('inspector.expand')}
          onClick={toggle}
        >
          <Icon name="panel-right-open" />
        </button>
      ) : (
        <>
          <div className={cx(styles['body'])}>
            {leaving !== null && (
              <Content
                key={leaving.key}
                model={leaving.model}
                leaving
                onEntry={onEntry}
                onDone={() => {
                  setLayers((l) => (l.leaving === leaving ? { ...l, leaving: null } : l));
                }}
              />
            )}
            <Content
              key={current.key}
              model={current.model}
              leaving={false}
              headingId={headingId}
              headingRef={headingRef}
              onEditQuery={onEditQuery}
              resolveMembers={resolveMembers}
              panelId={panelId}
              {...(onCreateAlert === undefined ? {} : { onCreateAlert })}
              nav={nav}
              onEntry={onEntry}
              chrome={
                <div className={cx(styles['chrome'])}>
                  <button
                    ref={collapseRef}
                    type="button"
                    className={cx(styles['iconButton'])}
                    aria-label={t('inspector.collapse')}
                    onClick={toggle}
                  >
                    <Icon name="panel-right-close" />
                  </button>
                  <button
                    type="button"
                    className={cx(styles['iconButton'])}
                    aria-label={t('inspector.close')}
                    onClick={onClose}
                  >
                    <Icon name="x" />
                  </button>
                </div>
              }
            />
          </div>
        </>
      )}
    </aside>
  );
}

interface ContentProps {
  readonly model: InspectorModel;
  readonly leaving: boolean;
  readonly headingId?: string;
  readonly headingRef?: Ref<HTMLHeadingElement>;
  readonly onEditQuery?: () => void;
  readonly resolveMembers?: (panelId: string, runId: string) => MemberList | null;
  /** The path of the current layer; a leaving layer shows none. */
  readonly nav?: InspectorNav | null;
  readonly onEntry?: (view: NavView) => void;
  readonly onDone?: () => void;
  /** The collapse and close buttons, after the heading in the tab order (T25-008). */
  readonly chrome?: ReactNode;
  /** The inspected board panel (#526): its Alerts section; a leaving layer shows none. */
  readonly panelId?: string | null;
  /** Create alert (#527); a leaving layer has none. */
  readonly onCreateAlert?: () => string | null;
}

/** One layer of the sheet's body: every section of one target. */
function Content({
  model: m,
  leaving,
  headingId,
  headingRef,
  onEditQuery,
  resolveMembers,
  nav,
  onEntry,
  onDone,
  chrome,
  panelId = null,
  onCreateAlert,
}: ContentProps) {
  const logLine = m.primaryKind === 'line';
  const [copyFailed, setCopyFailed] = useState(false);
  const failTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (failTimer.current !== null) clearTimeout(failTimer.current);
    },
    [],
  );
  const copy = (text: string): void => {
    const failed = (): void => {
      setCopyFailed(true);
      if (failTimer.current !== null) clearTimeout(failTimer.current);
      failTimer.current = setTimeout(() => {
        failTimer.current = null;
        setCopyFailed(false);
      }, COPY_FAILED_MS);
    };
    // On the gesture only (T08-021, T25-015); no clipboard is a refusal too.
    try {
      navigator.clipboard.writeText(text).catch(failed);
    } catch {
      failed();
    }
  };
  return (
    <div
      className={cx(styles['layer'], accentClass(m.accent))}
      data-inspector-content=""
      data-accent={m.accent.kind}
      data-leaving={leaving ? '' : undefined}
      inert={leaving}
      aria-hidden={leaving ? true : undefined}
      onTransitionEnd={(e) => {
        if (leaving && e.target === e.currentTarget) onDone?.();
      }}
    >
      <header className={cx(styles['section'], styles['header'])} data-section="header">
        {nav !== undefined && nav !== null && <NavBar nav={nav} />}
        <h2
          id={headingId}
          ref={headingRef}
          tabIndex={-1}
          className={cx(styles['title'])}
          title={m.heading}
        >
          {m.accent.kind === 'series' && (
            <span className={cx(styles['swatch'])} aria-hidden="true" />
          )}
          {m.heading}
        </h2>
        <AccentMeta model={m} />
        {chrome}
      </header>
      <ValueSection model={m} onCopy={copy} copyFailed={copyFailed} />
      <section className={cx(styles['section'])} data-section="details">
        <SectionTitle id="details">{t('inspector.section.details')}</SectionTitle>
        <dl className={cx(styles['facts'])}>
          {m.facts.map((f) => (
            <div key={f.label} className={cx(styles['row'])} data-fact="">
              <dt>{f.label}</dt>
              <dd>{f.value}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className={cx(styles['section'])} data-section="labels">
        <SectionTitle id="labels">{t('inspector.section.labels')}</SectionTitle>
        <LabelList labels={m.labels} source={logLine ? 'label' : null} />
        {m.extraLabels.map((x) => (
          <div key={x.title} className={cx(styles['extra'])}>
            <h4 className={cx(styles['sectionTitle'])}>
              {x.title === 'Metadata'
                ? t('inspector.section.metadata')
                : t('inspector.section.parsed')}
            </h4>
            <LabelList
              labels={x.labels}
              source={!logLine ? null : x.title === 'Metadata' ? 'metadata' : 'query'}
            />
          </div>
        ))}
      </section>
      {m.members !== null && (
        <MembersSection
          members={m.members}
          resolve={resolveMembers ?? (() => null)}
          onEntry={onEntry ?? null}
        />
      )}
      <PivotsSection pivots={m.pivots} />
      <section className={cx(styles['section'])} data-section="query">
        <SectionTitle id="query">
          {t('inspector.section.query')}
          {m.query !== null && <span className={cx(styles['lang'])}>{m.query.lang}</span>}
        </SectionTitle>
        {m.query === null ? (
          <p className={cx(styles['empty'])}>{t('inspector.noQuery')}</p>
        ) : (
          <div className={cx(styles['query'])}>
            <QueryText text={m.query.text} />
            <button
              type="button"
              className={cx(styles['iconButton'], styles['small'])}
              aria-label={t('inspector.copyQuery')}
              onClick={() => {
                if (m.query !== null) copy(m.query.text);
              }}
            >
              <Icon name="copy" />
            </button>
            <button
              type="button"
              className={cx(styles['iconButton'], styles['small'])}
              aria-label={t('inspector.editQuery')}
              onClick={onEditQuery}
            >
              <Icon name="pencil" />
            </button>
          </div>
        )}
      </section>
      {!leaving && <AlertsSection panelId={panelId} />}
      <ActionsSection model={m} {...(onCreateAlert === undefined ? {} : { onCreateAlert })} />
    </div>
  );
}

function ValueSection({
  model: m,
  onCopy,
  copyFailed,
}: {
  model: InspectorModel;
  onCopy: (text: string) => void;
  copyFailed: boolean;
}) {
  // `2.84 s`: the number large, its unit small and muted (T25 §4.4).
  const { aside } = m;
  const split =
    aside !== undefined
      ? [m.primary, m.primary.slice(0, -aside.length - 1), aside]
      : m.primaryKind === 'value' && m.primary !== t('inspector.noValue')
        ? /^(.*\S) (\S+)$/.exec(m.primary)
        : null;
  const state = m.primaryState === null ? null : StateEncoding[m.primaryState];
  return (
    <section className={cx(styles['section'])} data-section="value">
      <div className={cx(styles['valueRow'])}>
        {m.primaryKind === 'line' ? (
          <LogLine
            text={m.primary}
            level={m.accent.kind === 'level' ? m.accent.level : null}
            query={m.query?.lang === 'LogQL' ? m.query.text : null}
          />
        ) : (
          <p
            className={cx(styles['value'], state?.className)}
            data-inspector-value=""
            data-state={m.primaryState ?? undefined}
          >
            {state !== null && (
              <span className={cx(styles['glyph'])} aria-hidden="true">
                {state.glyph}
              </span>
            )}
            {split === null ? (
              m.primary
            ) : (
              <>
                {split[1]}
                <span className={cx(styles['unit'])}> {split[2]}</span>
              </>
            )}
          </p>
        )}
        <button
          type="button"
          className={cx(styles['iconButton'], styles['small'])}
          aria-label={t('inspector.copyValue')}
          onClick={() => {
            onCopy(m.copyValue);
          }}
        >
          <Icon name="copy" />
        </button>
      </div>
      <p className={cx(styles['copyFailed'])} role="status">
        {copyFailed ? t('inspector.copyFailed') : ''}
      </p>
    </section>
  );
}

/**
 * A log line (owner decision 2026-12-01): a code card with the level's tint and left rule, the
 * words the query's line filters matched and the level's own words marked (bold, the level's
 * colour). A tab stop only when it overflows its 120 px and scrolls (WCAG 2.1.1).
 */
function LogLine({
  text,
  level,
  query,
}: {
  text: string;
  level: LogLevel | null;
  query: string | null;
}) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    if (el.scrollHeight > el.clientHeight) el.tabIndex = 0;
    else el.removeAttribute('tabindex');
  }, [text]);
  const hl = useHighlight();
  const runs =
    hl === null
      ? [{ text, marked: false }]
      : hl.markLine(text, level, query === null ? [] : hl.lineFilterTerms(query));
  return (
    <div className={cx(styles['lineCard'])}>
      <pre ref={ref} className={cx(styles['line'])} data-inspector-value="">
        {runs.map((r, i) =>
          r.marked ? (
            <mark key={i} className={cx(styles['mark'])}>
              {r.text}
            </mark>
          ) : (
            r.text
          ),
        )}
      </pre>
    </div>
  );
}

/** A section's title (owner decision 2026-12-01): a small icon in the context accent. */
function SectionTitle({ id, children }: { id: SectionId; children: ReactNode }) {
  return (
    <h3 className={cx(styles['sectionTitle'])}>
      <Icon name={SECTION_ICON[id]} className={cx(styles['sectionIcon'])} />
      {children}
    </h3>
  );
}

/**
 * The header's meta line: the level or state chip (solid, with its glyph and name, so the colour is
 * never the only channel) and the time.
 */
function AccentMeta({ model: m }: { model: InspectorModel }) {
  const a = m.accent;
  const chip =
    a.kind === 'level' ? (
      <span className={cx(styles['accentChip'])} data-accent-chip="">
        <span className={cx(styles['chipGlyph'])}>{t(LEVEL_GLYPH[a.level])}</span>
        {t(LEVEL_NAME[a.level])}
      </span>
    ) : a.kind === 'state' ? (
      <span className={cx(styles['accentChip'])} data-accent-chip="">
        <span aria-hidden="true">{StateEncoding[a.state].glyph}</span>
        {t(StateEncoding[a.state].label)}
      </span>
    ) : null;
  if (chip === null && m.subheading === '') return null;
  return (
    <div className={cx(styles['meta'])}>
      {chip}
      {m.subheading !== '' && <p className={cx(styles['subheading'])}>{m.subheading}</p>}
    </div>
  );
}

/** The query (owner decision 2026-12-01): label names, values, regexes, operators and functions in the editor's colours. */
function QueryText({ text }: { text: string }) {
  const hl = useHighlight();
  const tokens = hl === null ? [{ kind: 'text' as const, text }] : hl.highlightQuery(text);
  return (
    <code className={cx(styles['queryText'])} title={text}>
      {tokens.map((tok, i) =>
        tok.kind === 'text' ? (
          tok.text
        ) : (
          <span key={i} className={cx(styles[`tok-${tok.kind}`])}>
            {tok.text}
          </span>
        ),
      )}
    </code>
  );
}

function LabelList({
  labels,
  source,
}: {
  labels: readonly (readonly [string, string])[];
  /** Of a log line: where a query finds them, to filter by; else null, and the page says whether a series’ filter. */
  source: FieldSource | null;
}) {
  const actions = useLineActions();
  const from = source ?? (actions?.ofSeries === true ? 'label' : null);
  if (labels.length === 0) {
    return <p className={cx(styles['empty'])}>{t('inspector.noLabels')}</p>;
  }
  return (
    <dl className={cx(styles['labels'])}>
      {labels.map(([k, v]) => {
        const kind = labelKind(k);
        return (
          <div key={k} className={cx(styles['row'])}>
            <dt className={cx(hueClass(labelHue(k)))} title={k}>
              {kind === null ? (
                <span className={cx(styles['keyDot'])} aria-hidden="true" />
              ) : (
                <Icon name={LABEL_ICON[kind]} className={cx(styles['keyIcon'])} />
              )}
              <span className={cx(styles['keyName'])}>{k}</span>
            </dt>
            <dd>
              {v}
              {actions !== null && from !== null && v !== '' && !k.startsWith('__') && (
                <actions.Buttons
                  field={k}
                  value={v}
                  onPick={(not) => {
                    actions.filter({ name: k, source: from, parsers: [] }, v, not);
                  }}
                />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/**
 * "Back to ‹previous›" and the path of titles (T25 §4.8): every title but the last is a pop to its
 * depth; the last is the shown view.
 */
function NavBar({ nav }: { nav: InspectorNav }) {
  const { titles, onPop } = nav;
  const depth = titles.length - 1;
  const previous = titles[depth - 1] ?? '';
  return (
    <div className={cx(styles['navBar'])} data-inspector-nav="">
      <button
        type="button"
        className={cx(styles['textButton'], styles['back'])}
        onClick={() => {
          onPop(depth - 1);
        }}
      >
        <span aria-hidden="true" className={cx(styles['backGlyph'])}>
          ‹
        </span>
        {t('inspector.back', { title: previous })}
      </button>
      <nav aria-label={t('inspector.path')}>
        <ol className={cx(styles['path'])}>
          {titles.map((title, i) => (
            <li key={`${String(i)}:${title}`} className={cx(styles['crumb'])}>
              {i < depth ? (
                <button
                  type="button"
                  className={cx(styles['crumbButton'])}
                  title={title}
                  onClick={() => {
                    onPop(i);
                  }}
                >
                  {title}
                </button>
              ) : (
                <span aria-current="location" className={cx(styles['crumbHere'])} title={title}>
                  {title}
                </span>
              )}
            </li>
          ))}
        </ol>
      </nav>
    </div>
  );
}

function memberText(f: MemberFacts, tz: string): string {
  return `${formatClockMs(f.fromMs, tz)} – ${formatClockMs(f.toMs, tz)} ${f.text}`;
}

function MembersSection({
  members,
  resolve,
  onEntry,
}: {
  members: MemberSection;
  resolve: (panelId: string, runId: string) => MemberList | null;
  onEntry: ((view: NavView) => void) | null;
}) {
  const tz = useTimeZone();
  const [s, setS] = useState<MembersState>(NO_MEMBERS_STATE);
  const v = membersView(members, s);
  const nextOf = members.next;
  // With `next`, every text entry, shown or expanded, opens its view (T25-011); runs stay plain.
  const push =
    nextOf === null || onEntry === null
      ? null
      : (i: number): void => {
          const view = nextOf(i);
          if (view !== null) onEntry(view);
        };
  const list = (
    which: 'texts' | 'runs',
    title: string,
    items: readonly string[],
    more: number | null,
    fewer: boolean,
  ) => (
    <div className={cx(styles['members'])}>
      <h4 className={cx(styles['sectionTitle'])}>{title}</h4>
      <ul className={cx(styles['memberList'])} data-open={fewer ? '' : undefined}>
        {items.map((x, i) => (
          <li key={`${String(i)}:${x}`}>
            {which === 'texts' && push !== null ? (
              <button
                type="button"
                className={cx(styles['entry'])}
                title={x}
                onClick={() => {
                  push(i);
                }}
              >
                {x}
              </button>
            ) : (
              x
            )}
          </li>
        ))}
      </ul>
      {more !== null && (
        <button
          type="button"
          className={cx(styles['textButton'])}
          onClick={() => {
            setS((x) => pressMore(members, x, which, resolve));
          }}
        >
          {t('inspector.members.more', { n: more })}
        </button>
      )}
      {fewer && (
        <button
          type="button"
          className={cx(styles['textButton'])}
          onClick={() => {
            setS((x) => pressFewer(x, which));
          }}
        >
          {t('inspector.members.fewer')}
        </button>
      )}
    </div>
  );
  return (
    <section className={cx(styles['section'])} data-section="members">
      <SectionTitle id="members">{t('inspector.section.members')}</SectionTitle>
      {list('texts', t('inspector.members.texts'), v.texts.items, v.texts.more, v.texts.fewer)}
      {v.runs !== null &&
        list(
          'runs',
          t('inspector.members.runs'),
          v.runs.items.map((f) => memberText(f, tz)),
          v.runs.more,
          v.runs.fewer,
        )}
      {v.stale && <p className={cx(styles['note'])}>{t('inspector.members.stale')}</p>}
    </section>
  );
}

function PivotsSection({ pivots }: { pivots: readonly Pivot[] }) {
  const navigate = useNavigate();
  const base = useId();
  const reasonId = (p: Pivot): string => `${base}-${p.id}`;
  const onClick = (e: MouseEvent<HTMLAnchorElement>, href: string): void => {
    // ⌘/Ctrl or another button: the browser's own new tab (INT-036 interim).
    if (e.metaKey || e.ctrlKey || e.button !== 0) return;
    e.preventDefault();
    void navigate(href);
  };
  const enabled = pivots.filter((p) => p.href !== null && p.filter === undefined);
  // The Label filter chips (#193) wrap as one group under one Context line: they carry the same.
  const pairs = pivots.filter((p) => p.href !== null && p.filter !== undefined);
  const disabled = pivots.filter((p) => p.href === null);
  const chip = (p: Pivot) => (
    <a
      key={p.label}
      href={p.href ?? undefined}
      className={cx(
        styles['chip'],
        p.filter === undefined
          ? styles['tonal']
          : cx(styles['pairChip'], hueClass(labelHue(p.filter.key))),
      )}
      data-pivot={p.id}
      aria-label={
        p.filter === undefined ? undefined : t('inspector.pivot.labelFilterName', { pair: p.label })
      }
      onClick={(e) => {
        if (p.href !== null) onClick(e, p.href);
      }}
    >
      <Icon name={PIVOT_ICON[p.id]} />
      {p.filter === undefined ? (
        p.label
      ) : (
        <span className={cx(styles['pair'])}>
          <span className={cx(styles['pairKey'])}>{p.filter.key}=</span>
          {p.filter.value}
        </span>
      )}
      <Icon name="arrow-up-right" className={cx(styles['out'])} />
    </a>
  );
  const contextLines = (p: Pivot) =>
    p.context.map((line) => (
      <p key={line} className={cx(styles['context'])}>
        {line}
      </p>
    ));
  const firstPair = pairs[0];
  return (
    <section className={cx(styles['section'])} data-section="pivots">
      <SectionTitle id="pivots">{t('inspector.section.pivots')}</SectionTitle>
      {enabled.map((p) => (
        <div key={p.id} className={cx(styles['pivot'])}>
          {chip(p)}
          {contextLines(p)}
        </div>
      ))}
      {firstPair !== undefined && (
        <div className={cx(styles['pivot'])} data-pivot-group="labelFilter">
          <p className={cx(styles['groupLabel'])}>{t('inspector.pivot.labelFilter')}</p>
          <div className={cx(styles['chips'])}>{pairs.map(chip)}</div>
          {contextLines(firstPair)}
        </div>
      )}
      {disabled.length > 0 && (
        <div className={cx(styles['chips'], styles['quiet'])}>
          {disabled.map((p) => (
            <span key={p.id} className={cx(styles['tipWrap'])}>
              <span
                role="link"
                aria-disabled="true"
                // A disabled pivot stays focusable, described by its reason (T25-008).
                tabIndex={0}
                aria-describedby={reasonId(p)}
                className={cx(styles['chip'], styles['chipDisabled'])}
                data-pivot={p.id}
              >
                <Icon name={PIVOT_ICON[p.id]} />
                {p.label}
                <Icon name="lock" className={cx(styles['lock'])} />
              </span>
              {/* The reason as a tooltip on hover and focus (owner decision 2026-12-01). */}
              <span id={reasonId(p)} className={cx(styles['tip'])}>
                {t('inspector.reasonLine', { label: p.label, reason: p.reason ?? '' })}
              </span>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

function ActionsSection({
  model: m,
  onCreateAlert,
}: {
  model: InspectorModel;
  onCreateAlert?: () => string | null;
}) {
  const base = useId();
  // Why Create alert was refused (#527 §4.1), shown under the chips for 4 s.
  const [refusal, setRefusal] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const press = (id: InspectorModel['actions'][number]['id']): void => {
    if (id !== 'alert' || onCreateAlert === undefined) return;
    const why = onCreateAlert();
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setRefusal(why);
    if (why === null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setRefusal(null);
    }, REFUSAL_MS);
  };
  return (
    <section className={cx(styles['section'])} data-section="actions">
      <SectionTitle id="actions">{t('inspector.section.actions')}</SectionTitle>
      <div className={cx(styles['chips'])}>
        {m.actions.map((a) => (
          <span key={a.id} className={cx(styles['tipWrap'])}>
            <button
              type="button"
              className={cx(styles['action'], a.reason === null ? styles['tonal'] : undefined)}
              aria-disabled={a.reason === null ? undefined : true}
              aria-describedby={a.reason === null ? undefined : `${base}-${a.id}`}
              data-action={a.id}
              onClick={
                a.reason === null
                  ? () => {
                      press(a.id);
                    }
                  : undefined
              }
            >
              <Icon name={ACTION_ICON[a.id]} />
              {a.label}
              {a.reason !== null && <Icon name="lock" className={cx(styles['lock'])} />}
            </button>
            {a.reason !== null && (
              <span id={`${base}-${a.id}`} className={cx(styles['tip'])}>
                {t('inspector.reasonLine', { label: a.label.replace(' ✦', ''), reason: a.reason })}
              </span>
            )}
          </span>
        ))}
      </div>
      <p className={cx(styles['copyFailed'])} role="status" data-action-refusal="">
        {refusal ?? ''}
      </p>
    </section>
  );
}
