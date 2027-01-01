/** A control that names an attribute and opens all there are, with a search: what the map tells apart by, or is named by (SRF-085). */
import { useMemo, useState, type JSX } from 'react';
import { DialogTrigger } from 'react-aria-components';
import { attributeText, type TraceAttribute, type TraceKeyAttribute } from '../../../api/traces';
import { findNames, marked } from '../../../explore/prom/names';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tm, type MapMessageId } from '../../../i18n/messages.tracesMap';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { Icon } from '../../../kit/Icon';
import { Popover } from '../../../kit/Popover';
import browse from '../../explore/browse/browse.module.css';
import { OneList } from '../../explore/browse/OneList';
import { Tray } from '../../explore/browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../../explore/browse/TrayList';
import { Marked, TrayRow, Waiting } from '../../explore/browse/TrayRow';
import { attributeWords } from '../one/words';
import styles from './MapPage.module.css';

export interface AttributeEntry {
  readonly attribute: TraceAttribute;
  readonly note?: string;
}
export interface AttributeGroup {
  readonly title: MapMessageId;
  readonly of: readonly AttributeEntry[];
}

/** The attributes there are, by where they stand and by name, but for those that `first` has. */
export function attributeGroups(
  first: AttributeGroup,
  tags: readonly TraceKeyAttribute[],
  scopes: readonly ('resource' | 'span')[],
  /** Another use of it: none with its key is offered. */
  taken: TraceAttribute | null,
): AttributeGroup[] {
  const isFree = (a: TraceAttribute): boolean =>
    taken === null || !('key' in taken) || !('key' in a) || a.key !== taken.key;
  const known = new Set(first.of.map((e) => attributeText(e.attribute)));
  const groups = scopes.map((scope): AttributeGroup => ({
    title: scope === 'resource' ? 'by.resource' : 'by.span',
    of: tags
      .filter((t) => t.scope === scope && !known.has(attributeText(t)))
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((attribute) => ({ attribute })),
  }));
  return [first, ...groups]
    .map((g) => ({ ...g, of: g.of.filter((e) => isFree(e.attribute)) }))
    .filter((g) => g.of.length > 0);
}

type Item = TrayItem &
  (
    | { readonly what: 'heading'; readonly text: string }
    | { readonly what: 'attribute'; readonly entry: AttributeEntry; readonly name: string }
    | { readonly what: 'auto'; readonly name: string }
  );

export function AttributeMenu(p: {
  readonly title: string;
  /** The button's name, with what is chosen. */
  readonly label: string;
  readonly words: string;
  readonly groups: readonly AttributeGroup[];
  readonly isReading: boolean;
  /** Why some are missing. */
  readonly failed: string | null;
  readonly chosen: TraceAttribute | null;
  readonly onOpen: () => void;
  readonly onChoose: (a: TraceAttribute) => void;
  /** Back to what the rule chooses; null: it does now. */
  readonly onAuto: (() => void) | null;
}): JSX.Element {
  const [isOpen, setOpen] = useState(false);
  return (
    <DialogTrigger
      isOpen={isOpen}
      onOpenChange={(to) => {
        setOpen(to);
        if (to) p.onOpen();
      }}
    >
      <Button variant="ghost" className={cx(styles['by'])} aria-label={p.label}>
        <b>{p.words}</b>
        <Icon name="chevron-down" className={cx(styles['smallIcon'])} />
      </Button>
      <Popover placement="bottom start">
        <Dialog aria-label={p.title} className={cx(styles['byBox'])}>
          <OneList>
            <Choices
              {...p}
              onDone={() => {
                setOpen(false);
              }}
            />
          </OneList>
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

function Choices(
  p: Parameters<typeof AttributeMenu>[0] & { readonly onDone: () => void },
): JSX.Element {
  const { groups, chosen } = p;
  const h = usePhone() ? 38 : 28;
  const [words, setWords] = useState('');
  const canAuto = p.onAuto !== null;
  const items = useMemo<readonly Item[]>(() => {
    const auto: Item[] =
      canAuto && words === ''
        ? [{ key: ' auto', height: h, what: 'auto', name: tm('by.auto') }]
        : [];
    const of = groups.flatMap((g): Item[] => {
      const found = findNames(
        g.of.map((entry) => ({ entry, name: attributeWords(entry.attribute) })),
        words,
      ).map(({ entry, name }): Item => ({
        key: `${g.title} ${attributeText(entry.attribute)}`,
        height: h,
        what: 'attribute',
        entry,
        name,
      }));
      const heading: Item = {
        key: ` ${g.title}`,
        height: h,
        still: true,
        what: 'heading',
        text: tm(g.title),
      };
      return found.length === 0 ? [] : [heading, ...found];
    });
    return [...auto, ...of];
  }, [groups, words, h, canAuto]);
  const choose = (x: Item | undefined): void => {
    if (x === undefined || x.what === 'heading') return;
    p.onDone();
    if (x.what === 'auto') p.onAuto?.();
    else p.onChoose(x.entry.attribute);
  };
  const row = (x: Item, tab: Tab): JSX.Element =>
    x.what === 'heading' ? (
      <div role="gridcell" className={cx(browse['heading'])}>
        {x.text}
      </div>
    ) : (
      <TrayRow
        tab={tab}
        state={
          x.what === 'attribute' &&
          chosen !== null &&
          attributeText(x.entry.attribute) === attributeText(chosen)
            ? 'hand'
            : undefined
        }
        label={
          x.what === 'attribute' && x.entry.note !== undefined
            ? `${x.name}, ${x.entry.note}`
            : x.name
        }
        tip={undefined}
        onPress={() => {
          choose(x);
        }}
      >
        <span className={cx(browse['name'])} data-tip={x.name} data-tip-cut="">
          <Marked pieces={marked(x.name, words)} />
        </span>
        {x.what === 'attribute' && x.entry.note !== undefined && (
          <span className={cx(browse['number'])}>{x.entry.note}</span>
        )}
      </TrayRow>
    );
  const n = groups.reduce((all, g) => all + g.of.length, 0);
  return (
    <Tray
      kind="label"
      title={<span>{p.title}</span>}
      name={p.title}
      count={p.isReading ? null : count(n)}
      search={{
        value: words,
        onChange: setWords,
        label: tm('by.find'),
        placeholder: tm('by.find.short'),
        isDisabled: false,
        onEnter: () => {
          choose(items.find((x) => x.what === 'attribute'));
        },
      }}
    >
      <TrayList
        id="label"
        label={p.title}
        pinned={[]}
        items={items}
        row={row}
        onKey={() => false}
        about={words}
        empty={p.isReading ? <Waiting /> : <p className={cx(browse['state'])}>{tm('by.none')}</p>}
      />
      {p.failed !== null && <p className={cx(browse['state'])}>{p.failed}</p>}
    </Tray>
  );
}
