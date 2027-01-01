/** What a PromQL text has chosen, as rows on top of the columns (T09-026). */
import { conditionRows, type ConditionRow } from '../../../explore/prom/chosenRows';
import { groupsOf } from '../../../explore/prom/asked';
import type { Matcher } from '../../../editor/lang/promql/read';
import { whyNot } from '../../../i18n/messages.promPage';
import type { Chosen } from '../browse/chosen';
import { atOf, type Browsing } from './browsing';

const nothing = (): void => undefined;

/** What the controls can't show: it stays as it is written, and is changed in the text. */
const byHand = (text: string, label: string | null, onEdit: () => void): Chosen => ({
  ...{ key: text, label, how: 'hand', values: [text], not: false, canTurn: true },
  ...{ onTurn: nothing, onOut: null, onEdit },
});
const written = (
  b: Browsing,
  which: (m: Matcher) => boolean,
): readonly (readonly [string, Matcher])[] => [
  ...new Map(
    b.selectors
      .flatMap((s) =>
        s.matchers.filter((m) => which(m) && (m.label !== '__name__' || s.metric === null)),
      )
      .map((m) => [b.reading.text.slice(m.from, m.to), m] as const),
  ),
];

/** Conditions on the metric's name other than the name itself. */
export const chosenMetrics = (b: Browsing, onText: () => void): readonly Chosen[] =>
  written(b, (m) => m.label === '__name__').map(([text]) => byHand(text, null, onText));

export const chosenLabels = (
  b: Browsing,
  on: { readonly open: (label: string) => void; readonly out: (label: string) => void },
): readonly Chosen[] =>
  groupsOf(b.reading.root).map((label) => ({
    ...{ key: label, label, how: 'group', values: [], not: false, canTurn: true, onTurn: nothing },
    onOut: () => {
      on.out(label);
    },
    onOpen: () => {
      on.open(label);
    },
  }));

/** The conditions on labels, each once. */
export function chosenValues(
  b: Browsing,
  on: {
    readonly open: (label: string) => void;
    readonly pattern: (m: Matcher) => void;
    readonly text: () => void;
  },
): readonly Chosen[] {
  const turnOf = (row: ConditionRow): true | string => {
    if (b.reading.error !== null) return whyNot('error');
    const done = b.may(`turn ${row.key}`, ...row.turn);
    return done?.ok === false ? whyNot(done.reason) : true;
  };
  return [
    ...conditionRows(b.selectors, b.at).map((row): Chosen => {
      const { key, label, how, values, not, pattern } = row;
      return {
        ...{ key, label, how, values, not, canTurn: turnOf(row) },
        onTurn: () => {
          b.press(...row.turn);
        },
        onOut: () => {
          b.press(...row.out);
        },
        onOpen: () => {
          on.open(label);
        },
        ...(!row.isList
          ? {}
          : {
              onValueOut: (value: string) => {
                b.press({ do: 'value', label, value, not, on: false, ...atOf(b.at) });
              },
            }),
        ...(pattern === null
          ? {}
          : {
              onEdit: () => {
                on.pattern(pattern);
              },
            }),
      };
    }),
    ...written(b, (m) => m.label !== '__name__' && m.value === null).map(([text, m]) =>
      byHand(text, m.label, on.text),
    ),
  ];
}
