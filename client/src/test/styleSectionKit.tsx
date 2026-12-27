/** Mounting the Style section and its Axes group with a draft held in state (plan #411 §5). */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { DataPanelSpec } from '../api/types';
import { StyleSection, type DrawnScale } from '../pages/board/StyleSection';

export type Vis = DataPanelSpec['vis'];

export interface MountOpts {
  readonly implicitNulls?: 'gap' | 'zero' | null;
  readonly readOnly?: boolean;
  readonly errorAt?: (suffix: string) => string | null;
  readonly drawnLeftScale?: DrawnScale;
}

/** The section on `vis`; every `onVis` call is recorded and applied. */
export function mountStyle(vis: Vis, o: MountOpts = {}) {
  const calls: Vis[] = [];
  function Caller() {
    const [v, setV] = useState<Vis>(vis);
    return (
      <StyleSection
        vis={v}
        implicitNulls={o.implicitNulls === undefined ? 'gap' : o.implicitNulls}
        drawnLeftScale={o.drawnLeftScale ?? 'linear'}
        rightDrawn={false}
        errorAt={o.errorAt ?? (() => null)}
        readOnly={o.readOnly ?? false}
        onVis={(next) => {
          calls.push(next);
          setV(next);
        }}
      />
    );
  }
  render(<Caller />);
  const user = userEvent.setup();
  const last = (): Vis | undefined => calls.at(-1);
  const group = (name: string): HTMLElement => screen.getByRole('radiogroup', { name });
  const radio = (groupName: string, name: string): HTMLElement =>
    within(group(groupName)).getByRole('radio', { name });
  const box = (name: string): HTMLElement => screen.getByRole('textbox', { name });
  const choose = async (trigger: RegExp, option: string): Promise<void> => {
    await user.click(screen.getByRole('button', { name: trigger }));
    const found = (await screen.findAllByRole('option')).find((x) => x.textContent === option);
    if (found === undefined) throw new Error(`no option ${option}`);
    await user.click(found);
  };
  return { calls, user, last, group, radio, box, choose };
}
