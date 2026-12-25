/**
 * The functions whose value takes in every sample of their window. Not `irate`, `idelta`, `last_over_time` and
 * `first_over_time`, which read one or two, nor `delta`, which compares its ends: a peak in the rest is lost.
 */
const COVERING =
  /^(rate|increase|rate_counter|bytes_rate|changes|resets|deriv|(avg|min|max|sum|count|quantile|stddev|stdvar|mad|present|absent|bytes)_over_time)$/;

/** The function called with the window at `i` of `text`: the name before the nearest open parenthesis. */
function callerOf(text: string, i: number): string {
  let depth = 0;
  for (let k = i - 1; k >= 0; k--) {
    if (text[k] === ')') depth++;
    else if (text[k] === '(' && depth-- === 0) return /(\w*)\s*$/.exec(text.slice(0, k))?.[1] ?? '';
  }
  return '';
}

/**
 * Whether every window of a query is `$__interval` or `$__rate_interval` and read whole (`COVERING`, #849,
 * T07 §4.3), so that its value covers the step however long: bars of it have few steps. Any other query, and any
 * doubt (a function not known here, a variable outside a string, a plain selector, a subquery, a bare counter that the server may rate),
 * is false: its bars have a line's steps, merged by the highest, or a short peak would be lost. A LogQL
 * text without a window is true: its bars are the log volume.
 */
export function perStep(text: string, lang: 'promql' | 'logql'): boolean {
  const bare = text
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|#.*/g, (s) =>
      s.startsWith('#') ? '' : '""',
    )
    .replace(/\$\{(\w+)\}/g, '$$$1')
    // A selector's matchers; one without a name keeps a name's place.
    .replace(/([\w:]?)\s*\{[^{}]*\}/g, (_, name: string) => (name === '' ? ' x' : name));
  const windows = bare.match(/\[[^\]]*\]/g) ?? [];
  const rest = bare.replace(/\[[^\]]*\]/g, '[');
  if (rest.includes('$') || !windows.every((w) => /^\[\s*\$__(rate_)?interval\s*\]$/.test(w))) {
    return false;
  }
  for (let i = rest.indexOf('['); i >= 0; i = rest.indexOf('[', i + 1)) {
    if (!COVERING.test(callerOf(rest, i))) return false;
  }
  if (lang === 'logql') return true;
  // Without label lists and keywords, a name that is neither called nor has a window is a plain selector.
  const names = rest
    .replace(/\b(by|without|on|ignoring|group_left|group_right)\s*\([^()]*\)/gi, ' ')
    .replace(/\b(and|or|unless|atan2|bool|offset|inf|nan|group_left|group_right)\b/gi, ' ')
    .match(/(?<![\w.:])[a-z_:][\w:]*(?!\s*[([\w:])/gi);
  return windows.length > 0 && names === null;
}
