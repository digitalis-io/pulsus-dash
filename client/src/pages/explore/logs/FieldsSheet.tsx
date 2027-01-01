/** The fields as a sheet from the bottom, where there is no room for them beside the lines (SRF-035). */
import { type JSX, type ReactNode, useEffect } from 'react';
import { Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components';
import { tl } from '../../../i18n/messages.logPage';
import { cx } from '../../../kit/cx';
import { IconButton } from '../../../kit/IconButton';
import styles from './LogFields.module.css';

export function FieldsSheet({
  isOpen,
  onOpenChange,
  children,
}: {
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}): JSX.Element {
  // A press can take its own button away. Until the focus is back in the sheet, Esc would reach nobody.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && document.activeElement === document.body) onOpenChange(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [isOpen, onOpenChange]);
  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable
      className={cx(styles['overlay'])}
    >
      <Modal className={cx(styles['sheet'])}>
        <Dialog className={cx(styles['dialog'])}>
          <header className={cx(styles['sheetHead'])}>
            <Heading slot="title" level={2}>
              {tl('fields')}
            </Heading>
            <IconButton slot="close" icon="x" aria-label={tl('fields.close')} />
          </header>
          <div className={cx(styles['sheetBody'])}>{children}</div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
