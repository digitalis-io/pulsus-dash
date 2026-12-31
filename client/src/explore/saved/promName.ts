/** The name of PromQL: apart from `name.ts`, since it reads the text and the log page has no use for the reader. */

export function promName(texts: readonly string[]): string {
  return texts.join('');
}
