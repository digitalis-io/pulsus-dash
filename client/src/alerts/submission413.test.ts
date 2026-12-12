/**
 * A 413 is an answer (#527 review r1 #1): the server read the request and refused it, so a first
 * attempt goes back to an editable idle with the error, and a retry is unresolved.
 */
import { act, renderHook } from '@testing-library/react';
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from '../api/gen/schema';
import { HttpApi } from '../api/HttpApi';
import { isApiError } from '../api/types';
import type { AlertRuleSpec } from './spec';
import { useSubmission } from './submission';

const SPEC = { title: 'x' } as unknown as AlertRuleSpec;

const tooLarge = (): Response =>
  new Response(JSON.stringify({ error: { code: 'invalid', message: 'request body too large' } }), {
    status: 413,
    headers: { 'Content-Type': 'application/json' },
  });

/** An HttpApi whose answers are scripted: a Response, or an Error thrown by fetch. */
function scriptedApi(...answers: (Response | Error)[]): HttpApi {
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: () => {
      const a = answers.shift();
      if (a === undefined || a instanceof Error) return Promise.reject(a ?? new Error('none left'));
      return Promise.resolve(a);
    },
  });
  return new HttpApi(client);
}

const clocks = { mono: () => 1_000, wall: () => Date.UTC(2026, 11, 12) };

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('413 on rule creates (#527 review r1 #1)', () => {
  it('HttpApi answers 413 as an answered refusal, on the create and the batch', async () => {
    for (const call of [
      (a: HttpApi) => a.createAlertRule(SPEC, 'k'),
      (a: HttpApi) => a.createAlertRules([SPEC], 'k'),
      (a: HttpApi) => a.saveAlertRule('r1', '1', SPEC),
    ]) {
      const e = await call(scriptedApi(tooLarge())).then(
        () => null,
        (x: unknown) => x,
      );
      expect(isApiError(e, 'invalid')).toBe(true);
      expect(isApiError(e, 'unknown')).toBe(false);
    }
  });

  it('a first attempt answered 413 is editable idle with the error', async () => {
    const api = scriptedApi(tooLarge());
    const h = renderHook(() =>
      useSubmission((b: AlertRuleSpec, k) => api.createAlertRule(b, k), clocks),
    );
    act(() => {
      h.result.current.submit(SPEC);
    });
    await settle();
    expect(h.result.current.state).toEqual({ phase: 'idle' });
    expect(isApiError(h.result.current.error, 'invalid')).toBe(true);
  });

  it('a retry answered 413 is unresolved', async () => {
    const api = scriptedApi(new TypeError('Failed to fetch'), tooLarge());
    const h = renderHook(() =>
      useSubmission((b: AlertRuleSpec, k) => api.createAlertRule(b, k), clocks),
    );
    act(() => {
      h.result.current.submit(SPEC);
    });
    await settle();
    expect(h.result.current.state.phase).toBe('pending');
    act(() => {
      h.result.current.retry();
    });
    await settle();
    expect(h.result.current.state.phase).toBe('unresolved');
  });
});
