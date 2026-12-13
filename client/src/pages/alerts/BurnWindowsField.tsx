/**
 * An SLO burn condition's window pairs (#684 §3.4, §4.3; ALR-100): a preset (Page, Ticket or
 * Custom, which is any other set), then one row per pair, its long and short windows and its
 * factor, each a target of its field errors (`condition:windows.<i>.<long|short|factor>`), and a
 * Remove per row; Add window while fewer than four. Rows sit on `--surface-2` with 6 px corners and
 * tabular numerals.
 */
import type { JSX } from 'react';
import { BURN_PRESETS, MAX_BURN_WINDOWS, type DraftBurnWindow } from '../../alerts/draft';
import { ta, type AlertsMessageId } from '../../alerts/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import styles from './Alerts.module.css';

type Preset = 'page' | 'ticket' | 'custom';

export interface BurnWindowsFieldProps {
  readonly windows: readonly DraftBurnWindow[];
  readonly onChange: (windows: readonly DraftBurnWindow[]) => void;
  /** The inline error of a target key, or null. */
  readonly errorOf: (key: string) => string | null;
}

const text = (ws: readonly DraftBurnWindow[]): string =>
  ws.map((w) => `${w.long}/${w.short}/${w.factor}`).join(' ');
const same = (a: readonly DraftBurnWindow[], b: readonly DraftBurnWindow[]): boolean =>
  text(a) === text(b);

/** The preset the rows are: Page or Ticket exactly, else Custom. */
export function presetOf(ws: readonly DraftBurnWindow[]): Preset {
  if (same(ws, BURN_PRESETS.page)) return 'page';
  if (same(ws, BURN_PRESETS.ticket)) return 'ticket';
  return 'custom';
}

const CELLS: readonly { readonly key: keyof DraftBurnWindow; readonly label: AlertsMessageId }[] = [
  { key: 'long', label: 'alerts.burn.long' },
  { key: 'short', label: 'alerts.burn.short' },
  { key: 'factor', label: 'alerts.burn.factor' },
];

export function BurnWindowsField({
  windows,
  onChange,
  errorOf,
}: BurnWindowsFieldProps): JSX.Element {
  const set = (i: number, patch: Partial<DraftBurnWindow>): void => {
    onChange(windows.map((w, j) => (j === i ? { ...w, ...patch } : w)));
  };
  const listError = errorOf('condition:windows');
  return (
    <div className={cx(styles['burnWindows'])} data-target="condition:windows">
      <div className={cx(styles['burnHead'])}>
        <span className={cx(styles['fieldLabel'])}>{ta('alerts.burn.windows')}</span>
        <div className={cx(styles['opField'])}>
          <Select<Preset>
            label={ta('alerts.burn.preset')}
            value={presetOf(windows)}
            options={[
              { id: 'page', label: ta('alerts.burn.page') },
              { id: 'ticket', label: ta('alerts.burn.ticket') },
              { id: 'custom', label: ta('alerts.burn.custom') },
            ]}
            onChange={(p) => {
              if (p !== 'custom') onChange(BURN_PRESETS[p]);
            }}
          />
        </div>
      </div>
      {windows.map((w, i) => {
        const n = i + 1;
        return (
          <div key={i} className={cx(styles['burnRow'])}>
            {CELLS.map((cell) => {
              const target = `condition:windows.${String(i)}.${cell.key}`;
              return (
                <div
                  key={cell.key}
                  data-target={target}
                  className={cx(
                    cell.key === 'factor' ? styles['burnFactor'] : styles['burnWindow'],
                  )}
                >
                  <TextField
                    label={ta(cell.label, { n })}
                    value={w[cell.key]}
                    mono
                    autoComplete="off"
                    inputMode={cell.key === 'factor' ? 'decimal' : 'text'}
                    onChange={(v) => {
                      set(i, { [cell.key]: v });
                    }}
                    error={errorOf(target)}
                  />
                </div>
              );
            })}
            <span className={cx(styles['burnTimes'])} aria-hidden="true">
              ×
            </span>
            <IconButton
              icon="x"
              aria-label={ta('alerts.burn.remove', { n })}
              isDisabled={windows.length === 1}
              onPress={() => {
                onChange(windows.filter((_, j) => j !== i));
              }}
            />
          </div>
        );
      })}
      {listError !== null && (
        <p role="alert" className={cx(styles['cardError'])}>
          {listError}
        </p>
      )}
      {windows.length < MAX_BURN_WINDOWS && (
        <div className={cx(styles['rowActions'])}>
          <Button
            variant="ghost"
            aria-label={ta('alerts.burn.add')}
            onPress={() => {
              onChange([...windows, { long: '', short: '', factor: '' }]);
            }}
          >
            <Icon name="plus" />
            {ta('alerts.burn.add')}
          </Button>
        </div>
      )}
      <p className={cx(styles['hint'])}>{ta('alerts.burn.score')}</p>
    </div>
  );
}
