/**
 * The boot's tiers (T03 §9.2): a failed boot tries the next tier before Canvas 2D. The shared-memory
 * engine on WebGPU (the worker itself falls to WebGL2 when WebGPU has no adapter or device), then
 * the shared-memory engine forced to WebGL2 (a WebGPU start that threw or hung), then the
 * single-thread engine on WebGL2. A page that cannot run the shared-memory engine (not cross-origin
 * isolated, no `Atomics.waitAsync`, `?mode=st`) starts at the single-thread engine. A build or
 * serving defect (`EngineAbsent`, `AtlasStale`, `EngineIntegrity`: a wasm the manifest refuses)
 * stops the chain: no tier can fix it. Each failed tier logs one line;
 * the chain's rejection names every tier's reason.
 *
 * #611 (T05-013): a reason is a category, never an error's text (a driver message, a script URL,
 * a policy's words): the engine's own `engine status <category>`, else `startup-error`. So
 * nothing else reaches the log, the rejection, or the session's stored reason.
 */

import { engineReason } from './reason';

/**
 * A loader whose failure carries only a category (`safeBootError`): the engine's own and the
 * probe build's (its `engineProbe` import), before `markOnFailure` and the route see it.
 */
export function safeLoader<A extends unknown[], T>(
  load: (...a: A) => Promise<T>,
): (...a: A) => Promise<T> {
  return (...a: A) =>
    load(...a).catch((e: unknown) => {
      throw safeBootError(e);
    });
}

/**
 * A loader on an import started now (#611): its rejection is handled at once, so it never escapes
 * as an unhandled rejection, and comes back as a category (`safeBootError`) when the loader runs.
 */
export function eagerLoader<T>(start: Promise<() => Promise<T>>): () => Promise<T> {
  const settled: Promise<{ readonly get: () => Promise<T> } | { readonly error: Error }> =
    start.then(
      (get) => ({ get }),
      (e: unknown) => ({ error: safeBootError(e) }),
    );
  return () => settled.then((r) => ('error' in r ? Promise.reject(r.error) : safeLoader(r.get)()));
}

/** One boot: the engine mode and whether WebGL2 is forced. */
export interface Attempt {
  readonly mode: 'mt' | 'st';
  readonly forceT2: boolean;
}

/** The tiers to try for a choice, in order (`chooseEngine`'s `wasm` result). */
export function attemptsFor(choice: Attempt): Attempt[] {
  const st: Attempt = { mode: 'st', forceT2: true };
  if (choice.mode === 'st') return choice.forceT2 ? [st] : [{ mode: 'st', forceT2: false }, st];
  const mtT2: Attempt = { mode: 'mt', forceT2: true };
  return choice.forceT2 ? [mtT2, st] : [{ mode: 'mt', forceT2: false }, mtT2, st];
}

/** `mt`, `mt-webgl2`, `st`, `st-webgl2`: an attempt in the log and the reason. */
export function attemptName(a: Attempt): string {
  return a.forceT2 ? `${a.mode}-webgl2` : a.mode;
}

/** A boot failure's reason: the engine's category (`EngineBoot`), else `startup-error`. */
export function bootReason(e: unknown): string {
  return e instanceof Error && e.name === 'EngineBoot' ? e.message : 'startup-error';
}

/**
 * An error a failed engine load may pass on (to the log, the route's reason and the session flag):
 * the chain's own (`EngineBootFailed`, its reasons categories) and the build defects as they are;
 * anything else (an import that failed, a compile error) becomes `startup-error`.
 */
export function safeBootError(e: unknown): Error {
  if (
    e instanceof Error &&
    e.name === 'EngineBootFailed' &&
    engineReason(e.message) !== e.message
  ) {
    return Object.assign(new Error('startup-error'), { name: 'EngineBootFailed' });
  }
  const known = ['EngineBootFailed', 'EngineAbsent', 'AtlasStale', 'EngineIntegrity'];
  if (e instanceof Error && known.includes(e.name)) return e;
  return Object.assign(new Error('startup-error'), { name: 'EngineBootFailed' });
}

/** A build defect: the next tier would fail the same way. */
const defect = (e: unknown): boolean =>
  e instanceof Error &&
  (e.name === 'EngineAbsent' || e.name === 'AtlasStale' || e.name === 'EngineIntegrity');

/**
 * Boots the first tier that boots. Rejects with the defect's own error, or an `Error` whose message
 * is every tier's `<name>: <reason>`, `; `-separated.
 */
export async function bootChain<B>(
  attempts: readonly Attempt[],
  boot: (a: Attempt) => Promise<B>,
  log: (line: string) => void = (l) => {
    console.info(l);
  },
): Promise<{ readonly backend: B; readonly attempt: Attempt }> {
  const reasons: string[] = [];
  for (const [i, a] of attempts.entries()) {
    try {
      return { backend: await boot(a), attempt: a };
    } catch (e) {
      if (defect(e)) throw e;
      const why = bootReason(e);
      reasons.push(`${attemptName(a)}: ${why}`);
      const next = attempts[i + 1];
      if (next !== undefined) {
        log(
          `pulsus engine: ${attemptName(a)} failed: ${engineReason(why)}; trying ${attemptName(next)}`,
        );
      }
    }
  }
  throw Object.assign(new Error(reasons.join('; ')), { name: 'EngineBootFailed' });
}
