/** A terminal's codes in a log line, such as `ESC[31m` for red: of use where they are drawn as colours, noise anywhere else. */
// eslint-disable-next-line no-control-regex -- the codes of a terminal begin with it
export const CODE = /\u001b\[([0-?]*)[ -/]*([@-~])/g;

/** The line as it is meant to be read. */
export const withoutCodes = (line: string): string =>
  line.includes('\u001b') ? line.replace(CODE, '') : line;
