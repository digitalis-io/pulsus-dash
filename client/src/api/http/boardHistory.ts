/** The routes of a board's history for `HttpApi`, loaded with its pages. */
import type { Client } from 'openapi-fetch';
import type { BoardHistoryApi, BoardVersionList } from '../boardHistory';
import type { paths } from '../gen/schema';
import { call, sig } from './contacts';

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
}
