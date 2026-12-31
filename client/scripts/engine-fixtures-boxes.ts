/**
 * `boxes.json` (ADR-0100): the made-up scenes of `src/dev/boxScenes.ts` as their arrays cross the
 * seam, in both themes, for the native goldens (`golden:boxes`) and the picking tests.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

interface Scene {
  readonly id: string;
  readonly spec: {
    readonly labels: readonly {
      readonly id: number;
      readonly at: unknown;
      readonly stand?: unknown;
    }[];
    readonly floors?: readonly { readonly y: number }[];
    readonly [k: string]: unknown;
  };
  readonly frame: Readonly<Record<string, ArrayLike<number>>>;
}

/** Four decimals: what the scenes are rounded to, without the tail of an f32. */
const num = (v: number): number => Math.round(v * 1e4) / 1e4;

export async function boxRows(root: string): Promise<unknown[]> {
  const load = (p: string): Promise<unknown> =>
    import(/* @vite-ignore */ pathToFileURL(join(root, p)).href);
  const s = (await load('src/dev/boxScenes.ts')) as {
    mapScene(t: 'dark' | 'light'): Scene;
    landscapeScene(t: 'dark' | 'light'): Scene;
  };
  const w = (await load('src/engine/boxes.ts')) as { boxWire(spec: Scene['spec']): unknown };
  return (['dark', 'light'] as const).flatMap((theme) =>
    [s.mapScene(theme), s.landscapeScene(theme)].map(({ id, spec, frame }) => ({
      id,
      theme,
      spec: w.boxWire(spec),
      frame: Object.fromEntries(
        Object.entries(frame).map(([k, v]) => [k, Array.from(v, num)] as const),
      ),
    })),
  );
}
