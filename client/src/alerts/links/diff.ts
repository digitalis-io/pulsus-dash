/**
 * The diff of a link's two sides (#674 §3.3; ALR-096 AC 2): a longest common subsequence over
 * tokens, so a changed range shows as its token (`5m` → `1m`), not as the whole text. Tokens are
 * the runs between whitespace and PromQL/LogQL punctuation, and those separators themselves.
 * Adjacent parts of a kind are merged. Past `MAX_PAIRS` token pairs the table would be too large
 * for a dialog: the rule side is one deleted part and the panel side one added part.
 */

export interface DiffPart {
  readonly kind: 'same' | 'del' | 'add';
  readonly text: string;
}

/** The most token pairs the table is built for (4 M cells). */
export const MAX_PAIRS = 4_000_000;

const SPLIT = /(\s+|[()[\]{},=!~<>+\-*/^"'|])/;

function tokens(s: string): string[] {
  return s.split(SPLIT).filter((t) => t !== '');
}

/** Appends `text` of `kind` to `parts`, merged with a last part of the same kind. */
function push(parts: DiffPart[], kind: DiffPart['kind'], text: string): void {
  const last = parts.at(-1);
  if (last !== undefined && last.kind === kind)
    parts[parts.length - 1] = { kind, text: last.text + text };
  else parts.push({ kind, text });
}

/** The rule side (same and deleted parts) and the panel side (same and added parts). */
export function textDiff(
  a: string,
  b: string,
): { readonly rule: DiffPart[]; readonly panel: DiffPart[] } {
  if (a === b) return { rule: [{ kind: 'same', text: a }], panel: [{ kind: 'same', text: b }] };
  const x = tokens(a);
  const y = tokens(b);
  if (x.length * y.length > MAX_PAIRS) {
    return { rule: [{ kind: 'del', text: a }], panel: [{ kind: 'add', text: b }] };
  }
  const n = x.length;
  const m = y.length;
  // lcs[i * (m + 1) + j]: the LCS length of x[i:] and y[j:].
  const lcs = new Uint32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * (m + 1) + j] =
        x[i] === y[j]
          ? (lcs[(i + 1) * (m + 1) + j + 1] ?? 0) + 1
          : Math.max(lcs[(i + 1) * (m + 1) + j] ?? 0, lcs[i * (m + 1) + j + 1] ?? 0);
    }
  }
  const rule: DiffPart[] = [];
  const panel: DiffPart[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const xi = x[i] ?? '';
    const yj = y[j] ?? '';
    if (xi === yj) {
      push(rule, 'same', xi);
      push(panel, 'same', yj);
      i++;
      j++;
    } else if ((lcs[(i + 1) * (m + 1) + j] ?? 0) >= (lcs[i * (m + 1) + j + 1] ?? 0)) {
      push(rule, 'del', xi);
      i++;
    } else {
      push(panel, 'add', yj);
      j++;
    }
  }
  for (; i < n; i++) push(rule, 'del', x[i] ?? '');
  for (; j < m; j++) push(panel, 'add', y[j] ?? '');
  return { rule, panel };
}
