/**
 * The table gallery (development and stub builds only; #414; VIZ-069): `?page=table-basic`, the
 * join fixture (refs A and B by `instance`) with thresholds and the `colorText`, `state` and
 * `link` cells; `?page=table-cells`, the `colorBackground` cells (basic with `row`, and gradient);
 * `?page=table-10k`, 10 000 rows × 20 columns, the case of `bench:table-dom` (its
 * first paint after the model, and a scroll end to end). The grid is the board's `TablePanel`.
 */
import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useLocation } from 'react-router';
import { TablePanel } from '../charts/table/TablePanel';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { usePageTitle } from '../shell/PageTitle';
import type { Thresholds } from '../vis/thresholds';
import { DEFAULT_TABLE_OPTIONS, tableModel } from '../vis/table/model';
import { tableState, type TableState } from '../vis/table/tableState';
import { joinRefs, stateRefs, wide } from './tableSynth';
import styles from './WidgetGalleryPage.module.css';
import own from './TableGalleryPage.module.css';

const TH: Thresholds = {
  direction: 'above',
  steps: [
    { value: 15, state: 'watch', label: '' },
    { value: 25, state: 'failing', label: '' },
  ],
};

type Page = 'table-basic' | 'table-cells' | 'table-10k';

function Basic(): JSX.Element {
  const model = useMemo(
    () =>
      tableModel(
        joinRefs(),
        null,
        { ...DEFAULT_TABLE_OPTIONS, joinBy: ['instance'] },
        { unit: { kind: 'none' }, thresholds: TH, legendFormat: null },
      ),
    [],
  );
  const [state, setState] = useState<TableState>(() =>
    tableState(
      {
        columns: [
          {
            field: 'instance',
            cell: { type: 'link', url: '/t/demo/explore?q=up{instance="${instance}"}' },
          },
          { field: 'Value #A', cell: { type: 'colorText' } },
          { field: 'Value #B' },
        ],
      },
      model.fields,
    ),
  );
  return (
    <TablePanel
      model={model}
      state={state}
      onState={setState}
      title={t('tableGallery.basic')}
      panelId={null}
      timeZone="UTC"
      selection={null}
    />
  );
}

/** `colorBackground` (T22-025): A basic, colouring its row; B the threshold ramp up to its state. */
function Cells(): JSX.Element {
  const model = useMemo(
    () =>
      tableModel(
        stateRefs(),
        null,
        { ...DEFAULT_TABLE_OPTIONS, joinBy: ['instance'] },
        { unit: { kind: 'none' }, thresholds: TH, legendFormat: null },
      ),
    [],
  );
  const [state, setState] = useState<TableState>(() =>
    tableState(
      {
        columns: [
          { field: 'instance' },
          { field: 'Value #A', cell: { type: 'colorBackground', row: true } },
          { field: 'Value #B', cell: { type: 'colorBackground', mode: 'gradient' } },
        ],
      },
      model.fields,
    ),
  );
  return (
    <TablePanel
      model={model}
      state={state}
      onState={setState}
      title={t('tableGallery.cells')}
      panelId={null}
      timeZone="UTC"
      selection={null}
    />
  );
}

function TenK(): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [t0] = useState(() => performance.now());
  const model = useMemo(
    () =>
      tableModel(wide(10_000, 19), null, DEFAULT_TABLE_OPTIONS, {
        unit: { kind: 'none' },
        thresholds: null,
        legendFormat: null,
      }),
    [],
  );
  const [built] = useState(() => performance.now());
  const [state, setState] = useState<TableState>(() => tableState(undefined, model.fields));
  // bench:table-dom: the model's time, and the first paint after it (the frame after the commit).
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    el.dataset['modelMs'] = String(Math.round(built - t0));
    requestAnimationFrame(() => {
      setTimeout(() => {
        el.dataset['firstPaintMs'] = String(Math.round(performance.now() - built));
      }, 0);
    });
  }, [built, t0]);
  return (
    <div ref={ref} className={cx(own['body'])} data-table-bench="">
      <TablePanel
        model={model}
        state={state}
        onState={setState}
        title={t('tableGallery.tenK')}
        panelId="gallery-10k"
        timeZone="UTC"
        selection={null}
      />
    </div>
  );
}

export function TableGalleryPage(): JSX.Element {
  usePageTitle(t('tableGallery.title'));
  const page = new URLSearchParams(useLocation().search).get('page');
  const which: Page = page === 'table-10k' || page === 'table-cells' ? page : 'table-basic';
  return (
    <div className={cx(styles['page'])}>
      <p className={cx(styles['intro'])}>{t('tableGallery.intro')}</p>
      <section className={cx(styles['panel'])} data-gallery-id={which}>
        <h2 className={cx(styles['title'])}>
          {which === 'table-10k'
            ? t('tableGallery.tenK')
            : which === 'table-cells'
              ? t('tableGallery.cells')
              : t('tableGallery.basic')}
        </h2>
        {which === 'table-10k' ? (
          <TenK />
        ) : (
          <div className={cx(own['body'])}>{which === 'table-cells' ? <Cells /> : <Basic />}</div>
        )}
      </section>
    </div>
  );
}
