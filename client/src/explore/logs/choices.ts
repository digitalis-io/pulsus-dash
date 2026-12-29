/**
 * What the log page offers when a query can't be answered as it stands (concept of the query pages, "States"): places to
 * look in when it reads too much, the last filter when nothing is found, a fix for a text that isn't finished.
 */
import { isApiError } from '../../api/types';
import type { LogFieldsResult } from '../../api/logFields';
import type { KnownFields } from '../../editor/lang/logql/box';
import { chipsOf, type Chip } from '../../editor/lang/logql/chips';
import { editQuery, type FieldRef } from '../../editor/lang/logql/edit';
import { readQuery } from '../../editor/lang/logql/read';

/** Labels to choose a place by, the best first. */
const PLACES = [
  'service_name',
  'service',
  'app',
  'job',
  'namespace',
  'container',
  'host',
  'instance',
  'pod',
  'env',
  'cluster',
] as const;

/** The label to choose a value of: the best that is there and that the query doesn't pin down already. */
export function placeLabel(labels: readonly string[], text: string): string | null {
  const pinned = new Set(
    chipsOf(text)
      .filter((c) => c.kind === 'label' && !c.not && c.values?.length === 1)
      .map((c) => c.field),
  );
  const free = labels.filter((l) => !pinned.has(l));
  return PLACES.find((p) => free.includes(p)) ?? free.find((l) => l !== 'level') ?? null;
}

/** What was too much: the streams, of any time range, or something that a shorter time helps with. */
export function refusedFor(e: unknown): 'streams' | 'size' | null {
  if (!isApiError(e)) return null;
  if (e.kind === 'timeout') return 'size';
  if (e.kind !== 'tooBroad') return null;
  const reason = e.detail.hint?.['reason'];
  return reason === 'too_many_streams' || /\bstreams?\b/.test(e.message) ? 'streams' : 'size';
}

/** The last filter of a query that can go, and the query without it; null without one. */
export function lastFilter(text: string): { readonly chip: Chip; readonly without: string } | null {
  for (const chip of chipsOf(text).toReversed()) {
    if (!chip.can.includes('remove') || !['label', 'field', 'text'].includes(chip.kind)) continue;
    const r = editQuery(text, { do: 'remove', at: chip });
    if (r.ok) return { chip, without: r.text };
  }
  return null;
}

/** The query without what it asks of a field, so that the values it leaves out are counted too. */
export function withoutField(text: string, { name, source, parsers }: FieldRef): string {
  const r = editQuery(text, { do: 'only', field: { name, source, parsers }, values: [] });
  return r.ok ? r.text : text;
}

/** A text whose selector isn't closed, with the bracket put in; null for any other. */
export function closed(text: string): string | null {
  const { selector } = readQuery(text);
  if (selector === null || selector.closed || selector.items.some((i) => i.kind === 'hand')) {
    return null;
  }
  return `${text.slice(0, selector.to)}}${text.slice(selector.to)}`;
}

/** The fields as the search box takes them. */
export function knownOf(answer: LogFieldsResult): KnownFields {
  const { level, sample, fields, moreFields } = answer;
  return {
    fields,
    ...(level === null ? {} : { level }),
    complete: sample.exact && !moreFields,
  };
}

/** Before any query: only the labels can be known, and none of them is the level's for certain. */
export const knownLabels = (labels: readonly string[]): KnownFields => ({
  fields: labels
    .filter((name) => !/level|severity/i.test(name))
    .map((name) => ({ name, source: 'label', parsers: [], type: 'string', lines: 0, values: [] })),
  complete: false,
});
