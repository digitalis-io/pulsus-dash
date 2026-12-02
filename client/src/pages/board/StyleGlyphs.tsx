/**
 * The Interpolation option glyphs of the Style section (plan #411 §3.3; T27 §4.4): 16 × 12 SVG
 * pictures of the same three samples drawn linear, smooth, step before and step after, in the
 * text colour. Decorative: `aria-hidden`, the option's label names it.
 */
import type { JSX } from 'react';

type Interpolation = 'linear' | 'smooth' | 'stepBefore' | 'stepAfter';

const PATHS: Readonly<Record<Interpolation, string>> = {
  linear: 'M1 10 L8 3 L15 7',
  smooth: 'M1 10 C4 10 5 3 8 3 C11 3 12 7 15 7',
  stepBefore: 'M1 10 L1 3 L8 3 L8 7 L15 7',
  stepAfter: 'M1 10 L8 10 L8 3 L15 3 L15 7',
};

export function InterpolationGlyph({ kind }: { readonly kind: Interpolation }): JSX.Element {
  return (
    <svg width={16} height={12} viewBox="0 0 16 12" aria-hidden="true" focusable="false">
      <path
        d={PATHS[kind]}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}
