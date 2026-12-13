/**
 * The application worker policy (ADR-0042, T18-005, T03-026). `new Worker` is a Trusted Types
 * sink under the production CSP (`require-trusted-types-for 'script'`, no default policy), so an
 * application worker starts only from a URL the `pulsus-app-workers` policy admits: exactly one
 * URL of `./urls.ts`, the build's own application worker scripts. Anything else throws a
 * `TypeError`: another path, origin or port, a listed URL with a query or fragment, `blob:`,
 * `data:`, `javascript:`, and the engine's worker scripts (`pulsus-engine`'s, in
 * `engine/wasm/workers.ts`; the two policies are independent).
 *
 * The policy is created when this module is evaluated. `main.tsx` imports it first, so the name is
 * taken before any lazy chunk or later script runs, and a second `createPolicy` of the name throws
 * (the CSP has no `'allow-duplicates'`). Without Trusted Types the same check runs on the plain URL.
 */
import { APP_WORKERS, type AppWorkerName } from './urls';

interface Policy {
  createScriptURL(u: string): unknown;
}

interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL(u: string): string }): Policy;
}

/** `u` iff it is, resolved against the page, exactly one application worker script. */
function admit(u: string): string {
  const base = location.href;
  let href: string;
  try {
    href = new URL(u, base).href;
  } catch {
    throw new TypeError('pulsus-app-workers: not an application worker script');
  }
  const listed = Object.values(APP_WORKERS).some((w) => new URL(w, base).href === href);
  if (!listed) throw new TypeError('pulsus-app-workers: not an application worker script');
  return u;
}

const tt = (globalThis as { trustedTypes?: TrustedTypesLike }).trustedTypes;
// Only `createScriptURL`: no `createHTML`, no `createScript`.
const policy: Policy | null =
  tt === undefined ? null : tt.createPolicy('pulsus-app-workers', { createScriptURL: admit });

/** The worker script of `name`: a `TrustedScriptURL` where Trusted Types are on. */
function scriptUrl(name: AppWorkerName): string {
  const u = APP_WORKERS[name];
  // `new Worker` takes a TrustedScriptURL or a string.
  return policy === null ? admit(u) : (policy.createScriptURL(u) as string);
}

/**
 * Starts the application worker `name` as a module worker named `dash-<name>`. Throws (a
 * `TypeError` from the policy, or the constructor's own error) when it cannot start; callers fail
 * their run with their worker error (T03-026).
 */
export function spawnAppWorker(name: AppWorkerName): Worker {
  return new Worker(scriptUrl(name), { type: 'module', name: `dash-${name}` });
}
