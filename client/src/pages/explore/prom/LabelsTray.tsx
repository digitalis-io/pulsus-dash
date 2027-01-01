/**
 * The labels (T09 §4.9): those filtered or grouped by on top, then those of the metric, or before there is one all of them.
 * A press takes a label in hand, and its values show beside it.
 */
import { useMemo, useState, type JSX } from 'react';
import type { ListCount } from '../../../api/lists';
import type { PromEdit } from '../../../editor/lang/promql/edit';
import { chosen, groupsOf, filtersOf } from '../../../explore/prom/asked';
import { carried } from '../../../explore/prom/carry';
import type { Lent } from '../../../explore/prom/lent';
import type { LabelNumbers } from '../../../explore/prom/lists';
import { findNames, marked } from '../../../explore/prom/names';
import { askedWords } from '../../../explore/prom/words';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tq, whyNot } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { cx } from '../../../kit/cx';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import styles from '../browse/browse.module.css';
import { countWords, type ListNote } from '../browse/listWords';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { Marked, SmallButton, TrayRow, Waiting } from '../browse/TrayRow';
import { useEnter } from '../browse/useEnter';
import { atOf, type Browsing } from './browsing';
import { lentEdit, partOf } from './fields/LentLabels';
import { Note, Retry } from './MetricsTray';

type Item = TrayItem &
  (
    | { readonly what: 'label'; readonly l: LabelNumbers; readonly as: 'own' | 'pinned' | 'dim' }
    | { readonly what: 'heading'; readonly text: string }
    | { readonly what: 'lent'; readonly lent: Lent }
    | { readonly what: 'others'; readonly n: string }
  );

export interface LabelsTrayProps {
  readonly b: Browsing;
  readonly own: string;
  readonly onOwn: (words: string) => void;
  readonly hand: string | null;
  readonly onHand: (label: string) => void;
  readonly onSide: (at: number | null) => void;
  /** Takes a label in hand with the form for its patterns. */
  readonly onPattern: (label: string) => void;
  /** The labels in the order to show them; null while they are read. */
  readonly labels: readonly LabelNumbers[] | null;
  /** They are those that stood there before, while the metric's own are read. */
  readonly kept: boolean;
  /** Labels that the metric doesn't have, as far as they are listed, and how many there are; null: nobody knows. */
  readonly others: readonly LabelNumbers[];
  readonly nOthers: ListCount | null;
  /** Further ones: of `labels` before there is a metric, else of the others. */
  readonly onMore: () => void;
  /** How many they are, as far as they aren't listed; null: nobody knows. */
  readonly nMore: number | null;
  /** Labels that another metric can lend. */
  readonly lent: readonly Lent[];
  /** How many `labels` there are, and all that there are when these are fewer. */
  readonly n: ListCount | null;
  readonly total: ListCount | null;
  /** That it isn't all. */
  readonly note: ListNote | null;
  /** They are still looked for. */
  readonly isLooking: boolean;
  readonly onSight: (labels: readonly string[]) => void;
  readonly failed: boolean;
  readonly onRetry: () => void;
}

const nameOf = (l: LabelNumbers) => l.name;

export function LabelsTray(p: LabelsTrayProps): JSX.Element {
  const { b, own, hand, labels, others, nOthers, lent, onSight } = p;
  const h = usePhone() ? 38 : 28;
  const [open, setOpen] = useState(false);
  const words = b.all === '' ? own : b.all;
  const groups = useMemo(() => groupsOf(b.reading.root), [b.reading]);
  const filters = useMemo(() => filtersOf(b.selectors), [b.selectors]);
  const { pinned, items } = useMemo(() => {
    const top = [...new Set([...filters.keys(), ...groups])];
    const known = new Map([...others, ...(labels ?? [])].map((l) => [l.name, l]));
    const item = (l: LabelNumbers, as: 'own' | 'pinned' | 'dim'): Item => ({
      key: l.name,
      height: as === 'pinned' ? h + 1 : h,
      what: 'label',
      l,
      as,
    });
    const mine = findNames(labels ?? [], words).filter((l) => !top.includes(l.name));
    const list: Item[] = mine.filter((l) => l.isUnsure !== true).map((l) => item(l, 'own'));
    const unsure = mine.filter((l) => l.isUnsure === true);
    const heading = (key: string, text: string): Item => ({
      ...{ key, height: h, still: true },
      ...{ what: 'heading', text },
    });
    if (unsure.length > 0) list.push(heading(' unsure', tq('list.unchecked')));
    list.push(...unsure.map((l) => item(l, 'own')));
    const offers = findNames(
      lent.map((l) => ({ name: l.label, lent: l })),
      words,
    ).filter((l) => !top.includes(l.name));
    if (offers.length > 0) {
      list.push(heading(' lent', ts('lent.title')));
      list.push(
        ...offers.map((l): Item => ({
          key: ` lent ${l.name}`,
          height: h,
          what: 'lent',
          lent: l.lent,
        })),
      );
    }
    const isLent = new Set(offers.map((l) => l.name));
    const rest = findNames(others, words).filter(
      (l) => !top.includes(l.name) && !isLent.has(l.name),
    );
    if (rest.length > 0) {
      const isSearch = words.trim() !== '';
      const n = nOthers === null ? '' : countWords(nOthers);
      if (!isSearch) list.push({ key: ' others', height: h, what: 'others', n });
      else list.push(heading(' heading', tq('labels.others.title')));
      if (isSearch || open) list.push(...rest.map((l) => item(l, 'dim')));
    }
    return {
      pinned: top.map((name) => item(known.get(name) ?? { name, distinct: null }, 'pinned')),
      items: list,
    };
  }, [filters, groups, labels, others, nOthers, lent, words, open, h]);

  const group = (label: string) => {
    const edit = (on: boolean) => carried([{ do: 'group', label, on, ...atOf(b.at) }]);
    b.toggle({
      key: `group ${String(b.at)} ${label}`,
      isOn: groups.includes(label),
      on: edit(true),
      off: edit(false),
      kept: p.kept && !filters.has(label) && !groups.includes(label),
    });
  };
  const remove = (label: string) => {
    // Whatever of it is still there when its turn comes.
    b.pressMade((r, to) => {
      const at = b.at === null ? null : to.side(b.at);
      if (b.at !== null && at === null) return null;
      const edits: PromEdit[] = [];
      if (groupsOf(r.root).includes(label))
        edits.push({ do: 'group', label, on: false, ...atOf(at) });
      if (filtersOf(chosen(r, at)).has(label)) edits.push({ do: 'clearLabel', label, ...atOf(at) });
      return edits.length === 0 ? null : edits;
    });
  };

  const row = (x: Item, tab: Tab): JSX.Element => {
    if (x.what === 'heading')
      return (
        <div role="gridcell" className={cx(styles['heading'])}>
          {x.text}
        </div>
      );
    if (x.what === 'lent') {
      const { label, from } = x.lent;
      const { metric } = from;
      const part = partOf(from);
      const numbers = { metric, rest: count(from.left - from.paired), all: count(from.left) };
      return (
        <TrayRow
          tab={tab}
          label={ts('lent.row', { label, metric }) + (part === null ? '' : `, ${part}`)}
          title={label}
          tip={ts(part === null ? 'lent.tip' : 'lent.tip.part', numbers)}
          onPress={() => {
            b.press(lentEdit(x.lent));
          }}
          tools={
            <SmallButton
              tab={tab}
              data-quiet=""
              aria-label={tq('labels.group.name', { name: label })}
              onClick={() => {
                b.press(lentEdit(x.lent), { do: 'group', label, on: true });
              }}
            >
              {tq('labels.group')}
            </SmallButton>
          }
        >
          <span className={cx(styles['name'])}>
            <Marked pieces={marked(label, words)} />
          </span>
          <span className={cx(styles['from'])}>{part ?? metric}</span>
        </TrayRow>
      );
    }
    if (x.what === 'others')
      return (
        <div role="gridcell" className={cx(styles['cell'])}>
          <button
            type="button"
            data-main=""
            tabIndex={tab}
            className={cx(styles['more'])}
            onClick={() => {
              setOpen(!open);
            }}
          >
            {open ? tq('labels.others.hide') : tq('labels.others', { n: x.n })}
          </button>
        </div>
      );
    const { name } = x.l;
    const { distinct } = x.l;
    const is = x.l.isAtLeast === true ? 'at_least' : 'exact';
    const n = distinct === null ? '' : countWords({ n: distinct, is });
    const asked = filters.get(name);
    const about = asked === undefined ? '' : askedWords(asked);
    const on = groups.includes(name);
    const edit = { do: 'group', label: name, on: true, ...atOf(b.at) } as const;
    const tried = on || x.as === 'dim' ? null : b.dry(`g ${name}`, edit);
    const no = tried?.ok === false ? tried.reason : null;
    const apart = { ...edit, oneForAll: true };
    const splits =
      (no === 'noLabel' || no === 'noCommonValue') && b.dry(`s ${name}`, apart)?.ok === true;
    const label =
      about !== ''
        ? tq('labels.filtered', { name, words: about })
        : distinct === null
          ? tq('labels.row.plain', { name })
          : distinct === 1
            ? tq('labels.row.one', { name })
            : tq('labels.row', { name, n });
    return (
      <TrayRow
        tab={tab}
        state={hand === name ? 'hand' : x.as === 'dim' ? 'dim' : undefined}
        label={label}
        ticked={hand === name}
        onPress={() => {
          p.onHand(name);
        }}
        tools={
          x.as === 'dim' ? undefined : (
            <>
              {splits ? (
                <SmallButton
                  tab={tab}
                  data-quiet=""
                  data-tip={tq('labels.split.tip', { name })}
                  onClick={() => {
                    b.press(apart);
                  }}
                >
                  {tq('labels.split')}
                </SmallButton>
              ) : (
                <SmallButton
                  tab={tab}
                  on={on}
                  data-quiet=""
                  aria-pressed={on}
                  aria-label={tq('labels.group.name', { name })}
                  aria-disabled={no !== null}
                  data-tip={no === null ? undefined : whyNot(no)}
                  onClick={() => {
                    group(name);
                  }}
                >
                  {tq('labels.group')}
                </SmallButton>
              )}
              {x.as === 'pinned' && (
                <SmallButton
                  icon="x"
                  tab={tab}
                  aria-label={tq('labels.remove', { name })}
                  onClick={() => {
                    remove(name);
                  }}
                />
              )}
            </>
          )
        }
      >
        <span className={cx(styles['name'])} data-tip={name} data-tip-cut="">
          <Marked pieces={marked(name, words)} />
        </span>
        {about === '' ? (
          <span className={cx(styles['number'])}>{n}</span>
        ) : (
          <span className={cx(styles['asked'])} data-tip={about} data-tip-cut="">
            {about}
          </span>
        )}
      </TrayRow>
    );
  };

  const { selectors } = b.reading;
  const sides = b.hasSides && (
    <div className={cx(styles['sides'])}>
      <SegmentedControl
        label={tq('labels.sides')}
        value={b.at === null ? 'all' : String(b.at)}
        options={[
          { id: 'all', label: tq('labels.both') },
          ...selectors.map((s, i) => ({
            id: String(i),
            label:
              selectors.length === 2 ? tq(i === 0 ? 'labels.left' : 'labels.right') : String(i + 1),
            ariaLabel: `${String(i + 1)}: ${s.metric ?? '{}'}`,
          })),
        ]}
        onChange={(id) => {
          p.onSide(id === 'all' ? null : Number(id));
        }}
      />
    </div>
  );
  const first = items.find((x) => x.what === 'label');
  // The labels of a metric are all there, whatever is still looked for among the others.
  const isOwn = b.named.length > 0 && first?.what === 'label' && first.as === 'own';
  const onEnter = useEnter(words, !p.isLooking || isOwn, () => {
    if (first?.what === 'label') p.onHand(first.l.name);
  });
  const n = p.n === null ? null : countWords(p.n);
  const empty = p.failed ? (
    <div className={cx(styles['state'])} role="status">
      <p>{tq('labels.failed')}</p>
      <Retry onPress={p.onRetry} />
    </div>
  ) : labels === null || (p.isLooking && items.length + pinned.length === 0) ? (
    <>
      <Waiting rows={6} />
      <p className={cx(styles['state'], styles['later'])} role="status">
        {tq('labels.reading')}
      </p>
    </>
  ) : pinned.length > 0 && words === '' ? null : (
    <p className={cx(styles['state'])}>{tq('labels.none')}</p>
  );
  return (
    <Tray
      kind="label"
      title={<span>{tq('labels')}</span>}
      name={tq('labels')}
      count={
        // Those from before, which stay until the metric's own are there, are none of its.
        labels === null || p.kept || n === null
          ? null
          : p.total === null || p.total.n <= (p.n?.n ?? 0)
            ? n
            : tq('of', { n, all: countWords(p.total) })
      }
      search={{
        value: own,
        onChange: p.onOwn,
        label: tq('labels.find'),
        placeholder: tq('labels.short'),
        isDisabled: b.all !== '',
        onEnter,
      }}
      above={
        <>
          {sides}
          {p.failed && labels !== null ? (
            <Note text={tq('labels.failed')} onRetry={p.onRetry} />
          ) : (
            p.note !== null && <Note {...p.note} />
          )}
        </>
      }
    >
      <TrayList
        id="label"
        label={tq('labels')}
        pinned={pinned}
        items={items}
        about={words}
        row={row}
        empty={empty}
        nMore={p.nMore}
        onMore={b.named.length === 0 || open || words !== '' ? p.onMore : undefined}
        onSight={(seen) => {
          onSight([...pinned, ...seen].flatMap((x) => (x.what === 'label' ? [nameOf(x.l)] : [])));
        }}
        onKey={(x, key) => {
          if (x.what === 'lent' && (key === ' ' || key === 'g')) {
            b.press(lentEdit(x.lent), { do: 'group', label: x.lent.label, on: true });
            return true;
          }
          if (x.what !== 'label' || x.as === 'dim') return false;
          if (key === ' ' || key === 'g') group(x.l.name);
          else if (key === 'p') p.onPattern(x.l.name);
          else if (key === 'Delete' && x.as === 'pinned') remove(x.l.name);
          else return false;
          return true;
        }}
      />
    </Tray>
  );
}
