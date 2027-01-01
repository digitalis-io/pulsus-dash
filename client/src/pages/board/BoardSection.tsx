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
import type { ReactNode } from 'react';
import type { SectionSpec } from '../../api/types';
import { useShownTitle } from '../../boards/useShownTitle';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { Icon } from '../../kit/Icon';
import { Section, SECTION_HUES } from '../../kit/Section';
import { TextField } from '../../kit/TextField';
import type { WidgetDef } from '../../widgets/registry';
import { AddWidgetMenu } from './AddWidgetMenu';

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
  const edit = mode === 'edit';
  const shown = useShownTitle(section.title);
  const title = shown === '' ? t('section.untitled') : shown;
  return (
    <Section
      data-section={section.id}
      hue={sectionHue(index)}
      title={title}
      count={countText(section.panels.length)}
      isFolded={collapsed}
      onToggle={onToggle}
      isToggleDisabled={edit && busy}
      actions={
        edit && (
          <>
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
          </>
        )
      }
    >
      {children}
    </Section>
  );
}
