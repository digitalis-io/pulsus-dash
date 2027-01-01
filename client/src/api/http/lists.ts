/** The two routes of lists of any size (T07-041) for `HttpApi`, loaded with the pages that have some. */
import type { Client } from 'openapi-fetch';
import { kindOfType } from '../../explore/metricKind';
import type { components, paths } from '../gen/schema';
import type {
  ListedName,
  ListedValue,
  ListPage,
  ListsApi,
  NamesRequest,
  ValuesRequest,
} from '../lists';
import type { PromAsk, PromMatcher } from '../promBrowse';
import { answer, bad, isCount, isObj, type Obj } from './answer';

type S = components['schemas'];

export const isText = (v: unknown): v is string => typeof v === 'string';

/** The items of a list, each as `good` says. */
export function items<T extends object>(
  b: Obj,
  key: string,
  good: (x: Obj & Partial<T>) => boolean,
): readonly T[] {
  const v = b[key];
  if (!Array.isArray(v) || !v.every((x) => isObj(x) && good(x as Obj & Partial<T>)))
    throw bad(`/${key}`);
  return v as T[];
}

export function texts(b: Obj, key: string): readonly string[] {
  const v = b[key];
  if (!Array.isArray(v) || !v.every(isText)) throw bad(`/${key}`);
  return v;
}

export function matchersOf(m: readonly PromMatcher[]): { matchers?: PromMatcher[] } {
  return m.length === 0
    ? {}
    : { matchers: m.map(({ label, op, value }) => ({ label, op, value })) };
}

export const askOf = (a: PromAsk) => ({
  ...matchersOf(a.matchers),
  ...(a.filters === undefined || a.filters.length === 0
    ? {}
    : { filters: a.filters.map(({ key, value }) => ({ name: key, value })) }),
  from: a.fromMs,
  to: a.toMs,
});

/** `o` without what is undefined. */
export const given = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

const REASONS = ['many', 'reading', 'slow', 'refused'] as const;
const isNumber = (v: unknown) => v === undefined || (isObj(v) && isCount(v['n']));

function pageOf<T extends object>(b: Obj, good: (x: Obj & Partial<T>) => boolean): ListPage<T> {
  const { listed, next, total, retry_at: retryAt } = b;
  if (listed !== 'all' && listed !== 'some') throw bad('/listed');
  if (!isNumber(total)) throw bad('/total');
  return {
    items: items<T>(b, 'items', (x) => typeof x['checked'] === 'boolean' && good(x)),
    listed,
    minFind: b['min_find'] === 3 ? 3 : 1,
    missing: texts(b, 'missing'),
    ...given({
      reason: REASONS.find((r) => r === b['reason']),
      total: total as ListPage<T>['total'],
      next: isText(next) ? next : undefined,
      retryAt: isCount(retryAt) ? retryAt : undefined,
      changed: b['changed'] === true ? true : undefined,
    }),
  };
}

export class HttpLists implements ListsApi {
  constructor(protected readonly client: Client<paths>) {}

  #post(
    what: 'names' | 'values',
    tenant: string,
    ask: NamesRequest | ValuesRequest,
    own: object,
    signal?: AbortSignal,
  ): Promise<Obj> {
    const { find, only, after, limit, wait, retry, page } = ask;
    const more = given({ find, only, after, limit, wait, retry, page, ...own });
    // What has a default needn't be sent, though the schema's types ask for it.
    const body = { lang: 'promql', ...askOf(ask), ...more } as unknown;
    return answer(() =>
      this.client.POST(`/api/dash/v1/lists/${what}` as '/api/dash/v1/lists/names', {
        params: { query: { tenant } },
        body: body as S['ListNamesRequest'],
        ...(signal === undefined ? {} : { signal }),
      }),
    );
  }

  async names(
    tenant: string,
    ask: NamesRequest,
    signal?: AbortSignal,
  ): Promise<ListPage<ListedName>> {
    const b = await this.#post('names', tenant, ask, { what: ask.what, types: ask.types }, signal);
    const page = pageOf<ListedName>(
      b,
      (x) => isText(x['name']) && isNumber(x['values']) && isNumber(x['series']),
    );
    if (ask.what === 'labels') return page;
    const items = page.items.map((m) => ({ ...m, type: kindOfType(m.type) ?? 'unknown' }));
    return { ...page, items };
  }

  async values(
    tenant: string,
    ask: ValuesRequest,
    signal?: AbortSignal,
  ): Promise<ListPage<ListedValue>> {
    const of = ask.of === undefined ? undefined : { name: ask.of };
    const b = await this.#post('values', tenant, ask, { of }, signal);
    return pageOf<ListedValue>(
      b,
      (x) => isText(x['value']) && isNumber(x['count']) && (of !== undefined || isText(x['label'])),
    );
  }
}
