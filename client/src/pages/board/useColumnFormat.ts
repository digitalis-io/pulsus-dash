/**
 * The panel editor's two ways to a table column's own settings (#888 A3b; T28 §4.2, VIZ-140): its header's
 * menu in the preview, which stores a value at once, and "Name and format…" in the Columns list, which
 * goes to the column's card in the Overrides section, or to a new one that waits for a name. Both go
 * through the cards, so the section's drafts stay as they are.
 */
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { DataPanelSpec } from '../../api/types';
import { cardOf, columnCard, formatCards, storeCards, withFields } from '../../boards/columnFormat';
import { MAX_FIELD_NAME, MAX_FIELD_OVERRIDES } from '../../boards/fields';
import type { FieldCard, FieldPropId } from '../../boards/fieldsEditor';
import type { HeldFields } from '../../boards/heldFields';
import { heldUndo } from '../../boards/heldUndo';
import { seriesTarget } from '../../boards/seriesTarget';
import { tp } from '../../boards/t';
import type { FieldInfo } from '../../vis/fields';
import type { OnSeriesColour } from './LegendSwatch';
import type { PanelTableBody } from './TablePanelBody';

type Vis = DataPanelSpec['vis'];

export interface ColumnFormatInput {
  readonly cards: readonly FieldCard[];
  readonly setCards: (next: readonly FieldCard[]) => void;
  /** The preview's columns; null before a result. */
  readonly infos: readonly FieldInfo[] | null;
  readonly vis: Vis;
  readonly held: HeldFields | null;
  /** `typing` when it came from a keystroke in a text field. */
  readonly onVis: (vis: Vis, held: HeldFields | null, typing: boolean) => void;
}

/** Why column `c` can't have settings of its own: its id is too long to be matched, or the list is full. */
export const noRoom = (c: FieldInfo): string =>
  Array.from(c.key).length > MAX_FIELD_NAME
    ? tp('column.long')
    : tp('column.full', { n: MAX_FIELD_OVERRIDES });

/** A column that no result has named: the Columns list has it before one, or from the stored options. */
const unseen = (id: string): FieldInfo => ({
  key: id,
  shownName: id,
  labelText: id,
  labels: {},
  type: 'number',
  source: { ref: null, rateApplied: false },
});

/** Stable callbacks over the latest `input`, and the card to go to (a new object each time). */
export function useColumnFormat(input: ColumnFormatInput) {
  const latest = useRef(input);
  useLayoutEffect(() => {
    latest.current = input;
  });
  const [goTo, setGoTo] = useState<{ readonly card: number } | null>(null);
  const onColumn = useCallback<NonNullable<PanelTableBody['onColumn']>>(
    (_id, column, patch, how) => {
      const { cards, setCards, vis, held, onVis } = latest.current;
      const next = formatCards(vis, cards, column, patch);
      if (next === null) return false;
      if (how === 'check') return true;
      const to = storeCards(vis, held, cards, next);
      setCards(next);
      onVis(to.vis, to.held, how === 'typing');
      return true;
    },
    [],
  );
  // A series' colour from its swatch in the preview's legend (T28-004).
  const [colourHeld] = useState(heldUndo);
  const onColour = useCallback<OnSeriesColour>(
    (_id, series, all, colour, how) => {
      const { cards, setCards, vis, held, onVis } = latest.current;
      const target = seriesTarget(series, all);
      if (typeof target === 'string') return target;
      const next = formatCards(vis, cards, series, { colour }, target);
      if (next === null) return 'full';
      if (how === 'set') {
        const to = storeCards(vis, held, cards, next);
        setCards(next);
        colourHeld.note('', to.held);
        onVis(to.vis, to.held, false);
      }
      return () => {
        setCards(cards);
        const now = latest.current;
        now.onVis(withFields(now.vis, vis.fields), colourHeld.back('', now.held, held), false);
      };
    },
    [colourHeld],
  );
  const onColumnCard = useCallback((field: string): string | null => {
    const { cards, setCards, infos, vis } = latest.current;
    const column = infos?.find((c) => c.key === field) ?? unseen(field);
    const own = cardOf(cards, column);
    const card = own ?? columnCard(vis, column);
    if (card === null) return noRoom(column);
    if (own === undefined && cards.length >= MAX_FIELD_OVERRIDES) return noRoom(column);
    const wanted: readonly FieldPropId[] =
      own !== undefined || column.type !== 'number'
        ? ['displayName']
        : ['displayName', 'unit', 'decimals'];
    const open: FieldCard = { ...card, rows: [...new Set([...card.rows, ...wanted])] };
    setCards(own === undefined ? [...cards, open] : cards.map((c) => (c === own ? open : c)));
    setGoTo({ card: card.id });
    return null;
  }, []);
  /** The card has the focus: nothing goes there again. */
  const onWent = useCallback(() => {
    setGoTo(null);
  }, []);
  return { onColumn, onColour, onColumnCard, goTo, onWent };
}
