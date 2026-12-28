/** One's own access tokens (#60 §8), from the user menu: for a program that acts for the person. Loaded when it is opened. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type JSX } from 'react';
import type { Token, TokenList as Tokens } from '../api/tokens';
import { useApi, useSession } from '../app/providers';
import { tk } from '../i18n/messages.tokens';
import { t } from '../i18n/t';
import { Button } from '../kit/Button';
import { cx } from '../kit/cx';
import { ModalDialog } from '../kit/Dialog';
import { Icon } from '../kit/Icon';
import { NewTokenDialog, RevokeDialog } from '../pages/admin/TokenDialogs';
import { TokenList } from '../pages/admin/TokenParts';
import { isLive, tokensInOrder, tokensOf } from '../pages/admin/tokensModel';
import { Failed } from '../pages/admin/viewParts';
import own from '../pages/admin/Tokens.module.css';
import styles from '../pages/admin/Users.module.css';
import { useClock, useTimeContext } from '../state/useTimeContext';

const KEY = ['myTokens'];

function useMine() {
  const api = useApi();
  return useQuery({
    queryKey: KEY,
    queryFn: async ({ signal }) => (await api.tokens()).mine(signal),
    staleTime: 0,
    refetchOnWindowFocus: 'always',
    retry: false,
  });
}

/** After a new password of one's own: how many tokens go on, and the way to them. */
export function TokensGoOn({ onShow }: { readonly onShow: () => void }): JSX.Element | null {
  const list = useMine();
  const now = useClock().now();
  const n = (list.data?.items ?? []).filter((x) => isLive(x, now)).length;
  if (n === 0) return null;
  return (
    <div className={cx(own['goOn'])}>
      <p className={cx(styles['line'])}>{tk('mine.afterChange', { tokens: tokensOf(n) })}</p>
      <Button onPress={onShow}>{tk('mine.show')}</Button>
    </div>
  );
}

export function AccessTokensDialog({ onClose }: { readonly onClose: () => void }): JSX.Element {
  const api = useApi();
  const client = useQueryClient();
  const clock = useClock();
  const { timeZone: zone } = useTimeContext();
  const { role } = useSession().user;
  const [open, setOpen] = useState<Token | 'new' | null>(null);
  const [notice, setNotice] = useState('');
  const add = useRef<HTMLButtonElement>(null);
  const list = useMine();
  const reread = (): void => {
    void client.invalidateQueries({ queryKey: KEY });
  };
  const changed = (token: Token, said: string): void => {
    client.setQueryData<Tokens>(KEY, (was) =>
      was === undefined
        ? was
        : { ...was, items: [...was.items.filter((x) => x.id !== token.id), token] },
    );
    setNotice(said);
    reread();
  };
  const close = (): void => {
    setOpen(null);
  };
  const show = (what: Token | 'new'): void => {
    setNotice('');
    setOpen(what);
  };
  const { data } = list;
  const at = { now: clock.now(), zone };
  return (
    <ModalDialog
      title={tk('mine.title')}
      icon="key"
      size="list"
      isOpen
      busy={list.isPending}
      onOpenChange={onClose}
    >
      <p className={cx(own['intro'])}>{tk('mine.body')}</p>
      <div className={cx(styles['fields'])}>
        {list.isPending ? (
          <p>{t('app.loading')}</p>
        ) : (
          list.isError && (
            <Failed
              text={tk('tokens.failed')}
              retry={() => {
                void list.refetch();
              }}
            />
          )
        )}
        {data !== undefined &&
          (data.items.length === 0 ? (
            <p className={cx(own['none'])}>{tk('mine.empty')}</p>
          ) : (
            <TokenList
              label={tk('mine.title')}
              tokens={tokensInOrder(data.items, at.now)}
              onRevoke={show}
              {...at}
            />
          ))}
      </div>
      <div className={cx(styles['dialogActions'])}>
        <p role="status" className={cx(styles['copied'])}>
          {notice}
        </p>
        <Button slot="close">{tk('mine.close')}</Button>
        <Button
          ref={add}
          variant="primary"
          isDisabled={data === undefined}
          onPress={() => {
            show('new');
          }}
        >
          <Icon name="plus" />
          {tk('mine.new')}
        </Button>
      </div>
      {data !== undefined && open === 'new' && (
        <NewTokenDialog
          account={null}
          role={role}
          defaultDays={data.defaultDays}
          maxDays={data.maxDays}
          make={async (n) => (await api.tokens()).addMine(n)}
          onMade={(token) => {
            changed(token, tk('said.tokenMade', { name: token.name }));
          }}
          onStale={() => {
            reread();
            // The role may be lower by now.
            void client.invalidateQueries({ queryKey: ['session'] });
          }}
          onClose={close}
          {...at}
        />
      )}
      {open !== null && open !== 'new' && (
        <RevokeDialog
          backTo={add}
          token={open}
          revoke={async (id) => (await api.tokens()).revokeMine(id)}
          onRevoked={(token) => {
            changed(token, tk('said.tokenRevoked', { name: token.name }));
          }}
          onStale={reread}
          onClose={close}
          {...at}
        />
      )}
    </ModalDialog>
  );
}
