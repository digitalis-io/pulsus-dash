/** unit:mappings-editor (#423): a keystroke draws the row that it is in, and no other. */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Vis } from '../../test/fieldsSectionKit';
import { MappingsSection } from './MappingsSection';

const drawn = vi.hoisted((): string[] => []);
vi.mock('./MappingColour', () => ({
  MappingColour: (p: { value?: { state?: string } }) => {
    drawn.push(p.value?.state ?? 'none');
    return null;
  },
  mappingColourName: () => 'x',
}));
afterEach(cleanup);

it('one key draws one row', async () => {
  const states = ['ok', 'watch', 'failing'] as const;
  function Caller() {
    const [vis, setVis] = useState<Vis>({
      kind: 'stat',
      unit: { id: 'percent' },
      fields: {
        defaults: {
          mappings: states.map((state, value) => ({
            match: { kind: 'value', value },
            text: 'a',
            colour: { role: 'state', state },
          })),
        },
      },
    });
    return (
      <MappingsSection
        vis={vis}
        infos={null}
        values={null}
        errorAt={() => null}
        readOnly={false}
        onVis={setVis}
      />
    );
  }
  render(<Caller />);
  const show = screen.getAllByRole('textbox', { name: 'Show' })[1] as HTMLElement;
  await userEvent.click(show);
  drawn.length = 0;
  await userEvent.keyboard('b');
  expect(new Set(drawn)).toEqual(new Set(['watch']));
});
