/**
 * unit:fields-section-style (#565 part B; T28 §4.2, T27-010, VIZ-149): the Style property of an
 * override: every choice stored as made, a default too; what the card does not say shown as it is
 * now, "Mixed" where its series differ; the controls that store another key with themselves; Reset;
 * a refused save; and the held part of a card that is removed and put back.
 */
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { FieldOverride, FieldProps, LineStyleOptions } from '../../api/types';
import { mountFields, type MountOpts, type Vis } from '../../test/fieldsSectionKit';

afterEach(cleanup);

const over = (name: string, set: FieldProps): FieldOverride => ({
  match: { by: 'name', name },
  set,
});
const s_none = (): never => {
  throw new Error('no such option');
};
const line = (options: Vis['options'], ...overrides: FieldOverride[]): Vis => ({
  kind: 'line',
  ...(options === undefined ? {} : { options }),
  ...(overrides.length === 0 ? {} : { fields: { overrides } }),
});

/** The section with card 1 on rx0, its Style on the card. */
async function styled(vis: Vis, o?: MountOpts) {
  const m = mountFields(vis, o);
  if (vis.fields?.overrides === undefined) await m.add();
  if (vis.fields?.overrides?.[0]?.set.style === undefined) await m.property(1, 'Style');
  const card = within(m.card(1));
  const group = async (name: string): Promise<void> => {
    const strip = within(card.getByRole('radiogroup', { name: 'Style settings' }));
    await m.user.click(strip.getByRole('radio', { name: new RegExp(`^${name}(,|$)`) }));
  };
  return {
    ...m,
    one: card,
    group,
    /** An option of the group shown (`Line` names a group and a draw style). */
    radio: (name: string): HTMLElement => {
      const all = card.getAllByRole('radio', { name });
      return all.at(-1) ?? s_none();
    },
    field: (name: string) => card.getByRole('textbox', { name }),
    style: (): LineStyleOptions | undefined => m.last()?.overrides?.[0]?.set.style,
  };
}

describe('unit:fields-section-style', () => {
  it('the card stores defaults', async () => {
    const s = await styled(line({ drawStyle: 'bars', stack: 'normal', fillOpacity: 40 }));
    expect(s.calls).toEqual([]);
    // The value in use is outlined and said, not chosen.
    const bars = s.radio('Bars');
    expect(bars).not.toBeChecked();
    expect(bars).toHaveAccessibleDescription('In use now');
    await s.user.click(s.radio('Line'));
    expect(s.style()).toEqual({ drawStyle: 'line' });
    expect(s.radio('Line')).toBeChecked();
    await s.group('Stack');
    await s.user.click(s.radio('None'));
    expect(s.style()).toEqual({ drawStyle: 'line', stack: 'none' });
    // Choosing what is in use stores it.
    await s.group('Points');
    await s.user.click(s.radio('Auto'));
    expect(s.style()).toMatchObject({ showPoints: 'auto' });
    // The strip says which groups are set.
    expect(s.one.getAllByRole('radio', { name: /, set$/ })).toHaveLength(3);
    // Reset removes the group's keys only.
    await s.user.click(s.one.getByRole('button', { name: 'Reset Points' }));
    expect(s.style()).toEqual({ drawStyle: 'line', stack: 'none' });
  });

  it('shows what the series is drawn with now', async () => {
    const vis = line(
      { lineStyle: 'dot', lineWidth: 3, fillOpacity: 40, gapAboveMs: 60_000 },
      over('rx0', { style: { transform: 'negativeY' } }),
    );
    const s = await styled(vis);
    expect(s.radio('On')).toBeChecked();
    await s.group('Line');
    expect(s.field('Width')).toHaveValue('');
    expect(s.field('Width')).toHaveAttribute('placeholder', '3');
    expect(s.one.getByRole('button', { name: /Line style/ })).toHaveTextContent('Now: Dot');
    await s.group('Fill');
    expect(s.field('Fill opacity')).toHaveAttribute('placeholder', '40');
    await s.group('Missing data');
    expect(s.field('Break above')).toHaveAttribute('placeholder', '1m');
  });

  it('a series on the right of a bars panel is a line', async () => {
    const vis = line(
      { drawStyle: 'bars', fillOpacity: 60 },
      over('rx0', { axisPlacement: 'right', style: { lineWidth: 2 } }),
    );
    const s = await styled(vis);
    await s.group('Graph');
    expect(s.radio('Line')).toHaveAccessibleDescription('In use now');
    await s.group('Fill');
    expect(s.field('Fill opacity')).toHaveAttribute('placeholder', '0');
  });

  it('says Mixed where its series differ, by the cards before it', async () => {
    const all: FieldOverride = {
      match: { by: 'regex', pattern: '^rx.*' },
      set: { style: { lineWidth: 2 } },
    };
    const vis = line(
      undefined,
      over('rx0', { style: { drawStyle: 'bars', fillOpacity: 50 } }),
      all,
    );
    const m = mountFields(vis);
    const card = within(m.card(2));
    const open = (name: string): Promise<void> =>
      m.user.click(card.getByRole('radio', { name: new RegExp(`^${name}(,|$)`) }));
    await open('Graph');
    expect(card.getByText('Mixed')).toBeVisible();
    for (const o of within(card.getByRole('radiogroup', { name: 'Draw style' })).getAllByRole(
      'radio',
    ))
      expect(o).toHaveAccessibleDescription('Mixed');
    expect(card.queryByRole('textbox', { name: 'Bar width' })).toBeNull();
    await open('Fill');
    expect(card.getByRole('textbox', { name: 'Fill opacity' })).toHaveAttribute(
      'placeholder',
      'Mixed',
    );
    expect(card.getByRole('button', { name: /Gradient/ })).toBeDisabled();
    // The later card's choice is for all of them.
    await m.user.type(card.getByRole('textbox', { name: 'Fill opacity' }), '20');
    expect(m.last()?.overrides?.[1]?.set.style).toEqual({ lineWidth: 2, fillOpacity: 20 });
  });

  it('a control stores the one it needs with itself', async () => {
    const s = await styled(
      line({
        fillOpacity: 35,
        lineStyle: 'dash',
        dash: [6, 2],
        nulls: 'connect',
        connectBelowMs: 9e4,
      }),
    );
    await s.group('Fill');
    await s.choose(s.card(1), /Gradient/, /^Hue$/);
    expect(s.style()).toEqual({ fillOpacity: 35, gradientMode: 'hue' });
    // A blanked opacity takes the gradient with it.
    await s.user.clear(s.field('Fill opacity'));
    expect(s.last()?.overrides).toBeUndefined();
    await s.group('Line');
    expect(s.field('Gap')).toHaveAttribute('placeholder', '2');
    await s.user.type(s.field('Dash'), '9');
    expect(s.style()).toEqual({ lineStyle: 'dash', dash: [9, 2] });
    await s.choose(s.card(1), /Line style/, /^Solid$/);
    expect(s.style()).toEqual({ lineStyle: 'solid' });
    await s.group('Missing data');
    await s.user.click(s.radio('Connect below'));
    expect(s.style()).toMatchObject({ nulls: 'connect', connectBelowMs: 90_000 });
    await s.user.click(s.radio('Connect'));
    expect(s.style()).toEqual({ lineStyle: 'solid', nulls: 'connect' });
  });

  it('an invalid value says so and stores nothing', async () => {
    const s = await styled(line(undefined));
    await s.group('Line');
    await s.user.type(s.field('Width'), '99');
    expect(s.field('Width')).toBeInvalid();
    expect(s.style()).toEqual({ lineWidth: 9 });
  });

  it('a refused save opens its group', async () => {
    const vis = line(undefined, over('rx0', { style: { drawStyle: 'line', lineWidth: 2 } }));
    const s = await styled(vis, {
      errorAt: (x) => (x === '/overrides/0/set/style/lineWidth' ? 'Not taken' : null),
    });
    expect(s.one.getByText('Not taken')).toBeVisible();
    expect(s.radio('Line, not saved')).toBeChecked();
  });

  it('removes the property, and a newer key is said and kept', async () => {
    const newer = { drawStyle: 'line', glow: 3 } as LineStyleOptions;
    const s = await styled(line(undefined, over('rx0', { decimals: 1, style: newer })));
    expect(s.one.getByText(/newer version/)).toBeVisible();
    await s.user.click(s.radio('Bars'));
    expect(s.style()).toEqual({ drawStyle: 'bars', glow: 3 });
    await s.user.click(s.one.getByRole('button', { name: 'Remove Style' }));
    expect(s.last()?.overrides).toEqual([over('rx0', { decimals: 1 })]);
    expect(s.one.queryByRole('group', { name: 'Style' })).toBeNull();
  });

  it('a stat offers no style, and a removed card takes its held part and brings it back', async () => {
    const part = { at: 0, kept: true, override: over('rx0', { style: { drawStyle: 'bars' } }) };
    const vis: Vis = { kind: 'stat', fields: { overrides: [over('rx0', { decimals: 1 })] } };
    const m = mountFields(vis, { held: { overrides: [part] } });
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'Add property' }));
    expect(screen.queryByRole('menuitem', { name: 'Style' })).toBeNull();
    await m.user.keyboard('{Escape}');
    await m.menu(1, 'Remove');
    expect(m.helds).toEqual([null]);
    await m.user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(m.helds.at(-1)).toEqual({ overrides: [part] });
    expect(m.last()).toEqual(vis.fields);
  });

  it('of two cards of one matcher the removed one takes its own part (code review B1, 3)', async () => {
    const part = { at: 1, kept: true, override: over('rx0', { style: { lineWidth: 1 } }) };
    const vis: Vis = {
      kind: 'stat',
      fields: { overrides: [over('rx0', { decimals: 1 }), over('rx0', { decimals: 2 })] },
    };
    const m = mountFields(vis, { held: { overrides: [part] } });
    await m.menu(1, 'Remove');
    expect(m.helds).toEqual([{ overrides: [{ ...part, at: 0 }] }]);
    await m.user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(m.helds.at(-1)).toEqual({ overrides: [part] });
    await m.menu(2, 'Remove');
    expect(m.helds.at(-1)).toBeNull();
  });
});
