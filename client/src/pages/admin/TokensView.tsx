/** Everybody's tokens in Admin › Users (#60 §8), by their end: whose they are, who made them, whether something uses them. Any can be revoked here. */
import { useRef, useState, type JSX } from 'react';
import type { Token } from '../../api/tokens';
import { useApi } from '../../app/providers';
import { tk } from '../../i18n/messages.tokens';
import { tu } from '../../i18n/messages.users';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import pages from '../pages.module.css';
import { RevokeDialog } from './TokenDialogs';
import { OwnerTile, TokenCells, TokenName, TokenNarrow } from './TokenParts';
import { isLive, tokenMatches, tokensInOrder } from './tokensModel';
import { useTokenChanges, useTokenList } from './useTokenLists';
import { Bar, Failed, Loading, NoList, TOKEN_COMMANDS } from './viewParts';
import own from './Tokens.module.css';
import styles from './Users.module.css';

export function TokensView(): JSX.Element {
  const api = useApi();
  const clock = useClock();
  const { timeZone: zone } = useTimeContext();
  const list = useTokenList();
  const changes = useTokenChanges();
  const [text, setText] = useState('');
  const [revoking, setRevoking] = useState<Token | null>(null);
  const [notice, setNotice] = useState('');
  const table = useRef<HTMLTableElement>(null);
  const now = clock.now();
  const retry = (): void => {
    void list.refetch();
  };
  if (list.isPending) return <Loading />;
  if (list.data === undefined) {
    return (
      <NoList
        error={list.error}
        failed={tk('tokens.failed')}
        off={tk('off.body')}
        commands={TOKEN_COMMANDS}
        retry={retry}
      />
    );
  }
  const all = tokensInOrder(list.data.items, now);
  const needle = text.trim().toLowerCase();
  const found = needle === '' ? all : all.filter((t) => tokenMatches(t, needle));
  return (
    <>
      <Bar
        label={tk('tokens.search')}
        placeholder={tk('tokens.placeholder')}
        text={text}
        onText={setText}
        count={found.length === 1 ? tk('tokens.countOne') : tk('tokens.count', { n: found.length })}
        notice={notice}
      />
      {list.isError && <Failed text={tk('tokens.failed')} retry={retry} />}
      {all.length === 0 ? (
        <EmptyState title={tk('tokens.empty.title')}>
          <p className={cx(styles['offBody'])}>{tk('tokens.empty.body')}</p>
        </EmptyState>
      ) : found.length === 0 ? (
        <p className={cx(pages['muted'])}>{tk('tokens.none', { q: text.trim() })}</p>
      ) : (
        <table
          ref={table}
          tabIndex={-1}
          className={cx(styles['table'])}
          aria-label={tk('view.tokens')}
        >
          <thead>
            <tr>
              <th scope="col">{tk('tokens.col.token')}</th>
              <th scope="col" className={cx(own['colOwner'])}>
                {tk('tokens.col.owner')}
              </th>
              <th scope="col" className={cx(styles['colRole'])}>
                {tu('users.col.role')}
              </th>
              <th scope="col" className={cx(styles['colStatus'])}>
                {tu('users.col.status')}
              </th>
              <th scope="col" className={cx(styles['colLast'])}>
                {tk('tokens.col.last')}
              </th>
              <th scope="col" className={cx(styles['colMenu'])}>
                <span className={cx(styles['hidden'])}>{tu('users.col.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {found.map((t) => {
              const kind = tk(t.owner.kind === 'user' ? 'tokens.person' : 'tokens.account');
              return (
                <tr key={t.id} data-token={t.name} data-disabled={isLive(t, now) ? undefined : ''}>
                  <td>
                    <div className={cx(styles['cell'])}>
                      <OwnerTile token={t} />
                      <TokenName token={t}>
                        <span className={cx(own['narrowOwner'])}>
                          {t.owner.name} <span className={cx(styles['muted'])}>{kind}</span>
                        </span>
                        <TokenNarrow token={t} now={now} zone={zone} />
                      </TokenName>
                    </div>
                  </td>
                  <td className={cx(own['colOwner'])}>
                    <span className={cx(styles['person'])}>
                      <span className={cx(own['ownerName'])} title={t.owner.name}>
                        {t.owner.name}
                      </span>
                      <span className={cx(styles['muted'])}>{kind}</span>
                    </span>
                  </td>
                  <TokenCells token={t} now={now} zone={zone} onRevoke={setRevoking} />
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {revoking !== null && (
        <RevokeDialog
          backTo={table}
          token={revoking}
          now={now}
          zone={zone}
          revoke={async (id) => (await api.tokens()).revoke(id)}
          onRevoked={(t) => {
            changes.token(t);
            setNotice(tk('said.tokenRevoked', { name: t.name }));
          }}
          onStale={changes.stale}
          onClose={() => {
            setRevoking(null);
          }}
        />
      )}
    </>
  );
}
