import type { PromReading } from '../../editor/lang/promql/read';
import type { Unit } from '../../i18n/format';

export function valueUnit(_r: PromReading, _unitOf: (metric: string) => string): Unit | null {
  return null;
}
