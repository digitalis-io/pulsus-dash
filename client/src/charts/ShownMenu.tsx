/**
 * How many of a chart's series are shown (VIZ-153): one small menu for a board's panel and for the PromQL page. It says what
 * is shown, and of how many.
 */
import type { JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { RankStat } from '../boards/rank';
import { mostOf, SHOWN, type Shown } from '../boards/shown';
import { tp } from '../boards/t';
import { MAX_SERIES } from '../engine/canvas2d/limits';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { Menu, MenuItem } from '../kit/Menu';
import { Popover } from '../kit/Popover';
import styles from './ShownMenu.module.css';

export interface ShownMenuProps {
  readonly value: Shown;
  /** How many series there are. */
  readonly n: number;
  /** How many of them are drawn. */
  readonly drawn: number;
  /** Each of several queries has a top of its own. */
  readonly each?: boolean;
  /** The source doesn't give all: there are at least `n`. */
  readonly atLeast?: boolean;
  readonly by?: RankStat;
  /** The kinds of choice that the chart has. */
  readonly choices?: readonly Shown[];
  /** The panel that it is about, where there are others. */
  readonly title?: string;
  readonly onChange: (v: Shown) => void;
}

const COUNT = new Intl.NumberFormat('en-GB');

type Said = Omit<ShownMenuProps, 'onChange' | 'title' | 'choices'>;

/** "Top 50 of 412" and "by average"; "All 30", "500 of 1,200", "Range of 412" and nothing more. */
export function shownWords(p: Said): readonly [what: string, by: string] {
  const all = COUNT.format(p.n);
  const n =
    p.atLeast !== true
      ? all
      : // The source gave no number beyond what it sent.
        p.n <= p.drawn
        ? tp('shown.many')
        : tp('shown.atLeast', { n: all });
  if (p.value === 'range') return [tp('shown.range', { n }), ''];
  const most = mostOf(p.value);
  // Fewer than were asked for are all there are.
  if (p.drawn >= p.n && p.atLeast !== true && p.n <= MAX_SERIES)
    return [tp('shown.all', { n }), ''];
  if (most === null)
    return [tp('shown.first', { k: COUNT.format(Math.min(p.drawn, MAX_SERIES)), n }), ''];
  return [
    tp(p.each === true ? 'shown.top.each' : 'shown.top', { k: most, n }),
    tp(`shown.by.${p.by ?? 'mean'}`),
  ];
}

export function ShownMenu(p: ShownMenuProps): JSX.Element {
  const [what, by] = shownWords(p);
  const words = by === '' ? what : `${what} ${by}`;
  const name =
    p.title === undefined
      ? tp('shown.name', { words })
      : tp('shown.name.of', { words, title: p.title });
  return (
    <MenuTrigger>
      <Button
        variant="ghost"
        className={cx(styles['menu'])}
        aria-label={name}
        data-shown-menu={p.value}
      >
        <span className={cx(styles['words'])}>{what}</span>
        {by !== '' && <span className={cx(styles['by'])}>{by}</span>}
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom end">
        <Menu
          aria-label={tp('shown.title')}
          selectionMode="single"
          selectedKeys={[p.value]}
          onAction={(id) => {
            const v = SHOWN.find((x) => x === id);
            if (v !== undefined && v !== p.value) p.onChange(v);
          }}
        >
          {(p.choices ?? SHOWN).map((v) => (
            <MenuItem key={v} id={v}>
              {tp(`shown.item.${v}`)}
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
