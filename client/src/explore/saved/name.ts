/** The name that is offered for a query (SRF-083): a title as the server takes it, on one line and without control characters. */

const MOST = 80;

/** Each run of white space and control characters as one space. */
export const oneLine = (text: string): string => text.replace(/[\s\p{Cc}]+/gu, ' ').trim();

/** How a text begins, on one line, up to 80 characters. */
export function beginningOf(text: string): string {
  const all = Array.from(oneLine(text));
  return all.length <= MOST
    ? all.join('')
    : `${all
        .slice(0, MOST - 1)
        .join('')
        .trimEnd()}…`;
}

export const logName = (text: string): string => beginningOf(text) || 'LogQL';
