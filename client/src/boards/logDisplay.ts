import type { VisOptions } from '../api/types';

export interface LogDisplay {
  readonly wrap: boolean;
  readonly direction: 'backward' | 'forward';
  readonly rowLabels: readonly string[];
  readonly level: 'tag' | 'none';
}

export function logDisplay(_o: VisOptions | undefined): LogDisplay {
  return { wrap: false, direction: 'backward', rowLabels: [], level: 'tag' };
}
