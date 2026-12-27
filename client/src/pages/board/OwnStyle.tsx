/**
 * The Style property of an override (#565; T28 §4.2, T27-010, VIZ-149): the groups the panel's Style
 * section has, for the series the card matches. One group shows at a time, so a card stays short: a
 * strip names all six, with a dot on each that sets something, a mark on one whose value a save
 * refused, and that one opens first.
 */
import { useState, type JSX } from 'react';
import type { VisOptions } from '../../api/types';
import { GROUP_KEYS, groupStored, OWN_GROUPS, type OwnGroupId } from '../../boards/styleEditor';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { SegmentedControl } from '../../kit/SegmentedControl';
import styles from './FieldsSection.module.css';
import { ControlError } from './StyleFields';
import { StyleGroups } from './StyleGroups';

export interface OwnStyleProps {
  readonly options: VisOptions | undefined;
  /** What each matched series is drawn with without this card; never empty. */
  readonly inherited: readonly VisOptions[];
  readonly implicitNulls: 'gap' | 'zero' | null;
  readonly readOnly: boolean;
  /** The save error under the override's `/set/style`, mapped. */
  readonly errorAt: (suffix: string) => string | null;
  readonly write: (next: VisOptions | undefined, typing: boolean) => string | null;
  readonly onRemove: () => void;
}

export function OwnStyle(p: OwnStyleProps): JSX.Element {
  const [chosen, setChosen] = useState<OwnGroupId | null>(null);
  const refused = OWN_GROUPS.filter((g) => GROUP_KEYS[g].some((k) => p.errorAt(`/${k}`) !== null));
  const [seen, setSeen] = useState('');
  // A save that refuses a value shows it, whatever was open.
  if (seen !== refused.join()) {
    setSeen(refused.join());
    if (refused.length > 0) setChosen(null);
  }
  const [first] = useState(() => OWN_GROUPS.find((g) => groupStored(g, p.options)) ?? 'graph');
  const shown = chosen ?? refused[0] ?? first;
  const name = t('editor.fields.style');
  return (
    <div role="group" aria-label={name} className={cx(styles['style'])} data-part="style">
      <div className={cx(styles['styleHead'])}>
        <span className={cx(styles['styleName'])} aria-hidden="true">
          {name}
        </span>
        <IconButton
          icon="x"
          aria-label={t('editor.fields.removeProperty', { name })}
          className={cx(styles['styleDrop'])}
          isDisabled={p.readOnly}
          onPress={p.onRemove}
        />
      </div>
      <div className={cx(styles['styleTabs'])}>
        <SegmentedControl<OwnGroupId>
          label={t('editor.fields.styleGroup')}
          options={OWN_GROUPS.map((id) => {
            const label = t(`editor.style.group.${id}`);
            const bad = refused.includes(id);
            return groupStored(id, p.options) || bad
              ? {
                  id,
                  label,
                  ariaLabel: t(bad ? 'editor.fields.styleRefused' : 'editor.fields.styleSet', {
                    group: label,
                  }),
                  glyph: <i className={cx(styles['set'])} data-refused={bad ? '' : undefined} />,
                }
              : { id, label };
          })}
          value={shown}
          onChange={setChosen}
        />
      </div>
      <ControlError error={p.errorAt('')} />
      <StyleGroups
        options={p.options}
        inherited={p.inherited}
        implicitNulls={p.implicitNulls}
        groups={[shown]}
        readOnly={p.readOnly}
        errorAt={(key) => p.errorAt(`/${key}`)}
        write={p.write}
      />
    </div>
  );
}
