/**
 * The engine's workers and its Trusted Types policy (plan #68 C1 §3.5, ADR-0026). `new Worker` is
 * a Trusted Types sink under `require-trusted-types-for 'script'`, so the worker URLs go through
 * the `pulsus-engine` policy, which admits exactly the render, pool and (plan #68 C2d2,
 * ADR-0033) ST render worker scripts of this build and throws for anything else. It is one of the
 * two modules that may construct a `Worker` (ADR-0042, `security/worker-sink`); the application
 * workers start through `pulsus-app-workers` in `src/workers/policy.ts`, which this module never
 * imports. Without Trusted Types the URL is used as it is.
 */
import { POOL_URL, RENDER_ST_URL, RENDER_URL } from './workerUrls';

interface Policy {
  createScriptURL(u: string): unknown;
}

interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL(u: string): string }): Policy;
}

let policy: Policy | null | undefined;

function base(): string {
  return location.href;
}

/** `u` iff it is one of the three engine worker scripts. */
function admit(u: string): string {
  const href = new URL(u, base()).href;
  const allowed = [RENDER_URL, POOL_URL, RENDER_ST_URL].map((w) => new URL(w, base()).href);
  if (!allowed.includes(href)) throw new TypeError('pulsus-engine: not an engine worker script');
  return u;
}

function enginePolicy(): Policy | null {
  if (policy !== undefined) return policy;
  const tt = (globalThis as { trustedTypes?: TrustedTypesLike }).trustedTypes;
  policy = tt === undefined ? null : tt.createPolicy('pulsus-engine', { createScriptURL: admit });
  return policy;
}

/** A worker script URL for `new Worker`: trusted when Trusted Types are on. */
export function scriptUrl(u: string): string {
  const p = enginePolicy();
  // A TrustedScriptURL where Trusted Types are on; `new Worker` takes either.
  return p === null ? admit(u) : (p.createScriptURL(u) as string);
}

export function spawnRender(): Worker {
  return new Worker(scriptUrl(RENDER_URL), { type: 'module', name: 'dash-render' });
}

export function spawnPool(): Worker {
  return new Worker(scriptUrl(POOL_URL), { type: 'module', name: 'dash-pool' });
}

/** The ST render worker (plan #68 C2d2): the only worker of the single-thread engine. */
export function spawnRenderSt(): Worker {
  return new Worker(scriptUrl(RENDER_ST_URL), { type: 'module', name: 'dash-render-st' });
}

/**
 * The fault build's probe (`__dashProbe.policyWorker`, `e2e:csp-violations` engine leg): starts `u`
 * as a module worker through `pulsus-engine`, so only an engine worker script starts. Throws as
 * `new Worker` does when the policy refuses `u`.
 */
export function spawnThroughPolicy(u: string): Worker {
  return new Worker(scriptUrl(u), { type: 'module' });
}
