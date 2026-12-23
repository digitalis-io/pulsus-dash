/** The page of a message's link whose alert could not be read (#795): try again, or go to the rule. */
import type { JSX } from 'react';
import { Link, useLoaderData, useRevalidator } from 'react-router';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import pages from '../pages/pages.module.css';
import { usePageTitle } from '../shell/PageTitle';

export function AlertLinkFailed(): JSX.Element {
  usePageTitle(t('alertLink.title'));
  const rule = useLoaderData<string>();
  const { state, revalidate } = useRevalidator();
  return (
    <main id="main" tabIndex={-1} className={cx(pages['standalone'])}>
      <div role="alert" className={cx(pages['standalone'])}>
        <h1 className={cx(pages['standaloneTitle'])}>{t('alertLink.failed')}</h1>
        <Button variant="primary" isPending={state === 'loading'} onPress={() => void revalidate()}>
          {t('error.retry')}
        </Button>
        <Link to={rule} className={cx(pages['link'])}>
          {t('alertLink.rule')}
        </Link>
      </div>
    </main>
  );
}
