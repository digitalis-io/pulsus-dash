/**
 * The panel and widget editors on demand (#752): each is a dynamic entry (`PanelEditor-*`,
 * `WidgetEditor-*`), so a board loads neither, nor the query editor and options they hold, until it
 * edits. The board page starts both imports as an edit starts (`preloadBoardEditors`: Edit board,
 * a panel's Edit, the Inspector's Edit query), so the dialog's chunk is usually in before the
 * dialog renders. Until it is, the editor's modal shell shows (`LazyDialog`: Loading editor…,
 * Cancel); a failed import shows its notice there, with Retry and Close, and the draft is kept.
 */
import type { ComponentProps, JSX, ReactNode } from 'react';
import type { PanelSpec } from '../../api/types';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import styles from './Board.module.css';
import { columnMappingsLoader } from './ColumnFormatPopover';
import { colourPickerLoader } from './LegendSwatch';
import { dialogLoader, LazyDialog } from './lazyDialog';
import { PanelBoundary, PanelBroken } from './PanelBoundary';
import { panelCard } from './panelCard';
import type { PanelEditor } from './PanelEditor';
import type { WidgetEditor } from './WidgetEditor';

type PanelEditorProps = ComponentProps<typeof PanelEditor>;
type WidgetEditorProps = ComponentProps<typeof WidgetEditor>;

export const panelEditorLoader = dialogLoader<PanelEditorProps>(async () => {
  const m = await import('./PanelEditor');
  return m.PanelEditor;
});
export const widgetEditorLoader = dialogLoader<WidgetEditorProps>(async () => {
  const m = await import('./WidgetEditor');
  return m.WidgetEditor;
});

/** Starts the imports of both editors, of the legend's colours and of a column's mappings (a no-op once loaded); a failure shows when a slot renders. */
export function preloadBoardEditors(): Promise<unknown> {
  return Promise.allSettled([
    panelEditorLoader.load(),
    widgetEditorLoader.load(),
    colourPickerLoader.load(),
    columnMappingsLoader.load(),
  ]);
}

/** An editor that throws, for a panel that can't be drawn, say, leaves the board and the draft (#888). */
function Guarded({
  p,
  title,
  children,
}: {
  readonly p: Pick<PanelEditorProps, 'onClose' | 'onRemove' | 'readOnly'> & {
    readonly panel: PanelSpec;
  };
  readonly title: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <PanelBoundary
      of={p.panel}
      fallback={(again) => (
        <ModalDialog
          title={title}
          isOpen
          onOpenChange={(open) => {
            if (!open) p.onClose();
          }}
        >
          <PanelBroken again={again} />
          <div className={cx(styles['dialogActions'])}>
            <Button onPress={p.onRemove} isDisabled={p.readOnly}>
              {t('editor.remove')}
            </Button>
            <Button variant="primary" slot="close">
              {t('panel.close')}
            </Button>
          </div>
        </ModalDialog>
      )}
    >
      {children}
    </PanelBoundary>
  );
}

/** The panel editor dialog, or its shell until its chunk is in. */
export function PanelEditorSlot(p: PanelEditorProps): JSX.Element {
  return (
    <Guarded p={p} title={t('editor.title')}>
      <LazyDialog
        loader={panelEditorLoader}
        props={p}
        title={t('editor.title')}
        size="workspace"
        origin={() => panelCard(document, p.panel.id)}
        failed={t('board.editorLoadFailed')}
        onClose={p.onClose}
      />
    </Guarded>
  );
}

/** The widget editor dialog, or its shell until its chunk is in. */
export function WidgetEditorSlot(p: WidgetEditorProps): JSX.Element {
  return (
    <Guarded p={p} title={t(p.def.editTitle)}>
      <LazyDialog
        loader={widgetEditorLoader}
        props={p}
        title={t(p.def.editTitle)}
        size="workspace"
        origin={() => panelCard(document, p.panel.id)}
        failed={t('board.editorLoadFailed')}
        onClose={p.onClose}
      />
    </Guarded>
  );
}
