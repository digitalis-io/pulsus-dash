/**
 * `C` while a chart's tooltip shows: its values in a window of their own, as plain text that is
 * already selected, so Ctrl+C or Copy takes them (owner request 2026-12-22). They are the values at
 * the moment of the press: the chart behind may refresh. In a text field C is a letter, so there, and anywhere else,
 * Ctrl+C (⌘C) does the same while no text is selected. Mounted once, by the shell.
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { t } from '../i18n/start';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { ModalDialog } from '../kit/Dialog';
import { inTextField } from '../kit/inTextField';
import { SegmentedControl } from '../kit/SegmentedControl';
import {
  currentGrab,
  grabText,
  hasSelectedText,
  keepFormat,
  keptFormat,
  LINE_MAX,
  type Grab,
  type GrabFormat,
} from './valueGrab';
import styles from './ValueGrabDialog.module.css';

/** The window's edges and its text's, and a letter of its text, CSS px. */
const EDGES = 124;
const LETTER = 7.8;
/** How many letters stand in a line of the window. */
const lettersAcross = (): number =>
  Math.min(LINE_MAX, Math.floor((globalThis.innerWidth - EDGES) / LETTER));

export function ValueGrabDialog(): JSX.Element | null {
  const [grab, setGrab] = useState<Grab | null>(null);
  const [format, setFormat] = useState<GrabFormat>(keptFormat);
  const [across, setAcross] = useState(LINE_MAX);
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const area = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key.toLowerCase() !== 'c' || e.altKey || e.shiftKey) return;
      if (e.defaultPrevented || e.repeat) return;
      if (e.ctrlKey || e.metaKey) {
        if (hasSelectedText()) return;
        // The whole path: an editor in a shadow root shows only its host as the target.
      } else if (e.composedPath().some(inTextField)) return;
      const g = currentGrab();
      if (g === null) return;
      e.preventDefault();
      setStatus('idle');
      setFormat(keptFormat());
      setAcross(lettersAcross());
      setGrab(g);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  // The text is selected as it appears, and again when its format changes.
  const ref = useCallback((el: HTMLTextAreaElement | null) => {
    area.current = el;
    el?.focus();
    el?.select();
  }, []);
  if (grab === null) return null;
  const text = grabText(grab, format, across);
  const select = (): void => {
    area.current?.focus();
    area.current?.select();
  };
  const copy = (): void => {
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(
        () => {
          setStatus('copied');
        },
        () => {
          select();
          setStatus('failed');
        },
      );
  };
  return (
    <ModalDialog
      title={t('chart.grab.title')}
      icon="copy"
      size="text"
      isOpen
      onOpenChange={(open) => {
        if (!open) setGrab(null);
      }}
    >
      <div className={cx(styles['body'])}>
        {grab.rows.length > 0 && (
          <SegmentedControl
            label={t('chart.grab.format')}
            options={[
              { id: 'json', label: t('chart.grab.json') },
              { id: 'text', label: t('chart.grab.text') },
              { id: 'csv', label: t('chart.grab.csv') },
            ]}
            value={format}
            onChange={(f) => {
              setFormat(f);
              keepFormat(f);
              setStatus('idle');
            }}
            onReselect={select}
          />
        )}
        <textarea
          key={format}
          ref={ref}
          className={cx(styles['text'])}
          aria-label={t('chart.grab.values')}
          value={text}
          readOnly
          spellCheck={false}
          rows={text.split('\n').length}
          data-value-grab=""
        />
        <div className={cx(styles['actions'])}>
          <p role="status" className={cx(styles['status'])}>
            {status === 'copied' && t('chart.grab.copied')}
            {status === 'failed' && t('chart.grab.failed')}
          </p>
          <Button slot="close">{t('chart.grab.close')}</Button>
          <Button variant="primary" onPress={copy}>
            {t('chart.grab.copy')}
          </Button>
        </div>
      </div>
    </ModalDialog>
  );
}
