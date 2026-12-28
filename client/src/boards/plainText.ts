/**
 * A panel's description as plain text (board spec v40, VIZ-152), a line for each paragraph, heading and point of a
 * list: what its button's hint says, and what stands in its window until the Markdown renderer is there. Pure. It takes the commonest marks off and is no
 * parser: whatever else is written, HTML too, stays as text.
 */

/** Quote marks and a heading's, at the start of a line. */
const LINE_MARKS = /^[ \t]*(?:>[ \t]?|#{1,6}[ \t]+)+/;
/** A point of a list, or its number. */
const POINT = /^[ \t]*(?:[-*+]|(\d{1,9}[.)]))[ \t]+(?=\S)/;
const HEADING = /^[ \t]*(?:>[ \t]?)*#{1,6}[ \t]/;
const QUOTE = /^[ \t]*>/;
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

/** The lines of `md`, without their marks: what Markdown reads as one paragraph is one. */
function lines(md: string): string[] {
  const out: string[] = [];
  const written = md.split(/\r\n?|\n/);
  let open = false;
  let quoted = false;
  for (const line of written) {
    const quote = QUOTE.test(line);
    if (FENCE.test(line) || line.trim() === '') {
      open = false;
      continue;
    }
    const text = line.replace(LINE_MARKS, '');
    // One line alone that starts so is more likely a sum than a list.
    const point = written.length > 1 ? POINT.exec(text) : null;
    const heading = HEADING.test(line);
    if (point !== null) out.push(`${point[1] ?? '•'} ${text.slice(point[0].length)}`);
    else if (!open || heading || quote !== quoted) out.push(text);
    else out.push(`${out.pop() ?? ''} ${text}`);
    open = !heading;
    quoted = quote;
  }
  return out;
}

export function plainText(md: string): string {
  // Twice: an image in a link.
  const s = lines(md).join('\n').replace(LINK, '$1').replace(LINK, '$1');
  // What is code keeps its marks.
  return s
    .split(CODE)
    .map((part, i) => (i % 2 === 1 ? part.slice(1, -1) : unmarked(part)))
    .join('')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n\s*/g, '\n')
    .trim();
}
