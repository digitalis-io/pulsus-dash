/** Chart route warm-up (#649). Stub. */
export function isChartPath(_pathname: string): boolean {
  return false;
}

export interface WarmupDeps {
  readonly language: () => void;
  readonly engine: () => void;
  readonly afterPaint: (run: () => void) => void;
}

export function createChartWarmup(_d: WarmupDeps): (pathname: string) => void {
  return () => undefined;
}
