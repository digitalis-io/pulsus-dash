/**
 * Silences (ADR-0098; `docs/server/silences.md#the-api`): what holds messages about alerts back, and until when. The pages that
 * need them load the client's half with them (`Api.silences`).
 */
import type { components } from './gen/schema';
import { ApiError } from './types';

type S = components['schemas'];

export type SilenceScope = Readonly<S['SilenceScope']>;
export type SilenceSchedule = Readonly<S['SilenceSchedule']>;
export type SilenceRepeat = Readonly<S['SilenceRepeat']>;
export type SilenceWindow = Readonly<S['SilenceWindow']>;
export type SilenceInput = Readonly<S['SilenceInput']>;
export type SilenceRef = Readonly<S['SilenceRef']>;
export type Silence = Readonly<S['Silence']>;
export type SilenceSaved = Readonly<S['SilenceSaved']>;
export type SilenceChanged = Readonly<S['SilenceChanged']>;
export type SilencePreview = Readonly<S['SilencePreview']>;
export type SilenceWarning = SilencePreview['warnings'][number];
export type SilenceLabels = Readonly<S['SilenceLabels']>;
export type SilenceState = Silence['state'];
/** `at`: the server's clock as it answered, when it said so. */
export type SilencePage = Readonly<S['SilenceList']> & { readonly at?: number };

/**
 * Errors: `invalid` with `fields` (the reason is a `messageKey` such as `silence.too_long`), `conflict` with the reason in
 * `detail.hint.reason`, `forbidden`, `notFound`, `unavailable`. A refusal writes nothing.
 */
export interface SilencesApi {
  /** Those that are not over, the first to end first; or those of `state`. */
  list(
    q: {
      readonly state?: readonly SilenceState[];
      readonly limit?: number;
      readonly cursor?: string;
    },
    signal?: AbortSignal,
  ): Promise<SilencePage>;
  get(uid: string, signal?: AbortSignal): Promise<Silence>;
  /** What it would cover now; with the `uid` of one that is not over, as a change of that one. Writes nothing. */
  preview(body: SilenceInput, signal?: AbortSignal): Promise<SilencePreview>;
  /** With a `uid` of the caller's it can be sent again: the second is a `conflict`, `silence.uid.taken`. */
  create(body: SilenceInput): Promise<SilenceSaved>;
  /** `SilenceStaleError` when `etag` isn't the silence's any more. */
  update(uid: string, etag: string, body: SilenceInput): Promise<SilenceSaved>;
  /** `window`: only the time in progress; a repeating one comes back. */
  end(uid: string, which: 'window' | 'all'): Promise<SilenceChanged>;
  /** Counted from its end; done once, as it only holds for `etag`. */
  extend(uid: string, etag: string, minutes: number): Promise<SilenceChanged>;
  /** The labels that alerts have now, or the values of one, the most frequent first; `q`: only those with this text in them. */
  labels(name?: string, signal?: AbortSignal, q?: string): Promise<SilenceLabels>;
}

/** Somebody changed the silence since it was read; `current` is how it is now. Nothing was written. */
export class SilenceStaleError extends ApiError {
  readonly current: Silence;

  constructor(current: Silence) {
    super('conflict', 'the silence was changed since it was read');
    this.name = 'SilenceStaleError';
    this.current = current;
  }
}
