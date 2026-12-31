/** What the pages and forms of silences have in common: a card, icons, and the tokens of a scope. */
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type JSX,
  type ReactNode,
  type RefObject,
} from 'react';
import { Button as AriaButton } from 'react-aria-components';
import type { SilenceRef, SilenceScope } from '../../../api/silences';
import { tokensOf, type Names, type Token } from '../../../alerts/silences/scope';
import { ts, type SilenceMessageId } from '../../../alerts/silences/t';
import { DAY_MIN, MIN } from '../../../alerts/silences/zoned';
import { cx } from '../../../kit/cx';
import styles from './parts.module.css';

export type Glyph =
  | 'bell'
  | 'bell-off'
  | 'board'
  | 'calendar'
  | 'check'
  | 'clock'
  | 'copy'
  | 'folder'
  | 'history'
  | 'info'
  | 'layers'
  | 'left'
  | 'message'
  | 'pencil'
  | 'plus'
  | 'repeat'
  | 'right'
  | 'search'
  | 'tag'
  | 'x';

export const Pic = ({ name }: { readonly name: Glyph }): JSX.Element => (
  <span className={cx(styles['pic'], styles[`pic-${name}`])} aria-hidden="true" />
);

export function Tray(p: {
  readonly icon: Glyph;
  readonly title: string;
  /** At the right end of the head. */
  readonly right?: ReactNode;
  readonly className?: string;
  /** Names the card for tests and style sheets. */
  readonly name?: string;
  readonly level?: 2 | 3;
  readonly children: ReactNode;
}): JSX.Element {
  const id = useId();
  const Title = p.level === 3 ? 'h3' : 'h2';
  return (
    <section
      className={cx(styles['tray'], p.className)}
      aria-labelledby={id}
      data-silence-card={p.name}
    >
      <header className={cx(styles['trayHead'])}>
        <Pic name={p.icon} />
        <Title id={id} className={cx(styles['trayTitle'])}>
          {p.title}
        </Title>
        {p.right !== undefined && <div className={cx(styles['trayRight'])}>{p.right}</div>}
      </header>
      {p.children}
    </section>
  );
}

type Vars = Readonly<Record<`--${string}`, number>>;
/** An element that stands where its numbers say: they are custom properties, as no style may be inline. */
export function Placed({
  at,
  ...rest
}: { readonly at: Vars } & HTMLAttributes<HTMLSpanElement>): JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    for (const [k, v] of Object.entries(at)) ref.current?.style.setProperty(k, String(v));
  }, [at]);
  return <span ref={ref} {...rest} />;
}

/** The value of a block that is a slider: the minutes until it starts, with room for the furthest start and one long begun. */
export function valueOf(start: number, now: number) {
  const value = Math.round((start - now) / MIN);
  return {
    'aria-valuenow': value,
    'aria-valuemin': Math.min(value, 0),
    'aria-valuemax': Math.max(value, 366 * DAY_MIN),
  };
}

/** The width of an element, `fallback` until it has one. */
export function useWidth(ref: RefObject<HTMLElement | null>, fallback: number): number {
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    const read = (): void => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => {
      o.disconnect();
    };
  }, [ref]);
  return width;
}

const TOKEN_PIC: Readonly<Record<Token['kind'], Glyph>> = {
  all: 'layers',
  alert: 'bell',
  rule: 'bell',
  folder: 'folder',
  board: 'board',
  label: 'tag',
};
/** So many values are named; the rest is a number, and all are in the title. */
const NAMED = 3;

function valuesOf(t: Token): readonly string[] {
  if (t.kind === 'all') return [ts('scope.all')];
  const gone = `scope.gone.${t.kind}`;
  return t.values.map((v) => v ?? ts(gone as SilenceMessageId));
}

export function Tokens(p: {
  readonly scope: SilenceScope;
  readonly refs: readonly SilenceRef[];
  readonly names: Names;
  /** Each can be taken out, and a condition turned. */
  readonly onRemove?: (at: Token['at']) => void;
  readonly onTurn?: (at: number) => void;
}): JSX.Element {
  const { onRemove, onTurn } = p;
  const tokens = tokensOf(p.scope, p.refs, p.names);
  return (
    <ul className={cx(styles['tokens'])}>
      {tokens.map((t, i) => {
        const values = valuesOf(t);
        const rest = values.length - NAMED;
        const op = t.op === undefined ? null : ts(`op.${t.op}`);
        const at = t.at;
        return (
          <li key={typeof at === 'number' ? `${String(at)} ${t.name ?? ''}` : at}>
            {/* An alert must fit all of them. */}
            {i > 0 && <span className={cx(styles['and'])}>{ts('scope.and')}</span>}
            <span
              className={cx(styles['token'])}
              data-token={t.kind}
              title={[t.name, op, values.join(', ')].filter(Boolean).join(' ')}
            >
              <Pic name={TOKEN_PIC[t.kind]} />
              <span className={cx(styles['tokenText'])}>
                {t.name !== undefined && <span className={cx(styles['tokenName'])}>{t.name}</span>}
                {op !== null &&
                  (onTurn !== undefined && typeof at === 'number' && t.op !== 'startsWith' ? (
                    <AriaButton
                      className={cx(styles['turn'])}
                      aria-label={ts('op.turn', {
                        label: t.name ?? '',
                        op,
                        other: ts(t.op === 'is' ? 'op.isNot' : 'op.is'),
                      })}
                      onPress={() => {
                        onTurn(at);
                      }}
                    >
                      {op}
                    </AriaButton>
                  ) : (
                    // "is" goes without saying where nothing can be turned.
                    (t.op !== 'is' || onTurn !== undefined) && (
                      <span className={cx(styles['op'])}>{op}</span>
                    )
                  ))}
                <span className={cx(styles['tokenValues'])}>
                  {values.slice(0, NAMED).join(', ')}
                  {rest > 0 && (
                    <span className={cx(styles['op'])}> {ts('scope.more', { n: rest })}</span>
                  )}
                </span>
              </span>
              {onRemove !== undefined && (
                <AriaButton
                  className={cx(styles['remove'])}
                  aria-label={ts('token.remove', { what: t.name ?? ts(`token.${t.kind}`) })}
                  onPress={() => {
                    onRemove(at);
                  }}
                >
                  <Pic name="x" />
                </AriaButton>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
