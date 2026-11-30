/** Stub: the header's title row (replaced by the implementation). */
import type { JSX, ReactNode } from 'react';
import type { State } from '../../theme/stateEncoding';

export function PanelTitles(p: {
  readonly heading: 'h3' | 'p';
  readonly id?: string;
  readonly title: string;
  readonly untitled: boolean;
  readonly unit: string | null;
  readonly state: State | null;
  readonly issues: string | null;
  readonly children?: ReactNode;
}): JSX.Element {
  const H = p.heading;
  return (
    <div data-panel-titles="">
      <H data-panel-title="" title={p.title}>
        {p.title}
      </H>
      {p.unit !== null && <p data-panel-unit="">in {p.unit}</p>}
      {p.state !== null && (
        <span data-stat-chip="">
          ● OK{p.issues !== null && <span data-stat-issues="">{p.issues}</span>}
        </span>
      )}
      {p.children}
    </div>
  );
}
