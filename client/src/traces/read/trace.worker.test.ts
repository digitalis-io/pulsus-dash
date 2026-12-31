/** unit:trace-worker-entry: the worker of traces starts and, until it reads any, says so. */
import { describe, expect, it, vi } from 'vitest';
import { APP_WORKERS } from '../../workers/urls';
import { serve } from './trace.worker';

describe('unit:trace-worker-entry', () => {
  it('is on the list of the application workers', () => {
    expect(APP_WORKERS.trace).toContain('trace.worker');
  });

  it('answers what it is sent with an error, never with silence', () => {
    const post = vi.fn();
    serve(post)();
    expect(post.mock.calls).toMatchObject([[{ t: 'error', error: { kind: 'notImplemented' } }]]);
  });
});
