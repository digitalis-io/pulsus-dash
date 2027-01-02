/**
 * The share controls of a view (IA-023, T08-015, T03-017): `Keep relative`, `Copy link`, the copy
 * status and the `Share link` fallback field shown when the clipboard is unavailable. Copy link
 * pins relative times to the clock anchor unless Keep relative is checked, and carries the page's
 * own parameters (a board's variables, filters and section overrides; IA-022, IA-023). A link over
 * the board link budget is not copied. Used by the time range dialog and by the board's Share
 * popover; reads the route and the time Context.
 */
import { useState } from 'react';
import { useLocation } from 'react-router';
import { t } from '../i18n/start';
import { Button } from '../kit/Button';
import { Checkbox } from '../kit/Checkbox';
import { cx } from '../kit/cx';
import { Icon } from '../kit/Icon';
import { useTimeContext } from '../state/useTimeContext';
import { buildShareUrl, parseViewUrl } from '../state/viewUrl';
import { CopyResult } from './CopyResult';
import styles from './ShareLinkControls.module.css';
import { useCopyLink } from './useCopyLink';

/** A fragment: its parent lays the rows out. */
export function ShareLinkControls() {
  const { search, rest, timeZone, anchorMs } = useTimeContext();
  const { pathname } = useLocation();
  const [keepRelative, setKeepRelative] = useState(false);
  const link = useCopyLink();

  const view = parseViewUrl(pathname, anchorMs, timeZone);
  const copyLink = (): void => {
    if (view === null) return;
    link.copy(
      buildShareUrl(
        globalThis.location.origin,
        { route: view.route, context: search },
        { keepRelative, anchorMs, timeZone, rest },
      ),
    );
  };

  return (
    <>
      {view !== null && (
        <div className={cx(styles['share'])}>
          <Checkbox isSelected={keepRelative} onChange={setKeepRelative}>
            {t('time.keepRelative')}
          </Checkbox>
          <Button onPress={copyLink}>
            <Icon name="link" />
            {t('time.copyLink')}
          </Button>
        </div>
      )}
      <CopyResult {...link} />
    </>
  );
}
