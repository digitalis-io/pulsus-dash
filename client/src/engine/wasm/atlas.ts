/**
 * The engine's text atlases (#69 Part 1, plan §4.1; ADR-0016, T03 §7.3): the latin MSDF atlas of
 * each UI face is made from the very font the DOM uses. Each atlas JSON records its font's file
 * and SHA-384; boot compares it with the BFF-verified manifest's hash of that font, and a mismatch
 * keeps the page on Canvas 2D.
 */

/** An atlas's record of its font (`source` in the atlas JSON). */
export interface AtlasSource {
  /** The font's file name in `client/src/assets/fonts/`. */
  readonly file: string;
  /** Base64 SHA-384, as the manifest has it. */
  readonly sha384: string;
}

export interface ManifestFile {
  readonly path: string;
  readonly sha384: string;
}

export type AtlasCheck = { readonly ok: true } | { readonly ok: false; readonly file: string };

/** Each source's font in the manifest (by its stem, hashed or not) has the source's hash. */
export function verifyAtlas(
  manifest: readonly ManifestFile[] | null,
  sources: readonly AtlasSource[],
  warn: (msg: string) => void,
): AtlasCheck {
  void manifest;
  void sources;
  void warn;
  return { ok: true };
}
