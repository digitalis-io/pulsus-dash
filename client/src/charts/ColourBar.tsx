/**
 * The colour bar (T30-007, ADR-0056 decision 4): DOM, so every renderer shares it. Right of the plot
 * in the room the frame keeps for it: the value ramp as an OKLab gradient with up to six ticks, or
 * the threshold bands with their state glyphs and the steps as ticks; the unit on top; the hovered
 * value as a caret. Under a 240 px plot, a legend chip instead. Under forced colours (T30-006) the
 * bands as a list with their patterns and glyphs, and no bar. Hidden from assistive technology:
 * the tooltip and the summary carry the same values.
 */
import { useLayoutEffect, useRef } from 'react';
import type { PlotRect, ThresholdLine } from '../engine/api';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import styles from './ColourBar.module.css';
import {
  barAt,
  BAR_MIN_PLOT,
  type BarModel,
  type ColourScale,
  type SwatchPaint,
} from './colourScale';

export interface ColourBarProps {
  readonly scale: ColourScale;
  readonly model: BarModel;
  readonly plot: PlotRect;
  /** The hovered value; null = no caret. */
  readonly value: number | null;
  /** Its weight across the morph (T30-004): its opacity; absent = 1. */
  readonly weight?: number;
}

const px = (n: number): string => `${String(n)}px`;

/** Places `el` by CSSOM (T01-010): a translate, and a height when given. */
function place(el: HTMLElement | null, x: number, y: number, h?: number): void {
  if (el === null) return;
  el.style.translate = `${px(x)} ${px(y)}`;
  if (h !== undefined) el.style.height = px(h);
}

export function ColourBar({ scale, model, plot, value, weight = 1 }: ColourBarProps) {
  const barRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLDivElement>(null);
  const narrow = plot.width < BAR_MIN_PLOT;
  useLayoutEffect(() => {
    if (narrow) {
      const chip = chipRef.current;
      if (chip !== null) place(chip, plot.x + plot.width - chip.offsetWidth, plot.y);
      return;
    }
    const bar = barRef.current;
    place(bar, 0, plot.y, plot.height);
    if (bar === null) return;
    bar.style.opacity = String(weight);
    bar.style.setProperty('--bar-ramp', model.gradient ?? 'none');
    for (const el of bar.querySelectorAll<HTMLElement>('[data-at]')) {
      const from = Number(el.dataset['at']);
      const to = el.dataset['to'] === undefined ? null : Number(el.dataset['to']);
      if (to === null) {
        el.style.bottom = px(from * plot.height);
      } else {
        el.style.bottom = px(from * plot.height);
        el.style.height = px(Math.max(0, (to - from) * plot.height));
      }
    }
  }, [narrow, plot, model, value, weight]);
  if (narrow) {
    return (
      <div ref={chipRef} className={cx(styles['chip'])} data-colour-chip="" aria-hidden="true">
        {model.chip}
      </div>
    );
  }
  const at = value === null || !Number.isFinite(value) ? NaN : barAt(scale, value);
  // No caret for a value the axis scale has no place for (≤ 0 on log).
  const caret = Number.isNaN(at) ? null : at;
  return (
    <div
      ref={barRef}
      className={cx(styles['bar'])}
      data-colour-bar={model.source}
      aria-hidden="true"
    >
      {model.gradient !== null && <div className={cx(styles['ramp'])} />}
      {model.bands.map((b) => (
        <div
          key={`${b.state}-${String(b.from)}`}
          className={cx(
            styles['band'],
            b.series === true ? styles['series'] : StateEncoding[b.state].className,
          )}
          data-band={b.series === true ? 'series' : b.state}
          data-at={b.from}
          data-to={b.to}
        >
          <span className={cx(styles['glyph'])}>{b.glyph}</span>
        </div>
      ))}
      {model.ticks.map((k) => (
        <span key={k.value} className={cx(styles['tick'])} data-tick="" data-at={k.at}>
          {k.label}
        </span>
      ))}
      {model.unit !== null && (
        <span className={cx(styles['unit'])} data-unit="">
          {model.unit}
        </span>
      )}
      {caret !== null && <span className={cx(styles['caret'])} data-caret="" data-at={caret} />}
    </div>
  );
}

/** Forced colours (T30-006): the bands as a list, each with its pattern, glyph and name. */
export function BandList({
  lines,
  direction,
  plot,
}: {
  readonly lines: readonly ThresholdLine[];
  readonly direction: 'above' | 'below';
  readonly plot: PlotRect;
}) {
  const ref = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    place(ref.current, 0, plot.y);
  }, [plot]);
  const sorted = [...lines]
    .filter((l) => Number.isFinite(l.value))
    .sort((a, b) => (direction === 'above' ? b.value - a.value : a.value - b.value));
  const rows = [
    ...sorted.map((l) => ({ state: l.state, text: l.label })),
    { state: 'ok' as const, text: '' },
  ];
  return (
    <ul
      ref={ref}
      className={cx(styles['list'])}
      data-band-list=""
      aria-label={t('chart.colourBar.bands')}
    >
      {rows.map((r, k) => {
        const e = StateEncoding[r.state];
        return (
          <li key={`${r.state}-${String(k)}`} data-band={r.state}>
            <span className={cx(styles['pattern'])} data-state={r.state} aria-hidden="true" />
            <span aria-hidden="true">{e.glyph}</span>
            <span>
              {t(e.label)}
              {r.text === '' ? '' : ` ${r.text}`}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A legend or table swatch painted by the colour scale (T30-007): the ramp's colour at the series'
 * Last value through CSSOM, or its band's state colour; `className` gives its size and shape.
 */
export function PaintedSwatch({
  paint,
  className,
}: {
  readonly paint: SwatchPaint;
  readonly className: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      data-swatch=""
      data-band={paint.kind === 'state' ? paint.state : undefined}
      className={cx(
        className,
        paint.kind === 'state' ? styles['paintState'] : undefined,
        paint.kind === 'state' ? StateEncoding[paint.state].className : undefined,
      )}
      ref={(el) => {
        if (el !== null) el.style.backgroundColor = paint.kind === 'colour' ? paint.colour : '';
      }}
    />
  );
}
