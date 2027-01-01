/**
 * What is typed into the box of the find page (SRF-084), a shortcut for its controls: words, `field:value`, the id of a trace,
 * or a whole query. A word means that the name of the step contains it.
 */
import type { TraceKeyAttribute } from '../../../api/traces';
import { conditionText } from '../../../traces/query/edit';
import { takes, type Field } from '../../../traces/query/field';
import type { Bound, Condition } from '../../../traces/query/read';
import { valueOf, type Value, type ValueType } from '../../../traces/query/value';

export type Typed =
  | { readonly to: 'trace'; readonly id: string }
  | { readonly to: 'query'; readonly text: string }
  | { readonly to: 'conditions'; readonly conditions: readonly Condition[] };

const OWN = ['name', 'kind', 'status', 'duration'] as const;
const TYPES: readonly ValueType[] = ['string', 'int', 'float', 'bool'];

function fieldOf(name: string, tags: readonly TraceKeyAttribute[]): Field {
  const own = OWN.find((o) => o === name);
  if (own !== undefined) return { intrinsic: own };
  const [is, ...more] = tags.filter((t) => t.key === name);
  return is !== undefined && more.length === 0 ? is : { scope: 'any', key: name };
}

/** `>2s`, `<=5`. */
function sizeOf(text: string): readonly [side: 'min' | 'max', bound: Bound] | null {
  const [, sign = '', size = ''] = /^([<>]=?)(.+)$/.exec(text) ?? [];
  const value = (['duration', 'int', 'float'] as const)
    .map((t) => valueOf(t, size))
    .find((v) => v !== null);
  if (value == null) return null;
  return [sign.startsWith('>') ? 'min' : 'max', { value, closed: sign.length === 2 }];
}

function conditionOf(word: string, tags: readonly TraceKeyAttribute[]): Condition {
  // `http://…` is a word, not a field with a value.
  const [, name = '', rest = ''] = /^([^\s:"]+):(?!\/\/)(.+)$/.exec(word) ?? [];
  const plain = (x: string): string => (/^".*"$/.test(x) ? x.slice(1, -1) : x);
  if (name !== '') {
    const field = fieldOf(name, tags);
    const size = sizeOf(rest);
    if (size !== null) {
      const c: Condition = { kind: 'range', field, [size[0]]: size[1] };
      if (conditionText(c) !== null) return c;
    }
    // A number may be there as a text or as a number: either will do.
    const types: readonly ValueType[] = 'intrinsic' in field ? ['string', 'keyword'] : TYPES;
    const quoted = rest.startsWith('"');
    const values = types
      .filter((t) => t === 'string' || !quoted)
      .map((t) => valueOf(t, plain(rest)))
      .filter((v): v is Value => v !== null && takes(field, v))
      .filter((v, _, all) => v.type !== 'float' || !all.some((o) => o.type === 'int'));
    if (values.length > 0) return { kind: 'is', field, not: false, values };
  }
  return { kind: 'contains', field: { intrinsic: 'name' }, not: false, text: plain(word) };
}

export function typedAs(text: string, tags: readonly TraceKeyAttribute[]): Typed | null {
  const own = text.trim();
  if (own === '') return null;
  if (/^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i.test(own) && !/^0+$/.test(own))
    return { to: 'trace', id: own.toLowerCase() };
  if (own.startsWith('{')) return { to: 'query', text: own };
  // Spaces within quotes belong to the word.
  const words = own.match(/(?:"[^"]*"|[^\s"])+/g) ?? [];
  const conditions = words.map((w) => conditionOf(w, tags));
  const some = conditions.filter((c) => conditionText(c) !== null);
  return some.length === 0 ? null : { to: 'conditions', conditions: some };
}
