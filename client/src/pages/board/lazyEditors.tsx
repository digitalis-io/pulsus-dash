/**
 * The panel and widget editors on demand (#752): each is a dynamic entry (`PanelEditor-*`,
 * `WidgetEditor-*`), so a board loads neither, nor the query editor and options they hold, until it
 * edits. The board page starts both imports as an edit starts (`preloadBoardEditors`: Edit board,
 * a panel's Edit, the Inspector's Edit query), so the dialog's chunk is usually in before the
 * dialog renders. Each slot fixes its component at mount, as the grid does (#649): the loaded one
 * when its chunk has arrived, else a lazy one, so a chunk arriving later never remounts an open
 * editor. A chunk that fails to load shows a notice in place of the dialog; the draft is kept.
 */
import { lazy, Suspense, useState, type ComponentProps, type ComponentType, type JSX } from 'react';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { ChunkBoundary } from '../../widgets/text/ChunkBoundary';
import styles from './Board.module.css';
import type { PanelEditor } from './PanelEditor';
import type { WidgetEditor } from './WidgetEditor';

type PanelEditorProps = ComponentProps<typeof PanelEditor>;
type WidgetEditorProps = ComponentProps<typeof WidgetEditor>;

let panelEditor: ComponentType<PanelEditorProps> | null = null;
let widgetEditor: ComponentType<WidgetEditorProps> | null = null;

const loadPanelEditor = () =>
  import('./PanelEditor').then((m) => {
    panelEditor = m.PanelEditor;
    return { default: m.PanelEditor };
  });
const loadWidgetEditor = () =>
  import('./WidgetEditor').then((m) => {
    widgetEditor = m.WidgetEditor;
    return { default: m.WidgetEditor };
  });

const LazyPanelEditor = lazy(loadPanelEditor);
const LazyWidgetEditor = lazy(loadWidgetEditor);

/** Starts both editors' imports (a no-op once loaded); a failure shows when a slot renders. */
export function preloadBoardEditors(): Promise<unknown> {
  return Promise.all([loadPanelEditor(), loadWidgetEditor()]);
}

function LoadFailed(): JSX.Element {
  return (
    <p role="alert" className={cx(styles['notice'])} data-editor-load-failed="">
      {t('board.editorLoadFailed')}
    </p>
  );
}

/** The panel editor dialog, once its chunk is in. */
export function PanelEditorSlot(p: PanelEditorProps): JSX.Element {
  const [Editor] = useState<ComponentType<PanelEditorProps>>(() => panelEditor ?? LazyPanelEditor);
  return (
    <ChunkBoundary fallback={<LoadFailed />}>
      <Suspense fallback={null}>
        <Editor {...p} />
      </Suspense>
    </ChunkBoundary>
  );
}

/** The widget editor dialog, once its chunk is in. */
export function WidgetEditorSlot(p: WidgetEditorProps): JSX.Element {
  const [Editor] = useState<ComponentType<WidgetEditorProps>>(
    () => widgetEditor ?? LazyWidgetEditor,
  );
  return (
    <ChunkBoundary fallback={<LoadFailed />}>
      <Suspense fallback={null}>
        <Editor {...p} />
      </Suspense>
    </ChunkBoundary>
  );
}
