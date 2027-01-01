/** The lists of a query page as a sheet from the bottom, where there is no room for them beside the results. */
import { useEffect, type JSX, type ReactNode } from 'react';
import { Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components';
import { tw } from '../../../i18n/messages.queryFrame';
import { cx } from '../../../kit/cx';
import { IconButton } from '../../../kit/IconButton';
import styles from './frame.module.css';

export function Sheet({
  title,
  isOpen,
  onOpenChange,
  children,
}: {
  readonly title: string;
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
        <Dialog className={cx(styles['dialog'])} data-sheet="">
          <header className={cx(styles['sheetHead'])}>
            <Heading slot="title" level={2}>
              {title}
            </Heading>
            <IconButton slot="close" icon="x" aria-label={tw('close')} />
          </header>
          <div className={cx(styles['sheetBody'])}>{children}</div>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
