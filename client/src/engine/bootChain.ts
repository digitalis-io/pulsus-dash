/**
 * The boot's tiers (T03 §9.2): a failed boot tries the next tier before Canvas 2D. The shared-memory
 * engine on WebGPU (the worker itself falls to WebGL2 when WebGPU has no adapter or device), then
 * the shared-memory engine forced to WebGL2 (a WebGPU start that threw or hung), then the
 * single-thread engine on WebGL2. A page that cannot run the shared-memory engine (not cross-origin
 * isolated, no `Atomics.waitAsync`, `?mode=st`) starts at the single-thread engine. A build or
 * serving defect (`EngineAbsent`, `AtlasStale`, `EngineIntegrity`: a wasm the manifest refuses)
 * stops the chain: no tier can fix it. Each failed tier logs one line;
 * the chain's rejection names every tier's reason.
 */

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

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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
      reasons.push(`${attemptName(a)}: ${message(e)}`);
      const next = attempts[i + 1];
      if (next !== undefined) {
        log(`pulsus engine: ${attemptName(a)} failed: ${message(e)}; trying ${attemptName(next)}`);
      }
    }
  }
  throw new Error(reasons.join('; '));
}
