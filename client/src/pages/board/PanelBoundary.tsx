/**
 * What keeps one panel's fault its own (#888): an error thrown while a panel draws shows `fallback` in its place,
 * and the rest of the board stays. It tries again when the panel changes, when somebody asks, and when `PanelRetry` in the
 * fallback finds a new answer.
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

const MAX_SAID = 20;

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

  private readonly said = new Set<string>();

  /** Whether `error` hasn't been reported of this panel yet: it is tried again on each refresh (`caughtErrors.ts`). */
  isNews(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error);
    if (this.said.has(text)) return false;
    // Of messages that are each another, the first ones are enough.
    if (this.said.size >= MAX_SAID) return false;
    this.said.add(text);
    return true;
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
