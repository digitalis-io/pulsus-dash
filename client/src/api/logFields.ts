/** The fields of log lines (T07-033): what `POST /query/logql/fields` and `/field-values` are asked and answer. */
import type { components } from './gen/schema';
import type { LabelFilter } from './types';

type S = components['schemas'];

export type LogField = Readonly<S['LogField']>;
export type LogFieldValue = Readonly<S['LogFieldValue']>;
export type LogSample = Readonly<S['LogSample']>;
export type LogFieldSource = S['LogFieldSource'];
export type LogFieldsReason = NonNullable<S['LogqlFieldValuesResponse']['reason']>;

export interface LogFieldsRequest {
  readonly query: string;
  readonly fromMs: number;
  readonly toMs: number;
  /** The label filters (#193); absent or [] = none. */
  readonly filters?: readonly LabelFilter[];
}

export interface LogFieldsResult {
  readonly sample: LogSample;
  /** The field that holds the level; null when the lines have none. */
  readonly level: Readonly<S['LogLevelField']> | null;
  /** The most useful to filter by first. */
  readonly fields: readonly LogField[];
  /** There are more fields than those listed. */
  readonly moreFields: boolean;
}

export interface LogFieldValuesRequest extends LogFieldsRequest {
  readonly field: string;
  readonly source: LogFieldSource;
  readonly limit: number;
}

export interface LogFieldValuesResult {
  readonly values: readonly LogFieldValue[];
  /** The lines looked at, of this question: what the counts are about unless `exact`. */
  readonly sample: LogSample;
  /** Counted over all lines, not over a sample. */
  readonly exact: boolean;
  /** Why not. */
  readonly reason: LogFieldsReason | null;
  /** The lines that the counts are about; null when all were counted, but not how many they are. */
  readonly lines: number | null;
  /** The field has more values than those listed. */
  readonly more: boolean;
}

export interface LogFieldsApi {
  /** Errors as `queryLogs`; `detail.hint.reason` `too_many_streams`: only a narrower selector helps. */
  fields(tenant: string, req: LogFieldsRequest, signal?: AbortSignal): Promise<LogFieldsResult>;
  values(
    tenant: string,
    req: LogFieldValuesRequest,
    signal?: AbortSignal,
  ): Promise<LogFieldValuesResult>;
}
