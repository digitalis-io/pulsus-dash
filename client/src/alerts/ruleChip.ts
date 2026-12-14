/**
 * A linked rule's condition chip (ALR-092, #526 §4.3): the severity, the operator, the value in the
 * panel's format and `for`, as the list, the Inspector and (part B) the chart show it:
 * `⚠ SEV2 > 1.5 s · 5m`, `⚠ SEV3 inside 0.4k–1.6k · 10m`, `⚠ SEV2 increase 10% over 15m · 5m`,
 * `⚠ SEV2 no data for 10m`, `⚠ SEV1 burn 14.4× 1h/5m, 6× 6h/30m · 5m` (#684); another type is
 * `⚠ ‹SEV› ‹type›`. ` · for` is left out when 0.
 */
import type { RuleCondition } from './spec';

const SYMBOL: Readonly<Record<string, string>> = { above: '>', below: '<' };

/**
 * An overlay rule's head-spec condition as the wire carries it (verbatim, T16-035): a type that is
 * not a string is ''. The list's rows and the chart's chips read it (#526).
 */
export function overlayCondition(c: Readonly<Record<string, unknown>>): RuleCondition {
  return { ...c, type: typeof c['type'] === 'string' ? c['type'] : '' };
}

/** " · 5m" for a `for` other than 0 ("0", "0s", "0m", ""). */
const forPart = (forDur: string): string => (/^(0[a-z]*)?$/.test(forDur) ? '' : ` · ${forDur}`);

const num = (v: number | undefined, fmt: (v: number) => string): string =>
  v === undefined ? '?' : fmt(v);

/** "burn 14.4× 1h/5m, 6× 6h/30m": each pair's factor and windows. */
export function burnText(
  ws: readonly {
    readonly long: string;
    readonly short: string;
    readonly factor: number | string;
  }[],
): string {
  return `burn ${ws.map((w) => `${String(w.factor)}× ${w.long}/${w.short}`).join(', ')}`;
}

export function ruleChip(
  c: RuleCondition,
  sev: string,
  forDur: string,
  fmt: (v: number) => string,
): string {
  const head = `⚠ ${sev}`;
  const tail = forPart(forDur);
  switch (c.type) {
    case 'threshold':
      return `${head} ${SYMBOL[c.op ?? ''] ?? c.op ?? ''} ${num(c.value, fmt)}${tail}`;
    case 'range':
      return `${head} ${c.op ?? ''} ${num(c.low, fmt)}–${num(c.high, fmt)}${tail}`;
    case 'change': {
      const by = c.byMode === 'percent' ? `${String(c.by ?? '?')}%` : num(c.by, fmt);
      return `${head} ${c.op ?? ''} ${by} over ${c.over ?? '?'}${tail}`;
    }
    case 'noData':
      return `${head} no data for ${c.over ?? '?'}${tail}`;
    case 'sloBurn':
      return `${head} ${burnText(c.windows ?? [])}${tail}`;
    default:
      return `${head} ${c.type}`;
  }
}
