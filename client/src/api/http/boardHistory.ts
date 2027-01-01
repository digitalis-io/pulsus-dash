/** The routes of a board's history for `HttpApi`, loaded with its pages. */
import type { Client } from 'openapi-fetch';
import type { BoardHistoryApi, BoardVersionList } from '../boardHistory';
import type { paths } from '../gen/schema';

export class HttpBoardHistory implements BoardHistoryApi {
  constructor(_: Client<paths>) {}

  list(): Promise<BoardVersionList> {
    return Promise.reject(new Error('not built'));
  }
}
