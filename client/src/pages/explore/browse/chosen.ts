/** What is chosen, as it stands on top of its column: read from the query's text by the page (T09-026). It knows no language. */
import { tw } from '../../../i18n/messages.queryFrame';

export type ChosenHow =
  | 'is'
  | 'starts'
  | 'ends'
  | 'contains'
  | 'matches'
  | 'over'
  | 'under'
  | 'between'
  /** There, whatever its value; with `not` it is missing. */
  | 'exists'
  /** The label that it is grouped by. */
  | 'group'
  /** Written by hand: `values` is its text. */
  | 'hand';

export interface Chosen {
  /** The same as long as it is the same condition. */
  readonly key: string;
  /** null: words in the line, or what is about no label. */
  readonly label: string | null;
  readonly how: ChosenHow;
  readonly values: readonly string[];
  readonly not: boolean;
  /** The page has set it, not the person. */
  readonly forYou?: boolean;
  /** *is / is not* can be switched, or why it can't. */
  readonly canTurn: true | string;
  readonly onTurn: () => void;
  /** Takes all of it out; null: it can't go as a whole. */
  readonly onOut: (() => void) | null;
  /** Takes one of several values out. */
  readonly onValueOut?: (value: string) => void;
  /** Takes its label in hand. */
  readonly onOpen?: () => void;
  /** Opens what changes it: a form, or the text where it stands. */
  readonly onEdit?: () => void;
}

/** The two sides of its switch; null: it has none. */
export function switchOf(how: ChosenHow): readonly [yes: string, no: string] | null {
  return how === 'hand' || how === 'group'
    ? null
    : how === 'over' || how === 'under'
      ? [tw('how.over'), tw('how.under')]
      : [tw(`how.${how}`), tw(`how.${how}.not`)];
}
/** The side that is on. “Over” turned round is “under”. */
export const isTurned = ({ how, not }: Pick<Chosen, 'how' | 'not'>): boolean =>
  (how === 'under') !== not;

/** An empty value is a label that is missing. */
export const valueWords = (v: string): string => (v === '' ? tw('how.missing') : v);

/** All of it in one sentence: "service is cart or web". */
export function chosenSays(c: Pick<Chosen, 'label' | 'how' | 'values' | 'not'>): string {
  const label = c.label ?? '';
  if (c.how === 'group') return tw('chosen.group.name', { label });
  const sides = switchOf(c.how);
  const how = sides === null ? tw('chosen.hand') : sides[isTurned(c) ? 1 : 0];
  const values = c.how === 'exists' ? '' : c.values.map(valueWords).join(tw('how.or'));
  return [label, how, values].filter((x) => x !== '').join(' ');
}
