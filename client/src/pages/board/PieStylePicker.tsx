/**
 * The pie's Style in the panel editor (T22 §4.2, §6.5.3; owner decision 2026-12-27): four small
 * pies with their names, drawn by the code that draws the panel's, in the theme's colours and as a
 * donut or a full pie, as the panel is. One `radiogroup`: a single tab stop, the arrow keys move between
 * the styles, and the pictures are `aria-hidden`, so each reads as its name.
 */
import { useEffect, useRef, type JSX } from 'react';
import { ToggleButton, ToggleButtonGroup, type Key } from 'react-aria-components';
import type { PieStyle } from '../../engine/api';
import { themeColours } from '../../engine/canvas2d/palette';
import { drawPreview } from '../../engine/canvas2d/pieStyles';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { useResolvedTheme } from '../../theme/useResolvedTheme';
import { PIE_STYLES } from '../../vis/pie';
import styles from './PieStylePicker.module.css';

/** A preview's side, CSS px (`--size` of the module). */
const PREVIEW = 56;

function Preview({ look, donut }: { look: PieStyle; donut: boolean }): JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useResolvedTheme();
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d') ?? null;
    if (canvas === null || ctx === null) return;
    const dpr = Math.max(1, globalThis.devicePixelRatio);
    canvas.width = Math.round(PREVIEW * dpr);
    canvas.height = canvas.width;
    drawPreview(ctx, themeColours(theme), { style: look, donut, px: PREVIEW, dpr });
  }, [look, donut, theme]);
  return <canvas ref={ref} className={cx(styles['preview'])} aria-hidden="true" />;
}

export function PieStylePicker(p: {
  readonly value: PieStyle;
  readonly donut: boolean;
  readonly readOnly: boolean;
  readonly onChange: (v: PieStyle) => void;
}): JSX.Element {
  return (
    <div className={cx(styles['field'])}>
      <span className={cx(styles['label'])} aria-hidden="true">
        {t('editor.pie.style')}
      </span>
      <ToggleButtonGroup
        aria-label={t('editor.pie.style')}
        selectionMode="single"
        disallowEmptySelection
        isDisabled={p.readOnly}
        selectedKeys={[p.value]}
        onSelectionChange={(s: Set<Key>) => {
          const next = PIE_STYLES.find((id) => s.has(id));
          if (next !== undefined && next !== p.value) p.onChange(next);
        }}
        className={cx(styles['group'])}
        data-pie-styles=""
      >
        {PIE_STYLES.map((id) => (
          <ToggleButton key={id} id={id} className={cx(styles['item'])} data-pie-style={id}>
            <Preview look={id} donut={p.donut} />
            {t(`editor.pie.style.${id}`)}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
    </div>
  );
}
