/**
 * A step with all that is known of it, in the Inspector's sheet over the page: how long, how much of it was its own, its
 * attributes, where it ran, its events and links, and one row of ways on.
 */
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { Link } from 'react-router';
import { count, to, type OneTraceMessageId } from '../../../i18n/messages.tracesOne';
import inspector from '../../../inspector/Inspector.module.css';
import accents from '../../../inspector/accent.module.css';
import { passDoubleClick } from '../../../inspector/passDoubleClick';
import { cx } from '../../../kit/cx';
import { Icon, type IconName } from '../../../kit/Icon';
import { lastZoomOrigin, placeZoom, zoomRect } from '../../../kit/zoomOrigin';
import { StateEncoding } from '../../../theme/stateEncoding';
import { hueOf, type Scene } from '../../../traces/draw/scene';
import { moment, took } from '../../../traces/draw/took';
import { idOf } from '../../../traces/read/columns';
import { FAILED, WAIT_BIT, type Pair, type SpanDetail } from '../../../traces/read/protocol';
import { seriesPalette } from '../../../styles/tokens';
import { CalledBy, hasCallers } from './CalledBy';
import { hue } from './hue';
import { StepActions } from './StepActions';
import { oddities } from './StepTip';
import type { Logs } from './useLogs';
import { attributeWords, ownWords, placeOfStep, stepName } from './words';
import styles from './OnePage.module.css';

const TRACE_ID = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i;
const STEP_ID = /^[0-9a-f]{16}$/i;

function Section(p: {
  readonly icon: IconName;
  readonly title: OneTraceMessageId;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <section className={cx(inspector['section'])}>
      <h3 className={cx(inspector['sectionTitle'])}>
        <Icon name={p.icon} className={cx(inspector['sectionIcon'])} />
        {to(p.title)}
      </h3>
      {p.children}
    </section>
  );
}

/** A name with places to break the line at: after the signs between its words. */
function broken(key: string): ReactNode {
  return key.split(/(?<=[._/-])/).map((part, k) => (
    <Fragment key={k}>
      {k > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}

function Pairs({ of }: { readonly of: readonly Pair[] }): JSX.Element {
  if (of.length === 0) return <p className={cx(inspector['empty'])}>{to('step.none')}</p>;
  return (
    <dl className={cx(inspector['labels'], styles['pairs'])}>
      {of.map(([key, value], j) => (
        <div key={j} className={cx(inspector['row'])}>
          <dt>{broken(key)}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function StepSheet(p: {
  readonly tenant: string;
  readonly scene: Scene;
  readonly i: number;
  readonly detail: SpanDetail | 'loading' | 'dropped';
  readonly usual: number | null;
  readonly logs: Logs;
  /** A press on the lanes opened it: the focus stays there, and a second click of a double-click reaches them. */
  readonly pressed: boolean;
  /** The lanes may make room for it: no second click comes any more. */
  readonly onSettled: () => void;
  /** Goes to a step that called it. */
  readonly onGo: (i: number) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const { scene, i, detail, usual, onSettled, onClose } = p;
  const { cols, facts } = scene;
  const sheet = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const [pressed] = useState(p.pressed);
  // It opens from what was pressed. Opened by the keys or a button it takes the focus, and gives it back.
  useLayoutEffect(() => {
    const el = sheet.current;
    if (el !== null) placeZoom(el, zoomRect(lastZoomOrigin()));
    const back = document.activeElement;
    let stop: (() => void) | null = null;
    if (pressed && el !== null) stop = passDoubleClick(el, null, onSettled);
    else {
      heading.current?.focus({ preventScroll: true });
      onSettled();
    }
    return () => {
      stop?.();
      const at = document.activeElement;
      if (at !== document.body && el?.contains(at) !== true) return;
      if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
    };
  }, [pressed, onSettled]);
  // What had the focus in here went with the last step.
  const shown = useRef(i);
  useLayoutEffect(() => {
    if (shown.current !== i && document.activeElement === document.body)
      heading.current?.focus({ preventScroll: true });
    shown.current = i;
  }, [i]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"], [role="menu"]') !== null) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const start = cols.start[i] ?? 0;
  const ns = (cols.end[i] ?? 0) - start;
  const held = facts.held[i] ?? 0;
  const colour = hueOf(facts, i);
  const place = placeOfStep(scene, i);
  // Nobody knows whether it was waited for, nor of any step above it that nobody did.
  const doubt = ((facts.waited[i] ?? 0) & (WAIT_BIT.doubt | WAIT_BIT.unheard)) === WAIT_BIT.doubt;
  const hidden = cols.hidden[i] ?? 0;
  const failed = cols.status[i] === FAILED;
  const known = typeof detail === 'object' ? detail : null;
  const row = (title: OneTraceMessageId, value: string): JSX.Element => (
    <div className={cx(inspector['row'])}>
      <dt>{to(title)}</dt>
      <dd>{value}</dd>
    </div>
  );
  const kind = `kind.${String(cols.kind[i] ?? 0)}` as OneTraceMessageId;
  const at = (x: number): string => moment(x, cols.length / 1000);
  return (
    <aside ref={sheet} className={cx(inspector['sheet'])} aria-labelledby={id} data-trace-step="">
      <div className={cx(inspector['body'])}>
        <div
          key={i}
          className={cx(
            inspector['layer'],
            accents[`s${String((colour % seriesPalette.dark.length) + 1)}`],
          )}
        >
          <header className={cx(inspector['section'], inspector['header'])}>
            <h2 id={id} ref={heading} tabIndex={-1} className={cx(inspector['title'])}>
              {stepName(scene, i)}
            </h2>
            {place !== null && (
              <p className={cx(inspector['meta'])}>
                <span className={cx(styles['swatch'], hue(colour))} aria-hidden="true" />
                {place}
                <span className={cx(inspector['subheading'])}>{attributeWords(facts.by)}</span>
              </p>
            )}
            <div className={cx(inspector['chrome'])}>
              <button
                type="button"
                className={cx(inspector['iconButton'])}
                aria-label={to('step.close')}
                onClick={onClose}
              >
                <Icon name="x" />
              </button>
            </div>
          </header>
          <section className={cx(inspector['section'], styles['numbers'])}>
            <div>
              <b>{took(ns)}</b>
              <small>
                {usual === null ? to('step.took') : `${to('step.usual')} ${took(usual)}`}
              </small>
            </div>
            <div>
              <b>{ownWords(facts.own[i])}</b>
              <small>{to('step.own')}</small>
            </div>
            {facts.path !== null && (
              <div>
                <b>{held === 0 && doubt ? to('unknown') : took(held)}</b>
                <small>{to('step.held')}</small>
              </div>
            )}
          </section>
          {failed && (
            <section
              className={cx(inspector['section'], styles['bad'], StateEncoding.failing.className)}
            >
              {to('step.error')}
              {known !== null && known.message !== '' && `: ${known.message}`}
            </section>
          )}
          {hasCallers(scene, i) && (
            <Section icon="git-branch" title="step.callers">
              <CalledBy scene={scene} i={i} onGo={p.onGo} />
            </Section>
          )}
          <Section icon="list" title="step.facts">
            <dl className={cx(inspector['facts'])}>
              {row('step.began', at(start))}
              {row('step.kind', to(kind))}
              {idOf(cols, i) !== '' && row('step.id', idOf(cols, i))}
            </dl>
            {[
              ...(cols.madeUp && i === 0 ? [to('step.made')] : []),
              ...(hidden === 0 && cols.cut === null
                ? []
                : [
                    `${to('step.own')}. ${
                      hidden > 0
                        ? to(hidden === 1 ? 'step.own.hidden.one' : 'step.own.hidden', {
                            n: count(hidden),
                          })
                        : to('step.own.cut')
                    }`,
                  ]),
              ...oddities(scene, i),
            ].map((o) => (
              <p key={o} className={cx(inspector['note'], styles['odd'])}>
                {o}.
              </p>
            ))}
          </Section>
          {known === null ? (
            <section className={cx(inspector['section'])}>
              <p className={cx(inspector['empty'])}>
                {to(detail === 'dropped' ? 'step.dropped' : 'step.loading')}
              </p>
            </section>
          ) : (
            <>
              <Section icon="tags" title="step.attrs">
                <Pairs of={known.attrs} />
              </Section>
              <Section icon="server" title="step.where">
                <Pairs of={known.resource} />
              </Section>
              {known.events.length > 0 && (
                <Section icon="history" title="step.events">
                  <ol className={cx(styles['events'])}>
                    {known.events.map((e, j) => (
                      <li key={j}>
                        <time>{e.at === null ? '' : at(e.at)}</time>
                        <div>
                          <b>{e.name}</b>
                          {e.attrs.map(([k, v], n) => (
                            <span key={n}>
                              <i>{k}</i> {v}
                            </span>
                          ))}
                        </div>
                      </li>
                    ))}
                  </ol>
                </Section>
              )}
              {known.links.length > 0 && (
                <Section icon="link" title="step.links">
                  <ul className={cx(styles['links'])}>
                    {known.links.map((l, j) => (
                      <li key={j}>
                        {/* Whoever wrote the trace wrote them: only an id leads somewhere. */}
                        {TRACE_ID.test(l.trace) && STEP_ID.test(l.step) ? (
                          <Link to={`/t/${p.tenant}/query/traceql/trace/${l.trace}?step=${l.step}`}>
                            {to('step.link', { id: l.trace })}
                          </Link>
                        ) : (
                          to('step.link', { id: l.trace })
                        )}
                      </li>
                    ))}
                  </ul>
                </Section>
              )}
            </>
          )}
          <Section icon="zap" title="step.actions">
            <div className={cx(styles['actions'])}>
              <StepActions logs={p.logs} />
            </div>
          </Section>
        </div>
      </div>
    </aside>
  );
}
