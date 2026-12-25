/**
 * The boundary around the Markdown renderer (plan #198 Part 3a §4.2, state 4): an error while it
 * renders shows `fallback` instead of breaking the board. A chunk that fails to load does not come
 * here: `TextBody` shows it, with Retry (#769).
 */
import { Component, type ReactNode } from 'react';

export interface ChunkBoundaryProps {
  readonly fallback: ReactNode;
  readonly children: ReactNode;
}

export class ChunkBoundary extends Component<ChunkBoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
