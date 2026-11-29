import type { SearchParamPair } from './contextSearch';

export function isZoneName(_z: string): boolean {
  return false;
}

export function zoneParam(_p: URLSearchParams): string | null {
  return null;
}

export function withZoneParam(
  rest: readonly SearchParamPair[],
  _zone: string | null,
): SearchParamPair[] {
  return [...rest];
}
