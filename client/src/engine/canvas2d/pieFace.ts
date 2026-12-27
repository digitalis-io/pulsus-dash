export interface Face {
  readonly ink: string;
  readonly stops: readonly (readonly [number, string])[];
}
export function contrast(_a: string, _b: string): number {
  return 0;
}
export function blend(top: string, _ground: string, _a: number): string {
  return top;
}
export function litFace(
  _colour: string,
  _light: number,
  _deep: number,
  _inks: readonly string[],
  _span: readonly [number, number] | null,
): Face {
  return { ink: '', stops: [] };
}
