/**
 * A panel's description as one line of plain text (board spec v40, VIZ-152): what its button's hint says, and
 * what stands in its window until the Markdown renderer is there. Pure. It takes the commonest marks off and is no
 * parser: whatever else is written, HTML too, stays as text.
 */

/** Quote marks and a heading's, at the start of a line. */
const LINE_MARKS = /^[ \t]*(?:>[ \t]?|#{1,6}[ \t]+)+/;
/** The line that opens or closes a block of code. */
const FENCE = /^[ \t]{0,3}(?:`{3,}[^`]*|~{3,}.*)$/;
/**
 * `[a](b)` and `![a](b)`: the target has no space unless it is in `<>`, but may have a title and one pair of
 * brackets.
 */
const LINK =
  /!?\[([^[\]]*)\]\((?:<[^<>\n]*>|(?:[^()\s<]|\([^()\s]*\))(?:[^()\s]|\([^()\s]*\))*)?(?:[ \t]+"[^"]*")?\)/g;
const CODE = /(`[^`]+`)/;
const STRONG = /\*\*(?=\S)([^*]+(?:\*[^*]+)*?\*?)(?<=\S)\*\*/g;
const STRONG_ = /(?<![\p{L}\p{N}_$])__(?=\S)([^_]+(?:_[^_]+)*?)(?<=\S)__(?![\p{L}\p{N}_])/gu;
const EM = /(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*]+)(?<=\S)\*(?![\p{L}\p{N}*])/gu;
const EM_ =
  /(?<![\p{L}\p{N}_$])_(?=[^\s_])([^_]+(?:_+[\p{L}\p{N}][^_]*)*?)(?<=\S)_(?![\p{L}\p{N}_])/gu;

const unmarked = (s: string): string =>
  s.replace(STRONG, '$1').replace(STRONG_, '$1').replace(EM, '$1').replace(EM_, '$1');

export function plainText(md: string): string {
  let s = md
    .split(/\r\n?|\n/)
    .filter((line) => !FENCE.test(line))
    .map((line) => line.replace(LINE_MARKS, ''))
    .join(' ');
  // Twice: an image in a link.
  s = s.replace(LINK, '$1').replace(LINK, '$1');
  // What is code keeps its marks.
  return s
    .split(CODE)
    .map((part, i) => (i % 2 === 1 ? part.slice(1, -1) : unmarked(part)))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}
