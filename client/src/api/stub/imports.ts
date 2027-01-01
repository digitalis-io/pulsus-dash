/**
 * The stub's answers to the importer (#888): the routes of `docs/server/boards-api.md` that `import/run.ts` asks,
 * over the stub's own boards, folders and rules, with the server's rules of imports. In memory, as they are.
 */
import type { Api } from '../Api';
import {
  BoardConflictError,
  isApiError,
  PERSONAL_FOLDER,
  ROOT_FOLDER,
  type Board,
  type BoardSpec,
  type VariableValuesRequest,
} from '../types';

interface Source {
  readonly key: string;
  readonly hash: string;
  readonly name: string;
  readonly converter: number;
  readonly report: unknown;
}
interface Import extends Source {
  readonly version: number;
  readonly created_at: string;
}
interface Body {
  readonly spec: BoardSpec;
  readonly folder?: string;
  readonly import?: Source & { readonly again?: boolean };
  readonly keys?: readonly string[];
  readonly title: string;
  readonly parent: string;
}

const refused = (
  status: number,
  code: string,
  message: string,
  more: Readonly<Record<string, unknown>> = {},
): Response => Response.json({ error: { code, message, ...more } }, { status });

/** An error of the stub as the server's answer. */
function answerOf(e: unknown): Response {
  if (isApiError(e, 'notFound')) return refused(404, 'not_found', e.message);
  if (e instanceof BoardConflictError) return refused(409, 'conflict', e.message);
  if (isApiError(e, 'invalid'))
    return refused(400, 'invalid', e.message, {
      fields: e.fields.map((f) => ({ pointer: f.pointer, message_key: f.messageKey })),
    });
  if (isApiError(e, 'network')) throw new TypeError(e.message);
  return refused(500, 'internal', e instanceof Error ? e.message : String(e));
}

const view = (b: Board): Readonly<Record<string, unknown>> => ({
  uid: b.uid,
  title: b.title,
  version: b.version,
  etag: b.etag,
  spec: b.spec,
});

export class StubImports {
  /** Each board's imports, the newest last. */
  private readonly records = new Map<string, Import[]>();
  private readonly api: Api;
  private readonly tenant: string;
  private readonly now: () => number;

  constructor(api: Api, tenant: string, now: () => number) {
    this.api = api;
    this.tenant = tenant;
    this.now = now;
  }

  async answer(r: Request): Promise<Response> {
    const url = new URL(r.url);
    const path = url.pathname.replace('/api/dash/v1/', '').split('/');
    const sent = await r.text();
    const body = (sent === '' ? {} : JSON.parse(sent)) as Body;
    try {
      return await this.route(`${r.method} ${path[0] ?? ''}`, path, url, body, r.headers);
    } catch (e) {
      return answerOf(e);
    }
  }

  private async route(
    what: string,
    [, uid = '', part = '']: readonly string[],
    url: URL,
    body: Body,
    headers: Headers,
  ): Promise<Response> {
    const { api, tenant } = this;
    switch (what) {
      case 'GET board-tree':
        return Response.json(await api.getBoardTree(tenant));
      case 'POST folders':
        return Response.json(await api.createFolder(tenant, body.title, body.parent), {
          status: 201,
        });
      case 'DELETE folders':
        return Response.json(await api.deleteFolder(tenant, uid));
      case 'POST board-imports':
        return Response.json({ items: await this.lookup(body.keys ?? []) });
      case 'POST variables': {
        const q = body as unknown as VariableValuesRequest & { from: number; to: number };
        const v = await api.variableValues(tenant, { ...q, fromMs: q.from, toMs: q.to });
        return Response.json({ values: v.values, completeness: { truncated: v.truncated } });
      }
      case 'GET alerting': {
        const [board, folder] = [url.searchParams.get('board'), url.searchParams.get('folder')];
        const { items } = await api.listAlertRules({
          ...(board === null ? {} : { board }),
          ...(folder === null ? {} : { folder }),
        });
        return Response.json({ items });
      }
      case 'POST boards':
        return this.create(body);
      case 'GET boards': {
        const b = await api.getBoard(tenant, uid);
        if (part === '') return Response.json(view(b));
        const last = this.records.get(uid)?.at(-1);
        return last === undefined
          ? refused(404, 'not_found', `board ${uid} not found`)
          : Response.json(last);
      }
      case 'PUT boards':
        return this.replace(uid, body, headers);
      case 'DELETE boards':
        await api.deleteBoard(tenant, uid, etagOf(headers));
        return new Response(null, { status: 204 });
    }
    return refused(404, 'not_found', `stub: no route ${what}`);
  }

  private keep(uid: string, version: number, s: Source): void {
    const { key, hash, name, converter, report } = s;
    const created_at = new Date(this.now()).toISOString();
    const all = this.records.get(uid) ?? [];
    all.push({ key, hash, name, converter, report, version, created_at });
    this.records.set(uid, all);
  }

  /** The file that a version was imported from. */
  nameOf(uid: string, version: number): string | undefined {
    return this.records.get(uid)?.find((r) => r.version === version)?.name;
  }

  private async lookup(keys: readonly string[]): Promise<Readonly<Record<string, unknown>>[]> {
    const { boards } = await this.api.getBoardTree(this.tenant);
    const out: Readonly<Record<string, unknown>>[] = [];
    for (const { uid, folder } of boards) {
      const last = this.records.get(uid)?.at(-1);
      if (last === undefined || !keys.includes(last.key)) continue;
      const { title, etag, version } = await this.api.getBoard(this.tenant, uid);
      const { key, hash, converter } = last;
      const edited = version !== last.version;
      out.push({ key, hash, converter, uid, title, folder, etag, edited });
    }
    return out;
  }

  /** Whether a folder is Personal, or in it. */
  private async personal(folder: string): Promise<boolean> {
    const { folders } = await this.api.getBoardTree(this.tenant);
    let at = folder;
    while (at !== ROOT_FOLDER && at !== PERSONAL_FOLDER)
      at = folders.find((f) => f.uid === at)?.parent ?? ROOT_FOLDER;
    return at === PERSONAL_FOLDER;
  }

  private async create({ spec, folder = ROOT_FOLDER, import: from }: Body): Promise<Response> {
    if (from !== undefined && from.again !== true) {
      const personal = await this.personal(folder);
      for (const k of await this.lookup([from.key]))
        if ((await this.personal(String(k['folder']))) === personal)
          return refused(409, 'conflict', 'imported already', {
            hint: { reason: 'imported', uid: k['uid'] },
          });
    }
    const b = await this.api.createBoard(this.tenant, spec, folder);
    if (from !== undefined) this.keep(b.uid, b.version, from);
    return Response.json(view(b), { status: 201 });
  }

  private async replace(uid: string, body: Body, headers: Headers): Promise<Response> {
    const head = await this.api.getBoard(this.tenant, uid);
    const last = this.records.get(uid)?.at(-1);
    if (body.import !== undefined && last?.version !== head.version)
      return refused(409, 'conflict', 'edited since its import', { hint: { reason: 'edited' } });
    const r = await this.api.saveBoard(this.tenant, uid, etagOf(headers), body.spec);
    if (r.changed && body.import !== undefined) this.keep(uid, r.board.version, body.import);
    return Response.json({ board: view(r.board), changed: r.changed });
  }
}

const etagOf = (h: Headers): string => (h.get('If-Match') ?? '').replaceAll('"', '');
