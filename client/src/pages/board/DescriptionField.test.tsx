/** unit:panel-description (VIZ-152): the description in the panel and the widget editor. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSpec, PanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, openMenu, ready, type Board } from '../../test/boardPanelKit';
import { panel, stubBoard } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import { installIntersectionObserver } from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { seedWith } from '../../test/seeds';
import { descriptionOf } from './DescriptionField';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});

const CHART = panel('p-1', 'Latency', 'sum(rate(a[5m]))', 'line');
const NOTES: PanelSpec = {
  id: 'p-2',
  title: 'Notes',
  description: 'Old',
  grid: { x: 6, y: 0, w: 6, h: 8 },
  vis: { kind: 'text', options: { mode: 'markdown', content: 'x' } },
};
const SPEC: BoardSpec = { title: 'B', panels: [CHART, NOTES], sections: [] };

/** The editor of the panel `title`, on a board in Edit mode. */
async function edit(title: string): Promise<{ t: Board; d: HTMLElement; field: HTMLElement }> {
  const t = openBoard([], {
    seed: seedWith({ boards: [stubBoard('b-1', structuredClone(SPEC))] }),
  });
  await ready('Latency', 'Notes');
  await t.user.click(await screen.findByRole('button', { name: 'Edit board' }));
  await openMenu(t, title);
  await t.user.click(await screen.findByRole('menuitem', { name: 'Edit panel' }));
  const d = await screen.findByRole('dialog');
  return { t, d, field: await within(d).findByRole('textbox', { name: 'Description' }) };
}

async function saved(t: Board, d: HTMLElement): Promise<BoardSpec | undefined> {
  const save = vi.spyOn(t.api, 'saveBoard');
  await t.user.click(within(d).getByRole('button', { name: 'Done' }));
  await t.user.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => {
    expect(save).toHaveBeenCalledTimes(1);
  });
  return save.mock.calls[0]?.[3];
}

describe('unit:panel-description: the editors', () => {
  it('what a board can’t hold goes: carriage returns and other controls', () => {
    expect(descriptionOf('a\r\nb\rc\n\td')).toBe('a\nb\nc\n\td');
    expect(descriptionOf('a\u0000b\u0007\u001b[1m\u007f\u0085c')).toBe('ab[1mc');
    expect(descriptionOf('')).toBeUndefined();
    expect(descriptionOf('\u0007')).toBeUndefined();
  });

  it('a chart: written, shown in the preview, stored', async () => {
    const { t, d, field } = await edit('Latency');
    expect(field).toHaveValue('');
    expect(field).toHaveAccessibleDescription('Markdown: bold, lists, links');
    expect(within(d).queryByRole('button', { name: 'About Latency' })).toBeNull();
    await t.user.click(field);
    await t.user.paste('The **95th**\r\npercentile\u0007');
    expect(field).toHaveValue('The **95th**\npercentile');
    expect(await within(d).findByRole('button', { name: 'About Latency' })).toBeInTheDocument();
    expect((await saved(t, d))?.panels[0]).toEqual({
      ...CHART,
      description: 'The **95th**\npercentile',
    });
  });

  it('a widget: emptied, it has none; the rest is as it was', async () => {
    const { t, d, field } = await edit('Notes');
    expect(field).toHaveValue('Old');
    await t.user.clear(field);
    const spec = await saved(t, d);
    expect(spec?.panels[1]).not.toHaveProperty('description');
    expect(spec).toEqual({
      ...SPEC,
      panels: [
        CHART,
        Object.fromEntries(Object.entries(NOTES).filter(([k]) => k !== 'description')),
      ],
    });
  });

  it('counts from 1,800 characters on, and says what is too long', async () => {
    const { t, d, field } = await edit('Notes');
    const set = (n: number) => {
      fireEvent.change(field, { target: { value: '🛎'.repeat(n) } });
    };
    set(1799);
    expect(d.querySelector('[data-description-count]')).toBeNull();
    set(1800);
    expect(d.querySelector('[data-description-count]')).toHaveTextContent(
      '1,800 of 2,000 characters',
    );
    expect(field).toHaveAccessibleDescription(/1,800 of 2,000 characters/);
    set(2001);
    const save = vi.spyOn(t.api, 'saveBoard');
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await t.user.click(await screen.findByRole('button', { name: 'Save' }));
    const again = await screen.findByRole('dialog');
    expect(
      await within(again).findByText('Use 1 to 2,000 characters, without control characters'),
    ).toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });
});
