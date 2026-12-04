/**
 * #611 (T05-013): every engine failure sink passes through `engineReason`. A stored reason an
 * older build left (its error's text) is replaced on read, its count kept, before the retry's log
 * line and `data-engine-reason`; a failed engine or probe import reaches the route, the log and
 * the session flag as a category.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeEngine } from '../test/fakeEngine';
import { eagerLoader } from './bootChain';
import { engineReason } from './reason';
import { RoutingEngine } from './route';
import { canvas2dReason, type Probe } from './select';

const KEY = 'pulsus-dash.engine-failed';
const REASON_KEY = 'pulsus-dash.engine-failed-reason';
const SENTINELS = ['SENTINEL_LABEL_job=checkout', 'SENTINEL_TOKEN_s3cr3t', '/src/SENTINEL/path.rs'];
const LEGACY = `mt: engine status worker error: ${SENTINELS.join(' ')}`;
const PAGE: Probe = {
  search: '',
  buildFlag: undefined,
  isolated: true,
  offscreen: true,
  webgpu: true,
  webgl2: true,
  waitAsync: true,
  failedThisSession: true,
};

async function failFlag(): Promise<typeof import('./failFlag')> {
  vi.resetModules();
  return import('./failFlag');
}

/** A routing frame on `load`; its host's `data-engine-reason` once settled. */
async function frameReason(
  load: () => Promise<never>,
  o: { retrying?: string } = {},
): Promise<string | null> {
  const engine = new RoutingEngine(load, fakeEngine(), o);
  const host = document.createElement('div');
  const canvas = document.createElement('canvas');
  host.append(canvas);
  document.body.append(host);
  engine
    .createFrame(canvas, { timeZone: 'UTC', keyTarget: null })
    .setSpec({ kind: 'line', title: 'T', unit: { kind: 'none' } });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return host.getAttribute('data-engine-reason');
}

beforeEach(() => {
  sessionStorage.clear();
});
afterEach(() => {
  sessionStorage.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('engineReason', () => {
  it('keeps categories and the boot chain’s tier list; anything else is error', () => {
    for (const ok of [
      'panic',
      'device-lost:unknown',
      'restore-failed',
      'engine-trap',
      'engine status timeout',
      'engine status 4',
      'mt: engine status worker-error; mt-webgl2: engine status 4; st-webgl2: startup-error',
      'surface',
    ]) {
      expect(engineReason(ok)).toBe(ok);
    }
    for (const bad of [
      LEGACY,
      `engine status 4 (${SENTINELS[0] ?? ''})`,
      'mt: boom',
      'Failed to fetch dynamically imported module: https://x.invalid/a.js',
      undefined,
      42,
    ]) {
      expect(engineReason(bad)).toBe('error');
    }
  });
});

describe('a legacy stored reason (#611 r4)', () => {
  it('at count 1: replaced in storage, the count kept; the retry’s log and reason say error', async () => {
    sessionStorage.setItem(KEY, '1');
    sessionStorage.setItem(REASON_KEY, LEGACY);
    const f = await failFlag();
    const policy = f.bootPolicy();
    if (policy.kind !== 'retry') throw new Error(`policy ${policy.kind}`);
    const retrying = f.retryingReason(policy);
    // index.ts logs `pulsus engine: ${retrying}` and hands it to the routing frames.
    expect(`pulsus engine: ${retrying}`).toBe('pulsus engine: retrying:1:error');
    expect(sessionStorage.getItem(REASON_KEY)).toBe('error');
    expect(sessionStorage.getItem(KEY)).toBe('1');
    const reason = await frameReason(() => new Promise<never>(() => undefined), { retrying });
    expect(reason).toBe('retrying:1:error');
  });

  it('at count 3: the off reason and its log say error; the count stays 3', async () => {
    sessionStorage.setItem(KEY, '3');
    sessionStorage.setItem(REASON_KEY, LEGACY);
    const f = await failFlag();
    const policy = f.bootPolicy();
    expect(policy.kind).toBe('off');
    const reason = canvas2dReason(PAGE, policy.kind === 'off' ? policy.reason : null);
    // index.ts logs `pulsus engine: off: ${reason}` and sets it as `data-engine-reason`.
    expect(`pulsus engine: off: ${reason}`).toBe('pulsus engine: off: boot-failed:error');
    expect(canvas2dReason(PAGE, LEGACY)).toBe('boot-failed:error');
    expect(sessionStorage.getItem(REASON_KEY)).toBe('error');
    expect(sessionStorage.getItem(KEY)).toBe('3');
  });
});

describe('a failed engine or probe import (#611 r4, r5)', () => {
  it('a rejected probe import with a URL, the frame a turn later: no unhandled rejection; startup-error everywhere', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const escaped: unknown[] = [];
    const onUnhandled = (e: unknown): void => {
      escaped.push(e);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const f = await failFlag();
      const url = 'https://dash.invalid/assets/SENTINEL_TOKEN_s3cr3t/engineProbe-abc.js';
      // The import starts (and fails) as the engine context is made, as in index.ts.
      const load = f.markOnFailure(
        eagerLoader(
          Promise.reject<() => Promise<never>>(
            new TypeError(`Failed to fetch dynamically imported module: ${url}`),
          ),
        ),
      );
      // The first frame comes one event-loop turn later.
      await new Promise((r) => {
        setTimeout(r, 0);
      });
      const reason = await frameReason(load);
      await new Promise((r) => {
        setTimeout(r, 0);
      });
      expect(escaped).toEqual([]);
      expect(reason).toBe('boot-failed:startup-error');
      expect(info.mock.calls).toEqual([['pulsus engine: failed: startup-error']]);
      expect(sessionStorage.getItem(REASON_KEY)).toBe('startup-error');
      const out = [
        ...info.mock.calls.flat().map(String),
        reason ?? '',
        sessionStorage.getItem(REASON_KEY) ?? '',
      ].join('\n');
      expect(out).not.toContain('SENTINEL');
      expect(out).not.toContain('dash.invalid');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('a stale atlas (#611 r5)', () => {
  it('an unknown lowercase identifier in a stored reason is replaced at counts 1 and 3', async () => {
    for (const n of ['1', '3']) {
      sessionStorage.clear();
      sessionStorage.setItem(KEY, n);
      sessionStorage.setItem(REASON_KEY, 'atlas stale: private-tenant-12345');
      const f = await failFlag();
      const policy = f.bootPolicy();
      const shown =
        policy.kind === 'retry'
          ? f.retryingReason(policy)
          : canvas2dReason(PAGE, policy.kind === 'off' ? policy.reason : null);
      expect(shown).toBe(n === '1' ? 'retrying:1:error' : 'boot-failed:error');
      expect(sessionStorage.getItem(REASON_KEY)).toBe('error');
      expect(sessionStorage.getItem(KEY)).toBe(n);
    }
    expect(engineReason('atlas-stale')).toBe('atlas-stale');
  });
});
