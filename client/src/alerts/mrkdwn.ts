/**
 * Slack mrkdwn as nodes (#709 §4.3): the subset the Slack templates write, for the notification
 * preview to draw as React elements (never HTML). `*bold*`, `_italic_`, `~strike~`, `` `code` ``,
 * ```` ```pre``` ````, `<url|text>` and `<url>` links, and line breaks; `&amp;`, `&lt;` and `&gt;`
 * read back as the characters Slack escapes. Anything else is text.
 */

export type MrkdwnNode =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'br' }
  | { readonly kind: 'bold' | 'italic' | 'strike'; readonly children: readonly MrkdwnNode[] }
  | { readonly kind: 'code' | 'pre'; readonly text: string }
  | { readonly kind: 'link'; readonly href: string; readonly text: string };

/** Slack's three escapes read back. */
export function unescapeSlack(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

const MARKS: Readonly<Record<string, 'bold' | 'italic' | 'strike'>> = {
  '*': 'bold',
  _: 'italic',
  '~': 'strike',
};

/** The nodes of one line without code blocks. */
function inline(s: string, out: MrkdwnNode[]): void {
  let text = '';
  const flush = (): void => {
    if (text !== '') out.push({ kind: 'text', text: unescapeSlack(text) });
    text = '';
  };
  for (let i = 0; i < s.length;) {
    const c = s[i] ?? '';
    if (c === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        out.push({ kind: 'code', text: unescapeSlack(s.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (c === '<') {
      const end = s.indexOf('>', i + 1);
      if (end > i + 1) {
        flush();
        const body = s.slice(i + 1, end);
        const bar = body.indexOf('|');
        const href = unescapeSlack(bar < 0 ? body : body.slice(0, bar));
        out.push({ kind: 'link', href, text: bar < 0 ? href : unescapeSlack(body.slice(bar + 1)) });
        i = end + 1;
        continue;
      }
    }
    const mark = MARKS[c];
    if (mark !== undefined && (i === 0 || /[\s(]/.test(s[i - 1] ?? ''))) {
      const end = s.indexOf(c, i + 1);
      if (end > i + 1 && !/\s/.test(s[i + 1] ?? '') && !/\s/.test(s[end - 1] ?? '')) {
        flush();
        const children: MrkdwnNode[] = [];
        inline(s.slice(i + 1, end), children);
        out.push({ kind: mark, children });
        i = end + 1;
        continue;
      }
    }
    text += c;
    i++;
  }
  flush();
}

/** The nodes of `text`. */
export function mrkdwn(text: string): MrkdwnNode[] {
  const out: MrkdwnNode[] = [];
  const parts = text.split('```');
  parts.forEach((part, i) => {
    // Odd parts are inside a code block (an unclosed fence is text).
    if (i % 2 === 1 && i < parts.length - 1) {
      out.push({ kind: 'pre', text: unescapeSlack(part.replace(/^\n/, '')) });
      return;
    }
    const seg = i % 2 === 1 ? '```' + part : part;
    seg.split('\n').forEach((line, j) => {
      if (j > 0) out.push({ kind: 'br' });
      inline(line, out);
    });
  });
  return out;
}
