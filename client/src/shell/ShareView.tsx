/** Share (IA-023, T08-015): a popover dialog with the view's share controls. */
import { DialogTrigger, Heading } from 'react-aria-components';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { Dialog } from '../kit/Dialog';
import { Icon } from '../kit/Icon';
import { Popover } from '../kit/Popover';
import { ShareLinkControls } from './ShareLinkControls';
import styles from './ShareView.module.css';

/** `title`: of another page than a board. */
export function ShareView({ title = t('board.shareTitle') }: { readonly title?: string }) {
  return (
    <DialogTrigger>
      <Button variant="ghost">
        <Icon name="share-2" />
        {t('board.share')}
      </Button>
      <Popover placement="bottom end" wash>
        <Dialog aria-label={title} className={cx(styles['share'])}>
          <Heading slot="title" className={cx(styles['shareTitle'])}>
            <span className={cx(styles['shareIcon'])}>
              <Icon name="share-2" />
            </span>
            {title}
          </Heading>
          <ShareLinkControls />
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
