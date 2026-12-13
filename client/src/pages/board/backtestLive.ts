import type { CoreRule } from '../../alerts/core/types';
import type { SimEngine } from '../../alerts/sim/pool';
import type { SimResult, SimRule } from '../../alerts/sim/types';

export interface LiveSnapshot {
  readonly result: SimResult | null;
}

export class LiveSim {
  constructor(readonly engine: SimEngine) {}
  commit(_rules: readonly SimRule[]): void {}
  move(_id: string, _rule: CoreRule): void {}
  subscribe(_cb: () => void): () => void {
    return () => undefined;
  }
  snapshot(): LiveSnapshot {
    return { result: null };
  }
}
