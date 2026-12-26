/**
 * A panel at full screen (plan #61 Part B §4.3): a modal titled with the panel title, the same
 * body filling most of the viewport, and Close. Escape closes; focus returns to the trigger. It
 * shows the panel's own run (plan #64 §3.7): the panel queries while it is open. A LogQL stream
 * panel's `LogStream` shows here on the panel's pager while the panel body yields (plan #67 §3.5).
 * A bar chart shows with the panel's toggles and pick (plan #173 Part 3b §4.3): a click closes the
 * dialog, then inspects; a brush and a clear act in place.
 */
import { useRef, type ReactNode } from 'react';
import type { PanelView } from '../../boards/panelRun';
import { BarsNote, BarsNoteContext, useBarsNote } from '../../charts/barsNote';
import type { FrameSize } from '../../charts/ChartFrame';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { ModalDialog } from '../../kit/Dialog';
import styles from './Board.module.css';
import { PanelBody, type PanelCategory, type PanelGeo } from './PanelFrame';
import type { PanelTableBody } from './TablePanelBody';
import type { PanelChartAlerts } from './AlertLayer';

export function PanelFullScreen({
  isOpen,
  title,
  view,
  onNarrow,
  category,
  geo,
  table,
  onClose,
  origin,
  alerts,
  over = null,
  note = null,
}: {
  isOpen: boolean;
  title: string;
  view: PanelView;
  onNarrow: () => void;
  /** A bar chart's state and actions, shared with the panel (plan #173 Part 3b §4.3). */
  category?: PanelCategory;
  /** A geomap panel's options, run and unit (plan #234 Part 3 §4.7). */
  geo?: PanelGeo;
  /** A table panel's refs and options (#414); it does not inspect from the modal. */
  table?: PanelTableBody;
  onClose: () => void;
  /** The panel card it zooms open from and back into (#282). */
  origin?: () => Element | null;
  /** A board line panel's alert model, as on the board (#526 part B). */
  alerts?: PanelChartAlerts | undefined;
  /** Shown over the dialog (#526 part B: the panel's Alerts list opened from its chart). */
  over?: ReactNode;
  /** Beside Close: the age of the newest value (#865). */
  note?: ReactNode;
}) {
  // Its own size memo, kept across close and reopen (#90).
  const frameSize = useRef<FrameSize | null>(null);
  // The note of merged bars stands beside Close, clear of the bars (#849).
  const barsNote = useBarsNote();
  return (
    <ModalDialog
      title={title}
      isOpen={isOpen}
      size="wide"
      {...(origin === undefined ? {} : { origin })}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <div className={cx(styles['fullBody'])}>
        {isOpen && (
          <BarsNoteContext.Provider value={barsNote}>
            <PanelBody
              title={title}
              view={view}
              sizeMemo={frameSize}
              onNarrow={onNarrow}
              {...(category === undefined ? {} : { category })}
              {...(geo === undefined ? {} : { geo })}
              {...(table === undefined ? {} : { table })}
              alerts={alerts}
            />
          </BarsNoteContext.Provider>
        )}
      </div>
      {over}
      <div className={cx(styles['dialogActions'])}>
        <div className={cx(styles['fullNote'])}>
          <BarsNote store={barsNote} />
          {note}
        </div>
        <Button variant="primary" slot="close">
          {t('panel.close')}
        </Button>
      </div>
    </ModalDialog>
  );
}
