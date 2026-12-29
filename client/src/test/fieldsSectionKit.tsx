/** Mounting the Overrides section with its draft held in state (#565 part A). */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect } from 'vitest';
import { useState } from 'react';
import type { DataPanelSpec } from '../api/types';
import type { FieldValues } from '../boards/fieldValues';
import type { HeldFields } from '../boards/heldFields';
import { useFieldCards } from '../boards/useFieldCards';
import { FieldsSection, type FieldsSectionProps } from '../pages/board/FieldsSection';
import type { FieldInfo } from '../vis/fields';

export type Vis = DataPanelSpec['vis'];

export const info = (n: string, i = 0): FieldInfo => ({
  key: `000000000000000${String(i)}`,
  shownName: n,
  labelText: `{iface="${n}"}`,
  labels: { iface: n },
  type: 'number',
  source: { ref: 'A', rateApplied: false },
});

export interface MountOpts {
  readonly fields?: readonly FieldInfo[] | null;
  readonly values?: FieldValues;
  readonly refs?: readonly string[];
  readonly errorAt?: (suffix: string) => string | null;
  readonly readOnly?: boolean;
  readonly held?: HeldFields;
  readonly implicitNulls?: 'gap' | 'zero';
  readonly scales?: FieldsSectionProps['scales'];
}

/** The section on `vis`; every `onVis` call is recorded and applied. */
export function mountFields(vis: Vis, o: MountOpts = {}) {
  const calls: Vis[] = [];
  const helds: (HeldFields | null)[] = [];
  let setOutside: (v: Vis) => void = () => undefined;
  let ask: () => void = () => undefined;
  const fields = o.fields === undefined ? ['rx0', 'rx1', 'tx0'].map(info) : o.fields;
  function Caller() {
    const [v, setV] = useState<Vis>(vis);
    const [asked, setAsked] = useState(false);
    const [held, setHeld] = useState<HeldFields | null>(o.held ?? null);
    const [cards, setCards] = useFieldCards(v);
    setOutside = setV;
    ask = () => {
      setAsked(true);
    };
    return (
      <FieldsSection
        vis={v}
        title="T"
        cards={cards}
        onCards={setCards}
        fields={fields}
        values={o.values ?? null}
        refs={o.refs ?? ['A']}
        errorAt={o.errorAt ?? (() => null)}
        readOnly={o.readOnly ?? false}
        asked={asked}
        held={held}
        implicitNulls={o.implicitNulls ?? 'gap'}
        scales={o.scales ?? null}
        onVis={(next, x) => {
          if (x?.held !== undefined) {
            helds.push(x.held);
            setHeld(x.held);
          }
          calls.push(next);
          setV(next);
        }}
      />
    );
  }
  render(<Caller />);
  const user = userEvent.setup();
  const card = (n: number): HTMLElement =>
    screen.getByRole('group', { name: new RegExp(`^Override ${String(n)}\\b`) });
  const cards = (): HTMLElement[] => screen.queryAllByRole('group', { name: /^Override \d+/ });
  const add = (): Promise<void> => user.click(screen.getByRole('button', { name: 'Add override' }));
  /** The menu has gone: while it closes, the page behind is inert and the next one doesn't open. */
  const closed = (): Promise<void> =>
    waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
    });
  /** Adds property `p` to card `n` from its menu. */
  const property = async (n: number, p: string): Promise<void> => {
    await user.click(within(card(n)).getByRole('button', { name: 'Add property' }));
    await user.click(await screen.findByRole('menuitem', { name: p }));
    await closed();
  };
  const menu = async (n: number, item: string): Promise<void> => {
    await user.click(within(card(n)).getByRole('button', { name: `Override ${String(n)} menu` }));
    await user.click(await screen.findByRole('menuitem', { name: item }));
    await closed();
  };
  const choose = async (within_: HTMLElement, trigger: RegExp, option: RegExp): Promise<void> => {
    await user.click(within(within_).getByRole('button', { name: trigger }));
    await user.click(await screen.findByRole('option', { name: option }));
  };
  return {
    calls,
    helds,
    user,
    card,
    cards,
    add,
    property,
    menu,
    choose,
    last: (): Vis['fields'] => calls.at(-1)?.fields,
    outside: (v: Vis) => {
      setOutside(v);
    },
    ask: () => {
      ask();
    },
  };
}
