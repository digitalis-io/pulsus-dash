/**
 * `unit:app-worker-policy` (ADR-0042, T18-005, T03-026): the `pulsus-app-workers` Trusted Types
 * policy admits exactly the application worker URLs of `urls.ts` and throws a `TypeError` for
 * anything else; it is created once, when the module is evaluated; `spawnAppWorker` starts a
 * module worker named `dash-<name>`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const TABLE = '/assets/app-table.worker-a1.js';
const HISTOGRAM = '/assets/app-histogram.worker-b2.js';
/** The engine's three worker scripts (ADR-0033): never this policy's. */
const ENGINE = [
  '/assets/dash-engine-mt-render.worker-c3.js',
  '/assets/dash-engine-mt-pool.worker-d4.js',
  '/assets/dash-engine-st-render-st.worker-e5.js',
];

vi.mock('./urls', () => ({ APP_WORKERS: { table: TABLE, histogram: HISTOGRAM } }));

interface Rules {
  createScriptURL(u: string): string;
}

interface Made {
  name: string;
  rules: Rules;
}

/** A `trustedTypes` that, like a CSP without `'allow-duplicates'`, refuses a name twice. */
function installTrustedTypes(): Made[] {
  const made: Made[] = [];
  Object.defineProperty(globalThis, 'trustedTypes', {
    configurable: true,
    value: {
      createPolicy: (name: string, rules: Rules) => {
        if (made.some((m) => m.name === name)) {
          throw new TypeError(`Policy with name "${name}" already exists.`);
        }
        made.push({ name, rules });
        return { createScriptURL: (u: string) => rules.createScriptURL(u) };
      },
    },
  });
  return made;
}

/** A `Worker` that records what it was constructed with. */
function installWorker(): { url: unknown; opts: unknown }[] {
  const started: { url: unknown; opts: unknown }[] = [];
  class FakeWorker {
    readonly url: unknown;
    constructor(url: unknown, opts: unknown) {
      this.url = url;
      started.push({ url, opts });
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  return started;
}

async function load(): Promise<typeof import('./policy')> {
  vi.resetModules();
  return import('./policy');
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'trustedTypes');
  vi.unstubAllGlobals();
});

describe('unit:app-worker-policy: pulsus-app-workers (ADR-0042)', () => {
  it('is created once when the module is evaluated, with createScriptURL only', async () => {
    const made = installTrustedTypes();
    await load();
    expect(made.map((m) => m.name)).toEqual(['pulsus-app-workers']);
    expect(Object.keys(made[0]?.rules ?? {})).toEqual(['createScriptURL']);
  });

  it('admits each listed URL, relative or absolute', async () => {
    const made = installTrustedTypes();
    await load();
    const rules = made[0]?.rules;
    if (rules === undefined) throw new Error('no policy');
    for (const u of [TABLE, HISTOGRAM]) {
      expect(rules.createScriptURL(u)).toBe(u);
      const abs = new URL(u, location.href).href;
      expect(rules.createScriptURL(abs)).toBe(abs);
    }
  });

  it('throws a TypeError for anything else', async () => {
    const made = installTrustedTypes();
    await load();
    const rules = made[0]?.rules;
    if (rules === undefined) throw new Error('no policy');
    const port = new URL(TABLE, location.href);
    port.port = String(Number(location.port || '80') + 1);
    const origin = new URL(TABLE, location.href);
    origin.protocol = origin.protocol === 'https:' ? 'http:' : 'https:';
    for (const bad of [
      `${TABLE}?x`,
      `${TABLE}#x`,
      `${HISTOGRAM}?x`,
      `${HISTOGRAM}#x`,
      '/assets/other.js',
      '/assets/app-table.worker-zz.js',
      port.href,
      origin.href,
      'blob:x',
      'data:text/javascript,1',
      'javascript:1',
      ...ENGINE,
    ]) {
      expect(() => rules.createScriptURL(bad), bad).toThrow(TypeError);
    }
  });

  it('a second creation of the policy throws', async () => {
    const made = installTrustedTypes();
    await load();
    expect(made).toHaveLength(1);
    // The module evaluated again (a second copy of it) cannot take the name.
    await expect(load()).rejects.toThrow(TypeError);
    expect(made).toHaveLength(1);
  });

  it('spawnAppWorker starts a module worker named dash-<name>', async () => {
    installTrustedTypes();
    const started = installWorker();
    const p = await load();
    p.spawnAppWorker('table');
    p.spawnAppWorker('histogram');
    expect(started).toEqual([
      { url: TABLE, opts: { type: 'module', name: 'dash-table' } },
      { url: HISTOGRAM, opts: { type: 'module', name: 'dash-histogram' } },
    ]);
  });

  it('without Trusted Types, spawnAppWorker uses the listed URL', async () => {
    const started = installWorker();
    const p = await load();
    p.spawnAppWorker('table');
    expect(started).toEqual([{ url: TABLE, opts: { type: 'module', name: 'dash-table' } }]);
  });
});
