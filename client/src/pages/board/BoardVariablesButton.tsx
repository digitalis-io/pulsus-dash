/** The Edit toolbar's Variables button (#300): a stub. */
import type { ReactElement } from 'react';
import type { BoardVariable } from '../../api/types';
import { Button } from '../../kit/Button';

export interface BoardVariablesButtonProps {
  readonly variables: readonly BoardVariable[];
  readonly busy: boolean;
  readonly tenant: string;
  readonly uid: string;
  readonly address: ReadonlyMap<string, readonly string[]>;
  readonly timeReady: boolean;
  readonly onChange: (variables: readonly BoardVariable[]) => void;
}

export function BoardVariablesButton(p: BoardVariablesButtonProps): ReactElement {
  return <Button isDisabled={p.busy}>Variables</Button>;
}
