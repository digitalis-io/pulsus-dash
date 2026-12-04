/**
 * The one allowlist every engine failure sink passes through (#611, T05-013): the console lines
 * of `engine/` and the boot chain, the session flag's stored reason (on write and on read), each
 * frame host's `data-engine-reason`, and the `rum:engine_*` marks. A reason is a category the
 * engine defines; anything else (an error's text, a driver message, a script URL, a path, a
 * reason stored by an older build) becomes `error`.
 */

/** A reason that passed `engineReason`. */
export type EngineReason = string & { readonly __engineReason: true };

/** The single categories. */
const CODES: ReadonlySet<string> = new Set([
  'error',
  'panic',
  'oom',
  'restore-failed',
  'device-lost:unknown',
  'device-lost:destroyed',
  'startup-error',
  'engine-trap',
  'engine_integrity_failed',
  'the engine is not in this build',
  'earlier',
  // A frame's own failure (`onFail`).
  'surface',
  'readback',
  'trap',
  'tier',
  'engine',
]);

/** A boot that ended without a ready status: its category, or the failed status's number. */
const BOOT = /^engine status (?:timeout|load-timeout|worker-error|[0-9])$/;
/** A stale atlas names its font file (a bundled asset name). */
const ATLAS = /^atlas stale: [a-z0-9][a-z0-9._-]{0,63}$/;
/** The boot chain's tiers. */
const TIER = /^(?:mt|mt-webgl2|st|st-webgl2): /;

function one(x: string): boolean {
  return CODES.has(x) || BOOT.test(x) || ATLAS.test(x);
}

/**
 * `x` when it is a category: one code, or the boot chain's `<tier>: <code>` list (`; `-joined);
 * else `error`.
 */
export function engineReason(x: unknown): EngineReason {
  const ok =
    typeof x === 'string' &&
    x.length <= 256 &&
    (one(x) || x.split('; ').every((part) => TIER.test(part) && one(part.replace(TIER, ''))));
  return (ok ? x : 'error') as EngineReason;
}
