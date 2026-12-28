/**
 * What keeps one panel's fault its own (#888): an error thrown while a panel draws shows `fallback` in its place,
 * and the rest of the board stays. It tries again when the panel or its query changes, and when somebody asks.
 */
import { Component, type ReactNode } from 'react';
import { tp } from '../../boards/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import styles from './Board.module.css';

export interface PanelBoundaryProps {
  /** What the panel is drawn from: a new one is a new try. */
  readonly of: unknown;
  readonly fallback: (again: () => void) => ReactNode;
  readonly children: ReactNode;
}

interface State {
  readonly failed: boolean;
  readonly of: unknown;
}

export class PanelBoundary extends Component<PanelBoundaryProps, State> {
  override state: State = { failed: false, of: this.props.of };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(p: PanelBoundaryProps, s: State): Partial<State> | null {
    return p.of === s.of ? null : { failed: false, of: p.of };
  }

  private readonly again = (): void => {
    this.setState({ failed: false });
  };

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback(this.again) : this.props.children;
  }
}

/** In place of a panel's body that threw while it was drawn. */
export function PanelBroken({ again }: { readonly again: () => void }) {
  return (
    <div role="alert" className={cx(styles['panelError'], styles['broken'])} data-panel-broken="">
      <p className={cx(styles['panelErrorDetail'])}>{tp('panel.broken')}</p>
      <Button variant="ghost" onPress={again}>
        {tp('panel.broken.again')}
      </Button>
    </div>
  );
}
