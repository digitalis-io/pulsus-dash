/**
 * The menu on a phone (#883, VL-017): a button in the page header, and the sidebar as a sheet over the
 * page from the left. It is a modal dialog: the focus goes into it and back to the button, and Escape, a
 * press beside it and its own button close it, as does choosing a page. It is closed at every load, and
 * neither reads nor writes what was chosen for the sidebar of a wide window.
 */
import { useState } from 'react';
import { Dialog, DialogTrigger, Modal, ModalOverlay } from 'react-aria-components';
import { NavigationType, useLocation, useNavigationType } from 'react-router';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { IconButton } from '../kit/IconButton';
import { usePhone } from '../state/usePhone';
import { Sidebar } from './Sidebar';
import styles from './PhoneMenu.module.css';

export function PhoneMenu() {
  const phone = usePhone();
  const [was, setWas] = useState(phone);
  const [open, setOpen] = useState(false);
  const { key, pathname } = useLocation();
  const type = useNavigationType();
  const [at, setAt] = useState({ key, pathname });
  if (at.key !== key) {
    setAt({ key, pathname });
    // A page that only replaces its own address (its time, its variables) leaves the menu open.
    if (at.pathname !== pathname || type !== NavigationType.Replace) setOpen(false);
  }
  const close = (): void => {
    setOpen(false);
  };
  if (was !== phone) {
    setWas(phone);
    // A phone that is turned: what is being typed in a dialog opened from the menu stays, and so the menu.
    if (!phone && document.querySelectorAll('[role$="dialog"]').length < 2) setOpen(false);
  }
  if (!phone && !open) return null;
  return (
    <DialogTrigger isOpen={open} onOpenChange={setOpen}>
      <IconButton
        icon="panel-left-open"
        aria-label={t('nav.openMenu')}
        className={cx(styles['button'])}
      />
      <ModalOverlay isDismissable className={cx(styles['overlay'])}>
        <Modal className={cx(styles['sheet'])}>
          <Dialog
            aria-label={t('nav.menu')}
            className={cx(styles['dialog'])}
            onClick={(e) => {
              // A link that the router follows, also to the page that is open; not one for a new tab.
              if (e.defaultPrevented && (e.target as Element).closest('a') !== null) close();
            }}
          >
            <Sidebar state="expanded" onToggle={close} sheet />
          </Dialog>
        </Modal>
      </ModalOverlay>
    </DialogTrigger>
  );
}
