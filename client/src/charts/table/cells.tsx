/**
 * The DOM renderer of a table cell (T22-025; #414): `CellContent` as React. A renderer is a
 * function of the content, so the chart cells (#416) and the rich cells (#417) add their kinds by
 * wrapping it, and the GPU text grid (#419) draws the same content with M8 and M9. Text is always
 * text (T02-019); a state shows its glyph and name, never colour alone; a link opens with
 * `rel="noopener noreferrer"`.
 */
import type { ReactNode } from 'react';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { StateEncoding } from '../../theme/stateEncoding';
import type { CellContent } from '../../vis/table/cells';
import styles from './TablePanel.module.css';

/** Renders one cell's content. */
export type CellRenderer = (c: CellContent) => ReactNode;

export const renderCell: CellRenderer = (c) => {
  switch (c.kind) {
    case 'text':
      // An empty cell under thresholds is Unknown, and says so by being empty.
      if (c.state === null || (c.text === '' && c.state === 'unknown')) {
        return c.colourIndex === null || c.text === '' ? (
          c.text
        ) : (
          <span className={cx(styles['seriesText'])} data-series={c.colourIndex}>
            {c.text}
          </span>
        );
      }
      // `colorBackground` (T22-025): the cell carries the fill; the glyph keeps the state, in its
      // text colour, and the value stays in the text colour for contrast on the tint.
      if (c.tint !== null) {
        return (
          <span className={cx(styles['tintText'], StateEncoding[c.state].className)}>
            <span className={cx(styles['glyph'])} aria-hidden="true">
              {StateEncoding[c.state].glyph}
            </span>
            {c.text}
            <span className={cx(styles['srOnly'])}>{` ${t(StateEncoding[c.state].label)}`}</span>
          </span>
        );
      }
      return (
        <span className={cx(styles['stateText'], StateEncoding[c.state].className)}>
          <span className={cx(styles['glyph'])} aria-hidden="true">
            {StateEncoding[c.state].glyph}
          </span>
          {c.text}
          <span className={cx(styles['srOnly'])}>{` ${t(StateEncoding[c.state].label)}`}</span>
        </span>
      );
    case 'state':
      if (c.state === null) return '';
      return (
        <span className={cx(styles['stateText'], StateEncoding[c.state].className)}>
          <span className={cx(styles['glyph'])} aria-hidden="true">
            {StateEncoding[c.state].glyph}
          </span>
          {t(StateEncoding[c.state].label)}
        </span>
      );
    case 'link':
      return c.href === null ? (
        c.text
      ) : (
        <a className={cx(styles['link'])} href={c.href} rel="noopener noreferrer" tabIndex={-1}>
          {c.text}
        </a>
      );
  }
};
