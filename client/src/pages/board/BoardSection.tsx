/**
 * A board section (plan #61 Part C §4.2, Appendix C-A §A.11; SRF-016, T07-012): a heading whose
 * button discloses the section's grid, the panel count and, in Edit mode, the title field, Add
 * panel, Add widget (plan #198 Part 3a §4.4) and Remove section. A collapsed section renders no grid, so its panels mount no frame and
 * never query.
 *
 * Each section sits on its own surface (owner decision 2026-12-03): a recessed tray its panels sit
 * on as cards, in an identity hue by its index (`SECTION_HUES` in turn): the tray's tint and ring,
 * the title strip's wash, a swatch by the title and the chevron. The title strip stays in view
 * while the section scrolls under it, where the browser supports scroll-state queries.
 */
import { useId, type ReactNode } from 'react';
import type { SectionSpec } from '../../api/types';
import { useShownTitle } from '../../boards/useShownTitle';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { TextField } from '../../kit/TextField';
import type { WidgetDef } from '../../widgets/registry';
import { AddWidgetMenu } from './AddWidgetMenu';
import styles from './Board.module.css';

export interface BoardSectionProps {
  section: SectionSpec;
  index: number;
  mode: 'view' | 'edit';
  collapsed: boolean;
  /** A save or Discard's reload is in flight: the Edit controls are read-only. */
  busy: boolean;
  /** The message of the `/sections/<index>/title` error, if any. */
  titleError: string | null;
  onToggle: () => void;
  onTitle: (title: string) => void;
  onAddPanel: () => void;
  /** A widget kind from the section's Add widget. */
  onAddWidget: (def: WidgetDef) => void;
  onRemove: () => void;
  /** The section grid; rendered only when not collapsed. */
  children: ReactNode;
}

/** The number of curated section hues (`section-hue-1`…`section-hue-6` in the tokens). */
export const SECTION_HUES = 6;

/** The hue (1-based) of the section at `index`: the curated hues in turn. */
export function sectionHue(index: number): number {
  return (((index % SECTION_HUES) + SECTION_HUES) % SECTION_HUES) + 1;
}

function countText(n: number): string {
  if (n === 0) return t('section.count.none');
  if (n === 1) return t('section.count.one');
  return t('section.count.many', { n });
}

export function BoardSection({
  section,
  index,
  mode,
  collapsed,
  busy,
  titleError,
  onToggle,
  onTitle,
  onAddPanel,
  onAddWidget,
  onRemove,
  children,
}: BoardSectionProps) {
  const id = useId();
  const headingId = `${id}-heading`;
  const gridId = `${id}-grid`;
  const edit = mode === 'edit';
  const shown = useShownTitle(section.title);
  const title = shown === '' ? t('section.untitled') : shown;
  return (
    <section
      aria-labelledby={headingId}
      data-section={section.id}
      data-collapsed={collapsed ? '' : undefined}
      data-hue={sectionHue(index)}
      className={cx(styles['section'])}
    >
      <div className={cx(styles['sectionHeader'])}>
        <div className={cx(styles['sectionBar'])}>
          <h2 id={headingId} className={cx(styles['sectionTitle'])}>
            <Button
              variant="ghost"
              aria-expanded={!collapsed}
              aria-controls={gridId}
              isDisabled={edit && busy}
              onPress={onToggle}
              className={cx(styles['sectionToggle'])}
            >
              <span className={cx(styles['sectionChevron'])}>
                <Icon name="chevron-right" />
              </span>
              <span aria-hidden="true" className={cx(styles['sectionSwatch'])} />
              {title}
            </Button>
          </h2>
          <span className={cx(styles['sectionCount'])}>{countText(section.panels.length)}</span>
          {edit && (
            <div className={cx(styles['sectionActions'])}>
              <TextField
                label={t('section.titleField', { n: index + 1 })}
                value={section.title}
                onChange={onTitle}
                isReadOnly={busy}
                error={titleError}
              />
              <Button
                aria-label={t('section.addPanel', { title })}
                isDisabled={busy}
                onPress={onAddPanel}
              >
                <Icon name="plus" />
                {t('board.addPanel')}
              </Button>
              <AddWidgetMenu
                label={t('section.addWidget', { title })}
                busy={busy}
                onAdd={onAddWidget}
              />
              <Button
                aria-label={t('section.remove', { title })}
                isDisabled={busy}
                onPress={onRemove}
              >
                {t('section.removeVisible')}
              </Button>
            </div>
          )}
        </div>
      </div>
      {!collapsed && (
        <div id={gridId} className={cx(styles['sectionBody'])}>
          {children}
        </div>
      )}
    </section>
  );
}
