/** The lists of service accounts and of everybody's tokens (#60). No entry of the cache ever has the text of a token. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ServiceAccount, Token, TokenList } from '../../api/tokens';
import { useApi } from '../../app/providers';

const ACCOUNTS = ['serviceAccounts'];
const TOKENS = ['tokens'];
// Somebody else may change them, and programs use them: read again whenever a view is looked at.
const FRESH = { staleTime: 0, refetchOnWindowFocus: 'always', retry: false } as const;

export function useAccountList() {
  const api = useApi();
  return useQuery({
    queryKey: ACCOUNTS,
    queryFn: async ({ signal }) => (await api.tokens()).accounts(signal),
    ...FRESH,
  });
}

export function useTokenList() {
  const api = useApi();
  return useQuery({
    queryKey: TOKENS,
    queryFn: async ({ signal }) => (await api.tokens()).all(signal),
    ...FRESH,
  });
}

export function useTokenChanges() {
  const client = useQueryClient();
  const reread = (): void => {
    void client.invalidateQueries({ queryKey: ACCOUNTS });
    void client.invalidateQueries({ queryKey: TOKENS });
  };
  return {
    /** Shows a change at once; the lists are read again behind it. */
    account: (a: ServiceAccount): void => {
      client.setQueryData<readonly ServiceAccount[]>(ACCOUNTS, (was) =>
        was === undefined ? was : [...was.filter((x) => x.id !== a.id), a],
      );
      reread();
    },
    token: (t: Token): void => {
      client.setQueryData<TokenList>(TOKENS, (was) =>
        was === undefined ? was : { ...was, items: [...was.items.filter((x) => x.id !== t.id), t] },
      );
      reread();
    },
    /** A dialog met something newer than the lists. `fatal`: the caller is no administrator any more. */
    stale: (fatal: boolean): void => {
      reread();
      if (fatal) void client.invalidateQueries({ queryKey: ['session'] });
    },
  };
}
