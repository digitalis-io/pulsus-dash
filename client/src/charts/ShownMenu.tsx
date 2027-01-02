/**
 * How many of a chart's series are shown (VIZ-153): one small menu for a board's panel and for the PromQL page. It says what
 * is shown, and of how many.
 */
import type { JSX } from 'react';
import { MenuTrigger, type Selection } from 'react-aria-components';
import type { RankStat } from '../boards/rank';
import { mostOf, SHOWN, type Shown } from '../boards/shown';
import { tp } from '../boards/t';
import { MAX_SERIES } from '../engine/canvas2d/limits';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { Menu, MenuItem, MenuSection } from '../kit/Menu';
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
  /** What the highest are the highest by; absent: their average. */
  readonly by?: RankStat | 'value';
  /** The most that the chart draws of all; absent: the limit of charts over time. */
  readonly room?: number;
  /** The kinds of choice that the chart has. */
  readonly choices?: readonly Shown[];
  /** The panel that it is about, where there are others. */
  readonly title?: string;
  /** What the query itself chooses, in words: what `all` is then. Empty or absent: it gives all there are. */
  readonly note?: string;
  /** By what that choice of the query is made, where that can be changed: in the same menu. */
  readonly ranks?: {
    readonly title: string;
    readonly value: string;
    readonly options: readonly { readonly id: string; readonly label: string }[];
    readonly onChange: (id: string) => void;
  };
  readonly onChange: (v: Shown) => void;
}

const COUNT = new Intl.NumberFormat('en-GB');

/** "412", "at least 5,000", or "many" where the source gave no number beyond what it sent. */
export function shownNumber(p: Pick<ShownMenuProps, 'n' | 'drawn' | 'atLeast'>): string {
  const all = COUNT.format(p.n);
  if (p.atLeast !== true) return all;
  return p.n <= p.drawn ? tp('shown.many') : tp('shown.atLeast', { n: all });
}

type Said = Omit<ShownMenuProps, 'onChange' | 'title' | 'choices' | 'note' | 'ranks'>;

/** "Top 50 of 412" and "by average"; "All 30", "500 of 1,200", "Range of 412" and nothing more. */
export function shownWords(p: Said): readonly [what: string, by: string] {
  const n = shownNumber(p);
  if (p.value === 'range') return [tp('shown.range', { n }), ''];
  const most = mostOf(p.value);
  const room = p.room ?? MAX_SERIES;
  // Fewer than were asked for are all there are.
  if (p.drawn >= p.n && p.atLeast !== true && p.n <= room) return [tp('shown.all', { n }), ''];
  if (most === null)
    return [tp('shown.first', { k: COUNT.format(Math.min(p.drawn, room)), n }), ''];
  return [
    tp(p.each === true ? 'shown.top.each' : 'shown.top', { k: most, n }),
    tp(`shown.by.${p.by ?? 'mean'}`),
  ];
}

export function ShownMenu(p: ShownMenuProps): JSX.Element {
  const { note = '', ranks } = p;
  const isOwn = note !== '' && p.value === 'all';
  const [what, by] = isOwn ? ['', note] : shownWords(p);
  // What is left of it where there is little room.
  const short = tp(`shown.item.${p.value}`);
  const words = [what, by].filter((x) => x !== '').join(' ');
  const name =
    p.title === undefined
      ? tp('shown.name', { words })
      : tp('shown.name.of', { words, title: p.title });
  const choice = {
    selectionMode: 'single',
    selectedKeys: [p.value],
    onSelectionChange: (keys: Selection) => {
      const v = SHOWN.find((x) => keys !== 'all' && keys.has(x));
      if (v !== undefined && v !== p.value) p.onChange(v);
    },
  } as const;
  const items = (p.choices ?? SHOWN).map((v) => (
    <MenuItem key={v} id={v}>
      {tp(v === 'all' && note !== '' ? 'shown.item.all.query' : `shown.item.${v}`)}
    </MenuItem>
  ));
  return (
    <MenuTrigger>
      <Button
        variant="ghost"
        className={cx(styles['menu'])}
        aria-label={name}
        data-shown-menu={p.value}
      >
        <Icon name="layers" className={cx(styles['sign'])} />
        {what !== '' && (
          <span className={cx(styles['words'])}>
            {what.startsWith(short) ? (
              <>
                {short}
                <span className={cx(styles['rest'])}>{what.slice(short.length)}</span>
              </>
            ) : (
              what
            )}
          </span>
        )}
        {by !== '' && (
          <span
            className={cx(styles[isOwn ? 'note' : 'by'])}
            {...(isOwn ? { title: note, 'data-rank-note': '' } : {})}
          >
            {by}
          </span>
        )}
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom end">
        {ranks === undefined ? (
          <Menu aria-label={tp('shown.title')} {...choice}>
            {items}
          </Menu>
        ) : (
          <Menu aria-label={tp('shown.title')}>
            <MenuSection title={tp('shown.title')} {...choice}>
              {items}
            </MenuSection>
            <MenuSection
              title={ranks.title}
              selectionMode="single"
              selectedKeys={[ranks.value]}
              onSelectionChange={(keys) => {
                const o = ranks.options.find((x) => keys !== 'all' && keys.has(x.id));
                if (o !== undefined && o.id !== ranks.value) ranks.onChange(o.id);
              }}
            >
              {ranks.options.map((o) => (
                <MenuItem key={o.id} id={o.id}>
                  {o.label}
                </MenuItem>
              ))}
            </MenuSection>
          </Menu>
        )}
      </Popover>
    </MenuTrigger>
  );
}
