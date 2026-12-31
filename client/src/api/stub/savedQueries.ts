/** The stub's saved queries, in memory, with the server's rules (`docs/server/saved-queries.md`). */
import type {
  SavedQueriesApi,
  SavedQuery,
  SavedQueryArea,
  SavedQueryChange,
  SavedQueryLang,
  SavedQueryList,
  SavedQueryNew,
  SavedQuerySpec,
  SavedQuerySummary,
} from '../savedQueries';
import { ApiError } from '../types';

const MOST = 500;
const TITLE_MAX = 200;
const TEXT_MAX = 65_536;

/** Who asks. */
export interface StubPerson {
  readonly id: string;
  readonly author: SavedQuery['updated_by'];
}
/** `owner` null: Shared. */
type Row = Omit<SavedQuery, 'area'> & { readonly owner: string | null };

function refuse(pointer: string, key: string): never {
  const messageKey = `savedQueries.${key}`;
  throw new ApiError('invalid', 'request is not valid', { fields: [{ pointer, messageKey }] });
}
/** Refused, with how it is now (`currentOf`). */
const stale = (current: SavedQuery): ApiError =>
  Object.assign(new ApiError('conflict', 'the saved query was changed since it was read'), {
    current,
  });
const gone = (): ApiError => new ApiError('notFound', 'saved query not found');

function titleOf(raw: string): string {
  const title = raw.trim();
  if (title === '') refuse('/title', 'title.required');
  if (Array.from(title).length > TITLE_MAX) refuse('/title', 'title.tooLong');
  if (/\p{Cc}/u.test(title)) refuse('/title', 'title.invalid');
  return title;
}

function checkSpec(spec: SavedQuerySpec): void {
  for (const [i, { text }] of spec.queries.entries())
    if (/^[\s\u0085]*$/.test(text)) refuse(`/spec/queries/${String(i)}/text`, 'text.required');
  const all = spec.queries.map((x) => x.text).join('');
  if (new TextEncoder().encode(all).length > TEXT_MAX) refuse('/spec/queries', 'text.tooLong');
}

export class StubSavedQueries implements SavedQueriesApi {
  private readonly rows = new Map<string, Row>();
  private clock = 0;

  constructor(
    private readonly now: () => number,
    /** Tests put somebody else here to act for them. */
    public person: StubPerson,
    private readonly isPrivate: boolean,
  ) {}

  list(lang: SavedQueryLang): Promise<SavedQueryList> {
    return this.answer(() => ({
      items: [...this.rows.values()]
        .filter((r) => r.spec.lang === lang && this.sees(r))
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))
        .map((r): SavedQuerySummary => {
          const { spec, ...rest } = this.view(r);
          const text = Array.from(spec.queries[0]?.text ?? '')
            .slice(0, 300)
            .join('');
          return { ...rest, lang: spec.lang, text, queries: spec.queries.length };
        }),
      private: this.isPrivate,
    }));
  }

  get(uid: string): Promise<SavedQuery> {
    return this.answer(() => this.view(this.row(uid)));
  }

  create(q: SavedQueryNew): Promise<SavedQuery> {
    return this.answer(() => {
      const title = titleOf(q.title);
      checkSpec(q.spec);
      if (this.rows.has(q.uid))
        throw new ApiError('conflict', 'the uid is taken', {
          detail: { hint: { reason: 'uid_taken' } },
        });
      const owner = this.into(q.area);
      return this.put({ uid: q.uid, title, owner, spec: q.spec }, this.now());
    });
  }

  update(uid: string, etag: string, c: SavedQueryChange): Promise<SavedQuery> {
    return this.answer(() => {
      const title = c.title === undefined ? undefined : titleOf(c.title);
      if (c.spec !== undefined) checkSpec(c.spec);
      const r = this.at(uid, etag);
      if (c.spec !== undefined && c.spec.lang !== r.spec.lang) refuse('/spec/lang', 'lang.fixed');
      const isMoved = c.area !== undefined && c.area !== this.view(r).area;
      const next = {
        uid,
        title: title ?? r.title,
        owner: isMoved ? this.into(c.area) : r.owner,
        spec: c.spec ?? r.spec,
      };
      const isSame =
        !isMoved && next.title === r.title && JSON.stringify(next.spec) === JSON.stringify(r.spec);
      return isSame ? this.view(r) : this.put(next, Number(r.etag) + 1);
    });
  }

  remove(uid: string, etag: string): Promise<void> {
    return this.answer(() => {
      this.at(uid, etag);
      this.rows.delete(uid);
    });
  }

  private sees(r: Row): boolean {
    return r.owner === null || r.owner === this.person.id;
  }

  private row(uid: string): Row {
    const r = this.rows.get(uid);
    if (r === undefined || !this.sees(r)) throw gone();
    return r;
  }

  private at(uid: string, etag: string): Row {
    const r = this.row(uid);
    if (r.etag !== etag) throw stale(this.view(r));
    return r;
  }

  /** The owner of what comes into `area`, when there is room for one more. */
  private into(area: SavedQueryArea): string | null {
    const owner = area === 'shared' ? null : this.person.id;
    if ([...this.rows.values()].filter((r) => r.owner === owner).length >= MOST)
      refuse('/area', 'tooMany');
    return owner;
  }

  private put(q: Pick<Row, 'uid' | 'title' | 'owner' | 'spec'>, etag: number): SavedQuery {
    this.clock = Math.max(this.clock + 1, this.now());
    const r: Row = {
      ...structuredClone(q),
      etag: String(etag),
      updated_at: new Date(this.clock).toISOString(),
      updated_by: this.person.author,
    };
    this.rows.set(q.uid, r);
    return this.view(r);
  }

  private view({ owner, ...r }: Row): SavedQuery {
    return structuredClone({ ...r, area: owner === null ? 'shared' : 'personal' });
  }

  /** As the server: every refusal is a rejection. */
  private answer<T>(f: () => T): Promise<T> {
    return Promise.resolve().then(f);
  }
}
