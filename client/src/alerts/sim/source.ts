/**
 * A shard's data source (#684 §4.4): stub.
 */
import { prepare, withPresence, type BacktestData, type Prepared } from '../core/simulate';
import type { CoreRule } from '../core/types';
import type { ShardRange } from './types';

export class ShardSource {
  readonly window: BacktestData;
  readonly present: Uint8Array;
  readonly finite: Uint8Array;
  private base: Prepared;
  constructor(
    readonly data: BacktestData,
    readonly range: ShardRange,
  ) {
    this.window = data;
    this.base = prepare(data, range);
    this.present = this.base.anyPresent;
    this.finite = this.base.anyPresent;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- a stub
  setPresence(any: Uint8Array, _finite: Uint8Array): void {
    this.base = withPresence(this.base, any);
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- a stub
  preparedFor(_rule: CoreRule): Prepared {
    return this.base;
  }
  get scoreBuffers(): readonly Float64Array[] {
    return [];
  }
}
