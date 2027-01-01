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
import { count, tq, whyNot } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { tw } from '../../../i18n/messages.queryFrame';
import { cx } from '../../../kit/cx';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import styles from '../browse/browse.module.css';
import { ListCard, Note, type CardItem, type CardView } from '../browse/ListCard';
import { countWords, type ListNote } from '../browse/listWords';
import { LabelRow } from '../browse/rows';
import type { Tab } from '../browse/TrayList';
import { Marked, SmallButton, TrayRow } from '../browse/TrayRow';
import { atOf, type Browsing } from './browsing';
import { chosenLabels } from './chosen';
import { lentEdit, partOf } from './fields/LentLabels';

/** A label: of those in the list, or of those that the metric doesn't have; or one that another metric can lend. */
type Row =
  | { readonly what: 'label'; readonly l: LabelNumbers; readonly as: 'own' | 'dim' }
  | { readonly what: 'lent'; readonly lent: Lent };
type Item = CardItem<Row>;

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
  /** How the list goes on: that of `labels` before there is a metric, else of the others. */
  readonly view: CardView;
  /** Labels that another metric can lend. */
  readonly lent: readonly Lent[];
  /** How many `labels` there are, and all that there are when these are fewer. */
  readonly n: ListCount | null;
  readonly total: ListCount | null;
  /** That it isn't all. */
  readonly note: ListNote | null;
  readonly onSight: (labels: readonly string[]) => void;
  readonly failed: boolean;
  readonly onRetry: () => void;
}

export function LabelsTray(p: LabelsTrayProps): JSX.Element {
  const { b, own, hand, labels, others, nOthers, lent, onSight } = p;
  const [open, setOpen] = useState(false);
  const words = b.all === '' ? own : b.all;
  const groups = useMemo(() => groupsOf(b.reading.root), [b.reading]);
  const filters = useMemo(() => filtersOf(b.selectors), [b.selectors]);
  const isSearch = words.trim() !== '';
  const items = useMemo((): readonly Item[] => {
    const item = (l: LabelNumbers, as: 'own' | 'dim'): Item => ({
      ...{ key: l.name, is: 'row' },
      row: { what: 'label', l, as },
    });
    const heading = (key: string, text: string): Item => ({ key, is: 'heading', text });
    const offers = findNames(
      lent.map((l) => ({ name: l.label, lent: l })),
      words,
    );
    const isLent = new Set(offers.map((l) => l.name));
    const rest = findNames(others, words).filter((l) => !isLent.has(l.name));
    // One in the query always stands there, though nobody has listed it.
    const known = new Set([...(labels ?? []), ...others].map((l) => l.name));
    const asked = [...new Set([...filters.keys(), ...groups])].flatMap((name): LabelNumbers[] =>
      known.has(name) ? [] : [{ name, distinct: null }],
    );
    const mine = findNames([...asked, ...(labels ?? [])], words);
    const list: Item[] = mine.filter((l) => l.isUnsure !== true).map((l) => item(l, 'own'));
    const unsure = mine.filter((l) => l.isUnsure === true);
    if (unsure.length > 0) list.push(heading(' unsure', tw('list.unchecked')));
    list.push(...unsure.map((l) => item(l, 'own')));
    if (offers.length > 0) {
      list.push(heading(' lent', ts('lent.title')));
      list.push(
        ...offers.map((l): Item => ({
          ...{ key: ` lent ${l.name}`, is: 'row' },
          row: { what: 'lent', lent: l.lent },
        })),
      );
    }
    if (rest.length > 0) {
      const n = nOthers === null ? '' : countWords(nOthers);
      if (isSearch) list.push(heading(' heading', tq('labels.others.title')));
      else
        list.push({
          ...{ key: ' others', is: 'button' },
          text: open ? tq('labels.others.hide') : tq('labels.others', { n }),
          onPress: () => {
            setOpen(!open);
          },
        });
      if (isSearch || open) list.push(...rest.map((l) => item(l, 'dim')));
    }
    return list;
  }, [filters, groups, labels, others, nOthers, lent, words, isSearch, open]);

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

  const row = (x: Row, tab: Tab): JSX.Element => {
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
              aria-label={tw('label.group.name', { name: label })}
              onClick={() => {
                b.press(lentEdit(x.lent), { do: 'group', label, on: true });
              }}
            >
              {tw('label.group')}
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
    const { name } = x.l;
    const { distinct } = x.l;
    const is = x.l.isAtLeast === true ? 'at_least' : 'exact';
    const n =
      distinct !== null
        ? countWords({ n: distinct, is })
        : x.l.isMany === true
          ? tw('label.many')
          : '';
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
      <LabelRow
        {...{ tab, name, label, words, n }}
        asked={about}
        isHand={hand === name}
        isDim={x.as === 'dim'}
        onPress={() => {
          p.onHand(name);
        }}
        group={
          x.as === 'dim'
            ? null
            : {
                isOn: on,
                why: no === null ? null : whyNot(no),
                onPress: () => {
                  group(name);
                },
              }
        }
        other={
          splits
            ? {
                text: tq('labels.split'),
                tip: tq('labels.split.tip', { name }),
                onPress: () => {
                  b.press(apart);
                },
              }
            : null
        }
      />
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
  const first = items.find((x) => x.is === 'row');
  // The labels of a metric are all there, whatever is still looked for among the others.
  const isMetric = b.named.length > 0;
  const isOwn =
    isMetric && first?.is === 'row' && first.row.what === 'label' && first.row.as === 'own';
  const view: CardView = {
    ...p.view,
    ...(p.failed && labels === null
      ? { state: 'failed', retry: p.onRetry }
      : labels === null
        ? { state: 'reading', isAnswered: false }
        : isMetric && !isSearch
          ? { state: items.length === 0 ? 'none' : 'all', hasMore: false, total: null }
          : {}),
    ...(isOwn ? { isAnswered: true } : {}),
    more: !isMetric || open || isSearch ? p.view.more : nothing,
  };
  const n = p.n === null ? null : countWords(p.n);
  return (
    <ListCard
      kind="label"
      name={tq('labels')}
      count={
        labels === null || n === null
          ? null
          : p.total === null || p.total.n <= (p.n?.n ?? 0)
            ? n
            : tq('of', { n, all: countWords(p.total) })
      }
      search={{
        ...{ value: own, onChange: p.onOwn, all: b.all },
        ...{ label: tq('labels.find'), placeholder: tq('labels.short') },
      }}
      chosen={chosenLabels(b, { open: p.onHand, out: group })}
      view={view}
      items={items}
      row={row}
      onTake={(x) => {
        if (x.what === 'label') p.onHand(x.l.name);
      }}
      head={
        <>
          {sides}
          {p.failed && labels !== null && <Note text={tq('labels.failed')} onRetry={p.onRetry} />}
        </>
      }
      note={p.failed ? null : p.note}
      says={{
        none: tq('labels.none'),
        nothing: tq('labels.none'),
        failed: tq('labels.failed'),
        reading: tq('labels.reading'),
      }}
      onSight={(seen) => {
        onSight(seen.flatMap((x) => (x.what === 'label' ? [x.l.name] : [])));
      }}
      onKey={(x, key) => {
        if (x.what === 'lent') {
          if (key !== ' ' && key !== 'g') return false;
          b.press(lentEdit(x.lent), { do: 'group', label: x.lent.label, on: true });
          return true;
        }
        const { name } = x.l;
        if (x.as === 'dim') return false;
        if (key === ' ' || key === 'g') group(name);
        else if (key === 'p') p.onPattern(name);
        else if (key === 'Delete' && (filters.has(name) || groups.includes(name))) remove(name);
        else return false;
        return true;
      }}
    />
  );
}

const nothing = (): void => undefined;
