/**
 * The panel and widget editors on demand (#752): each is a dynamic entry (`PanelEditor-*`,
 * `WidgetEditor-*`), so a board loads neither, nor the query editor and options they hold, until it
 * edits. The board page starts both imports as an edit starts (`preloadBoardEditors`: Edit board,
 * a panel's Edit, the Inspector's Edit query), so the dialog's chunk is usually in before the
 * dialog renders. Until it is, the editor's modal shell shows (`LazyDialog`: Loading editor…,
 * Cancel); a failed import shows its notice there, with Retry and Close, and the draft is kept.
 */
import type { ComponentProps, JSX } from 'react';
import { t } from '../../i18n/t';
import { dialogLoader, LazyDialog } from './lazyDialog';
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

/** Starts both editors' imports (a no-op once loaded); a failure shows when a slot renders. */
export function preloadBoardEditors(): Promise<unknown> {
  return Promise.allSettled([panelEditorLoader.load(), widgetEditorLoader.load()]);
}

/** The panel editor dialog, or its shell until its chunk is in. */
export function PanelEditorSlot(p: PanelEditorProps): JSX.Element {
  return (
    <LazyDialog
      loader={panelEditorLoader}
      props={p}
      title={t('editor.title')}
      size="workspace"
      origin={() => panelCard(document, p.panel.id)}
      failed={t('board.editorLoadFailed')}
      onClose={p.onClose}
    />
  );
}

/** The widget editor dialog, or its shell until its chunk is in. */
export function WidgetEditorSlot(p: WidgetEditorProps): JSX.Element {
  return (
    <LazyDialog
      loader={widgetEditorLoader}
      props={p}
      title={t(p.def.editTitle)}
      size="workspace"
      origin={() => panelCard(document, p.panel.id)}
      failed={t('board.editorLoadFailed')}
      onClose={p.onClose}
    />
  );
}
