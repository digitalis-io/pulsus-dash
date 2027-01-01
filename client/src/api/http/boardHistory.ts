/** The routes of a board's history for `HttpApi`, loaded with its pages. */
import type { Client } from 'openapi-fetch';
import type {
  BoardHistoryApi,
  BoardRestore,
  BoardRestorePreview,
  BoardVersionList,
} from '../boardHistory';
import type { components, paths } from '../gen/schema';
import { toBoard } from '../HttpApi';
import { BoardConflictError, type SaveResult } from '../types';
import { call, sig } from './contacts';

const RESTORE = '/api/dash/v1/boards/{uid}/versions/{n}/restore';

export class HttpBoardHistory implements BoardHistoryApi {
  constructor(private readonly client: Client<paths>) {}

  list(uid: string, before?: number, signal?: AbortSignal): Promise<BoardVersionList> {
    const query = before === undefined ? {} : { before };
    return call(() =>
      this.client.GET('/api/dash/v1/boards/{uid}/versions', {
        params: { path: { uid }, query },
        ...sig(signal),
      }),
    );
  }

  previewRestore(uid: string, n: number, signal?: AbortSignal): Promise<BoardRestorePreview> {
    return call(() => this.client.GET(RESTORE, { params: { path: { uid, n } }, ...sig(signal) }));
  }

  async restore(uid: string, n: number, etag: string, how: BoardRestore): Promise<SaveResult> {
    const header = { 'If-Match': `"${etag}"` };
    const r = await call(
      () => this.client.POST(RESTORE, { params: { path: { uid, n }, header }, body: how }),
      (current: components['schemas']['Board']) => new BoardConflictError(toBoard(current)),
    );
    return { board: toBoard(r.board), changed: r.changed };
  }
}
