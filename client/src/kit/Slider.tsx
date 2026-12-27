/**
 * A slider (plan #411 §3.2; T27 §4.4): a native range input named by `label`, whose value text is
 * "Auto" while `value` is null (the thumb then rests at `min`). The keys are its own, so they act
 * the same in every browser: arrows ± `step`, PageUp and PageDown ± 10 steps, Home and End the
 * ends; a drag or a click on the track writes the value under the pointer.
 */
import { useLayoutEffect, useRef } from 'react';
import { t } from '../i18n/t';
import { cx } from './cx';
import styles from './Slider.module.css';

export interface SliderProps {
  label: string;
  /** null: 'Auto', or `blankText`. */
  value: number | null;
  blankText?: string;
  min: number;
  max: number;
  step: number;
  isDisabled?: boolean;
  onChange: (v: number) => void;
}

const STEP_KEYS: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowUp: 1,
  ArrowLeft: -1,
  ArrowDown: -1,
  PageUp: 10,
  PageDown: -10,
};

export function Slider(p: SliderProps) {
  const at = p.value ?? p.min;
  const clamp = (v: number): number => Math.min(p.max, Math.max(p.min, v));
  const share = p.max > p.min ? (at - p.min) / (p.max - p.min) : 0;
  const ref = useRef<HTMLInputElement>(null);
  // The track's fill, as a custom property the CSS reads (no inline style attribute).
  useLayoutEffect(() => {
    ref.current?.style.setProperty('--slider-share', String(share));
  }, [share]);
  return (
    <input
      ref={ref}
      type="range"
      className={cx(styles['slider'])}
      aria-label={p.label}
      aria-valuetext={p.value === null ? (p.blankText ?? t('editor.style.auto')) : String(p.value)}
      data-auto={p.value === null ? '' : undefined}
      min={p.min}
      max={p.max}
      step={p.step}
      value={at}
      disabled={p.isDisabled ?? false}
      onKeyDown={(e) => {
        const by = STEP_KEYS[e.key];
        let next: number | null = null;
        if (by !== undefined) next = clamp(at + by * p.step);
        else if (e.key === 'Home') next = p.min;
        else if (e.key === 'End') next = p.max;
        if (next === null) return;
        e.preventDefault();
        if (next !== p.value) p.onChange(next);
      }}
      onChange={(e) => {
        const v = Number(e.currentTarget.value);
        if (Number.isFinite(v) && v !== p.value) p.onChange(clamp(v));
      }}
    />
  );
}
