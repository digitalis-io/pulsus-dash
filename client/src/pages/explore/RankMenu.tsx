/**
 * Which lines a top keeps on the PromQL page (SRF-079). The language chooses them anew at each moment, so far more than were
 * asked for would come and go; the server chooses one set over the whole range instead, and by what is said here. One small
 * menu says it and changes it. Where the server can't, nothing here would change the chart: then there are only words.
 */
import type { JSX } from 'react';
import { Focusable, MenuTrigger } from 'react-aria-components';
import { mayRank, RANK_BY, rankedKind, type PlannedRank, type RankBy } from '../../boards/rank';
import type { ShownMenuProps } from '../../charts/ShownMenu';
import type { PlannedTop } from '../../data/decode';
import { count, tq } from '../../i18n/messages.promPage';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { Tooltip } from '../../kit/Tooltip';
import styles from './Explore.module.css';
import own from './prom/PromPage.module.css';

export interface RankMenuProps {
  /** The kind of chart chosen. */
  readonly kind: string;
  /** The query that runs. */
  readonly text: string;
  readonly value: RankBy;
  /** What the server did; undefined when it wasn't asked, or hasn't answered. */
  readonly planned: PlannedRank | undefined;
  /** How the answer was cut to its highest series; undefined: it is whole. */
  readonly top?: PlannedTop | undefined;
  /** The menu of how many series show says how the answer was cut. */
  readonly isSaid?: boolean;
  readonly onChange: (by: RankBy) => void;
}

/** The most lines of a top that is chosen at each moment (the server's `MaxAtEach`). */
const MOST_AT_EACH = 500;

/** What is said of an answer that was cut (T07-043), in the words of a top that is written. */
const ofCut = (p: RankMenuProps, top: PlannedTop): RankMenuProps => ({
  ...p,
  value: top.by,
  planned:
    top.partial && top.asOfMs === undefined
      ? { applied: false, by: top.by, reason: 'too_many' }
      : { applied: true, op: 'topk', k: top.k, grouped: false, by: top.by },
});

function wordsOf(p: RankMenuProps): string {
  const { planned } = p;
  if (p.value === 'step') return tq('rank.moment');
  // Whether they are the highest or the lowest is known with the answer.
  if (planned?.applied !== true) return tq(`rank.by.${p.value}`);
  return tq(planned.op === 'topk' ? 'rank.highest' : 'rank.lowest', {
    k: count(planned.k),
    each: planned.grouped ? tq('rank.each') : '',
    by: tq(`rank.by.${planned.by}`),
  });
}

/**
 * Of a text that chooses a top itself: the words for it and what can be chosen, for the menu of how many series show; null:
 * there is none, or the server can't rank it.
 */
export function rankChoice(p: Omit<RankMenuProps, 'top' | 'isSaid'>): {
  readonly note: string;
  readonly ranks: NonNullable<ShownMenuProps['ranks']>;
} | null {
  if (!rankedKind(p.kind) || !mayRank(p.text)) return null;
  if (p.value !== 'step' && p.planned?.applied === false) return null;
  return {
    note: wordsOf(p),
    ranks: {
      title: tq('rank.title'),
      value: p.value,
      options: RANK_BY.map((by) => ({ id: by, label: tq(`rank.by.${by}`) })),
      onChange: (id) => {
        const by = RANK_BY.find((x) => x === id);
        if (by !== undefined) p.onChange(by);
      },
    },
  };
}

export function RankMenu(given: RankMenuProps): JSX.Element | null {
  const isOwn = rankedKind(given.kind) && mayRank(given.text);
  const { top } = given;
  if (!isOwn && top === undefined) return null;
  const many =
    top?.chosen === undefined
      ? ''
      : tq('rank.moment.most', {
          all: count(top.chosen),
          k: count(Math.min(top.chosen, MOST_AT_EACH)),
        });
  const p = isOwn || top === undefined ? given : ofCut(given, top);
  const { planned } = p;
  if (p.value !== 'step' && planned?.applied === false) {
    const why = [`${tq('rank.moment')}: ${tq(`rank.no.${planned.reason}`)}`, many]
      .filter((x) => x !== '')
      .join('. ');
    return (
      <Tooltip label={why} placement="bottom end" wide>
        <Focusable>
          <span
            role="note"
            // The reason shows by the keys too.
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            className={cx(styles['outcome'])}
            aria-label={why}
            data-rank-note=""
          >
            {tq('rank.moment')}
          </span>
        </Focusable>
      </Tooltip>
    );
  }
  const words = wordsOf(p);
  const isSaid = given.isSaid === true;
  if (!isOwn)
    return isSaid ? null : (
      <span className={cx(styles['outcome'])} data-rank-note="">
        {words}
      </span>
    );
  const menu = isSaid ? null : (
    <MenuTrigger>
      <Button
        variant="ghost"
        className={cx(own['kind'], own['rank'])}
        aria-label={tq('rank.name', { words })}
        data-rank-menu=""
      >
        <b>{words}</b>
        <Icon name="chevron-down" />
      </Button>
      <Popover placement="bottom end">
        <Menu
          aria-label={tq('rank.title')}
          selectionMode="single"
          selectedKeys={[p.value]}
          onAction={(id) => {
            const by = RANK_BY.find((x) => x === id);
            if (by !== undefined && by !== p.value) p.onChange(by);
          }}
        >
          {RANK_BY.map((by) => (
            <MenuItem key={by} id={by}>
              {tq(`rank.by.${by}`)}
            </MenuItem>
          ))}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
  return many === '' ? (
    menu
  ) : (
    <>
      {menu}
      <span className={cx(styles['outcome'])} data-rank-note="">
        {many}
      </span>
    </>
  );
}
