/** Attributes to choose from, grouped by where they stand, with a search: a card of the query pages (T09 §4.9). */
import { useMemo, useState, type JSX } from 'react';
import type { TraceKeyAttribute } from '../../../api/traces';
import { findNames, marked } from '../../../explore/prom/names';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { cx } from '../../../kit/cx';
import { fieldWords } from '../../../traces/query/chips';
import { fieldText, sameField, type Field } from '../../../traces/query/field';
import browse from '../../explore/browse/browse.module.css';
import { Tray } from '../../explore/browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../../explore/browse/TrayList';
import { Marked, TrayRow, Waiting } from '../../explore/browse/TrayRow';

export interface FieldEntry {
  readonly field: Field;
  /** Beside its name. */
  readonly note?: string;
}
export interface FieldGroup {
  readonly title: string;
  readonly fields: readonly FieldEntry[];
}

type Item = TrayItem &
  (
    | { readonly what: 'heading'; readonly text: string }
    | { readonly what: 'field'; readonly entry: FieldEntry; readonly name: string }
    /** Something that is chosen at once and has no values. */
    | { readonly what: 'own'; readonly name: string; readonly about: string }
  );

const SCOPES = ['resource', 'span', 'event', 'scope'] as const;

/** The attributes there are, by where they stand and by name. */
export const fieldGroups = (
  tags: readonly TraceKeyAttribute[],
  of: readonly (typeof SCOPES)[number][] = SCOPES,
): readonly FieldGroup[] =>
  of.flatMap((scope) => {
    const fields = tags
      .filter((t) => t.scope === scope)
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map((field) => ({ field }));
    return fields.length === 0 ? [] : [{ title: tf(`group.${scope}`), fields }];
  });

export function FieldTray(p: {
  readonly groups: readonly FieldGroup[];
  readonly isReading: boolean;
  readonly chosen: Field | null;
  readonly onChoose: (f: Field) => void;
  /** "First step of a request", which is a condition by itself; null: not offered. */
  readonly onFirst?: (() => void) | null;
}): JSX.Element {
  const { groups, onFirst = null } = p;
  const h = usePhone() ? 38 : 28;
  const [words, setWords] = useState('');
  const isFirst = onFirst !== null;
  const items = useMemo<readonly Item[]>(() => {
    const own = tf('fields.first');
    const about = tf('fields.first.about');
    const first =
      isFirst && findNames([{ name: own }], words).length > 0
        ? [{ key: ' first', height: h, what: 'own', name: own, about } as const]
        : [];
    const of = groups.flatMap((g) => {
      const found = findNames(
        g.fields.map((entry) => ({ entry, name: fieldWords(entry.field) })),
        words,
      ).map(({ entry, name }): Item => ({
        key: `${g.title} ${fieldText(entry.field) ?? name}`,
        height: h,
        what: 'field',
        entry,
        name,
      }));
      return found.length === 0
        ? []
        : [
            { key: ` ${g.title}`, height: h, still: true, what: 'heading', text: g.title } as const,
            ...found,
          ];
    });
    return [...first, ...of];
  }, [groups, words, h, isFirst]);

  const choose = (x: Item | undefined): void => {
    if (x?.what === 'field') p.onChoose(x.entry.field);
    else if (x?.what === 'own') onFirst?.();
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
          x.what === 'field' && p.chosen !== null && sameField(x.entry.field, p.chosen)
            ? 'hand'
            : undefined
        }
        label={
          x.what === 'field' && x.entry.note !== undefined ? `${x.name}, ${x.entry.note}` : x.name
        }
        tip={x.what === 'own' ? x.about : undefined}
        onPress={() => {
          choose(x);
        }}
      >
        <span className={cx(browse['name'])} data-tip={x.name} data-tip-cut="">
          <Marked pieces={marked(x.name, words)} />
        </span>
        {x.what === 'field' && x.entry.note !== undefined && (
          <span className={cx(browse['number'])}>{x.entry.note}</span>
        )}
      </TrayRow>
    );
  const n = groups.reduce((all, g) => all + g.fields.length, 0);
  return (
    <Tray
      kind="label"
      title={<span>{tf('fields.title')}</span>}
      name={tf('fields.title')}
      count={p.isReading ? null : count(n)}
      search={{
        value: words,
        onChange: setWords,
        label: tf('fields.find'),
        placeholder: tf('fields.find.short'),
        isDisabled: false,
        onEnter: () => {
          choose(items.find((x) => x.still !== true));
        },
      }}
    >
      <TrayList
        id="label"
        label={tf('fields.title')}
        pinned={[]}
        items={items}
        row={row}
        onKey={() => false}
        about={words}
        empty={
          p.isReading ? <Waiting /> : <p className={cx(browse['state'])}>{tf('fields.none')}</p>
        }
      />
    </Tray>
  );
}
