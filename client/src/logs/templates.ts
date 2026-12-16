/** Stub (#377 tests first). */
export const MARK = '<_>';
export const TEMPLATE_LINE_BYTES = 1024;
export const TEMPLATE_TOKENS = 64;
export const TEMPLATE_TOKEN_BYTES = 64;
export const TEMPLATE_BYTES = 512;
export const MIN_FRAGMENT_BYTES = 3;

export function cutBytes(s: string, n: number): string {
  void n;
  return s;
}

export function templateOf(line: string): string {
  return line;
}

export function fragmentOf(template: string): string | null {
  void template;
  return null;
}
