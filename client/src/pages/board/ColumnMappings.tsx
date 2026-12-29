/**
 * A table column's own value mappings and no-value text in its header's popover (#423; VIZ-141, T28-005, T28 §4.2),
 * loaded on demand (`columnMappingsLoader`): the same editor as the panel's, with the column's values of now.
 */
import { useEffect, useMemo, useRef, type JSX } from 'react';
import type { DataPanelSpec, FieldProps } from '../../api/types';
import { othersOf } from '../../boards/columnFormat';
import { judgesOf } from '../../boards/fieldJudges';
import type { FieldPropId } from '../../boards/fieldsEditor';
import { valuesNow, valuesOfTable } from '../../boards/fieldValues';
import { mapsElsewhere, readsOf, showsMean } from '../../boards/mappingNotes';
import { cx } from '../../kit/cx';
import type { FieldInfo } from '../../vis/fields';
import styles from './ColumnFormatPopover.module.css';
import { MappingsField, NoValueField } from './MappingsField';

export interface ColumnMappingsProps {
  readonly vis: DataPanelSpec['vis'];
  readonly column: FieldInfo;
  readonly model: Parameters<typeof valuesOfTable>[0];
  /** What the column alone sets. */
  readonly own: FieldProps;
  readonly errorOf: (id: FieldPropId) => string | null;
  readonly readOnly: boolean;
  /** null takes the property away. */
  readonly onCommit: (id: FieldPropId, v: unknown, typing: boolean) => void;
}

const COLUMN = { id: 'column', about: 'column' };

export function ColumnMappings(p: ColumnMappingsProps): JSX.Element {
  const { vis, column, own, model, errorOf, readOnly, onCommit } = p;
  const root = useRef<HTMLDivElement>(null);
  const number = column.type === 'number';
  const reads = useMemo(() => (number ? readsOf(vis, column) : null), [number, vis, column]);
  const judges = useMemo(() => judgesOf(vis, [column]), [vis, column]);
  const inherited = useMemo(
    () => mapsElsewhere(vis, othersOf(vis.fields, column), [column]),
    [vis, column],
  );
  const now = useMemo(
    () => valuesNow(valuesOfTable(model), new Set([column.key])),
    [model, column],
  );
  useEffect(() => {
    // Once the popover has its place.
    const id = requestAnimationFrame(() => {
      root.current?.querySelector<HTMLElement>('[data-part="mappings"] input')?.focus();
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, []);
  return (
    <div ref={root} className={cx(styles['form'])}>
      <MappingsField
        kind="table"
        at="column"
        owner={COLUMN}
        value={own.mappings}
        holds={number ? 'numbers' : 'texts'}
        inherited={inherited}
        reads={reads}
        thresholds={judges}
        mean={showsMean(vis, column.key)}
        now={now}
        counted
        errorAt={(suffix) => (suffix === '' ? errorOf('mappings') : null)}
        readOnly={readOnly}
        onChange={(next, typing) => {
          onCommit('mappings', next ?? null, typing);
        }}
      />
      <NoValueField
        value={own.noValue}
        error={errorOf('noValue')}
        readOnly={readOnly}
        onChange={(next) => {
          onCommit('noValue', next ?? null, true);
        }}
      />
    </div>
  );
}
