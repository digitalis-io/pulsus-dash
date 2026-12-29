/**
 * The panel editor's section Mappings (#423; VIZ-141, VIZ-144, T28 §4.2), after Thresholds: what the values of the
 * whole panel show in words and colours (`vis.fields.defaults.mappings`), and the text of a value that isn't there.
 */
import { memo, useId, useMemo, useState, type JSX } from 'react';
import type { DataPanelSpec, FieldDefaults } from '../../api/types';
import { propError, withFieldConfig, withoutProp } from '../../boards/fieldsEditor';
import { judgesOfAll } from '../../boards/fieldJudges';
import { valuesNow, type FieldValues } from '../../boards/fieldValues';
import { readsOf, showsMean } from '../../boards/mappingNotes';
import { tp } from '../../boards/t';
import { cx } from '../../kit/cx';
import type { FieldInfo } from '../../vis/fields';
import fields from './FieldsSection.module.css';
import { MappingsField, NoValueField } from './MappingsField';
import section from './StyleSection.module.css';

type Vis = DataPanelSpec['vis'];

export interface MappingsSectionProps {
  /** The vis of a panel of a kind with fields (`FIELD_KINDS`). */
  readonly vis: Vis;
  /** The preview's fields and their values; null before a result. */
  readonly infos: readonly FieldInfo[] | null;
  readonly values: FieldValues | null;
  /** Save errors under the panel's `/vis/fields`, mapped. */
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: Vis, o?: { typing?: true }) => void;
}

const PANEL = { id: 'panel', about: 'panel' };

export const MappingsSection = memo(function MappingsSection(p: MappingsSectionProps): JSX.Element {
  const { vis, infos, values, errorAt, readOnly } = p;
  const [open, setOpen] = useState(true);
  const headerId = useId();
  const defaults: FieldDefaults = vis.fields?.defaults ?? {};
  const { mappings, noValue } = defaults;
  const now = useMemo(() => valuesNow(values, null), [values]);
  const first = infos?.find((f) => f.type === 'number');
  // Of all the panel's values: no override is about them.
  const reads = useMemo(
    () => readsOf({ ...vis, fields: { ...vis.fields, overrides: [] } }, first),
    [vis, first],
  );
  const judges = useMemo(() => judgesOfAll(vis, infos ?? []), [vis, infos]);
  // An edit that the rules refuse, said until the next one that they take.
  const [refused, setRefused] = useState<{ readonly id: string; readonly text: string } | null>(
    null,
  );
  const set = (id: 'mappings' | 'noValue', next: unknown, typing: boolean): void => {
    const all: FieldDefaults =
      next === undefined ? withoutProp(defaults, id) : { ...defaults, [id]: next };
    const text = propError(vis, 'defaults', all);
    setRefused(text === null ? null : { id, text });
    if (text !== null) return;
    p.onVis(withFieldConfig(vis, { defaults: all }), typing ? { typing: true } : undefined);
  };
  const n = mappings?.length ?? 0;
  return (
    <section
      className={cx(section['section'])}
      aria-labelledby={headerId}
      data-mappings-section=""
      data-open={open ? '' : undefined}
    >
      <div className={cx(fields['header'])}>
        <h3 className={cx(section['header'], fields['title'])}>
          <button
            type="button"
            id={headerId}
            className={cx(section['toggle'])}
            aria-expanded={open}
            onClick={() => {
              setOpen((x) => !x);
            }}
          >
            <span className={cx(section['chevron'])} aria-hidden="true" />
            {tp('editor.fields.mappings')}
          </button>
        </h3>
        {n > 0 && (
          <span className={cx(fields['count'])} aria-hidden="true">
            {n}
          </span>
        )}
      </div>
      {/* Folded it stays: what is typed and not stored yet is in it. */}
      <div className={cx(section['body'])} hidden={!open}>
        <MappingsField
          kind={vis.kind}
          at="panel"
          owner={PANEL}
          value={mappings}
          holds={vis.kind === 'table' ? 'both' : 'numbers'}
          inherited={false}
          reads={reads}
          thresholds={judges}
          mean={showsMean(vis)}
          now={now}
          counted={values?.counted === true}
          errorAt={(suffix) =>
            (suffix === '' && refused?.id === 'mappings' ? refused.text : null) ??
            errorAt(`/defaults/mappings${suffix}`)
          }
          readOnly={readOnly}
          onAsked={() => {
            setOpen(true);
          }}
          onChange={(next, typing) => {
            set('mappings', next, typing);
          }}
        />
        <NoValueField
          value={noValue}
          error={(refused?.id === 'noValue' ? refused.text : null) ?? errorAt('/defaults/noValue')}
          readOnly={readOnly}
          onChange={(next) => {
            set('noValue', next, true);
          }}
        />
      </div>
    </section>
  );
});
