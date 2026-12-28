/**
 * The one test of a board's rules for a member whose value is one of a list (#888, T11-016): a kind, a sort, a
 * unit. It remembers a value that isn't in the list, since on a board that a server has accepted that is a newer
 * version's, whatever the rule makes of it. So no list of such members is kept anywhere: a rule that asks here is
 * covered. What has limits instead, a number, a name or a pattern, doesn't come here.
 */
let missed: Set<readonly unknown[]> | null = null;

/** Whether `v` is one of `values`. */
export function listed(values: readonly unknown[], v: unknown): boolean {
  if (values.includes(v)) return true;
  missed?.add(values);
  return false;
}

/** The lists that `check` asked for a value they don't have. */
export function unlistedIn(check: () => void): ReadonlySet<readonly unknown[]> {
  const before = missed;
  const mine = new Set<readonly unknown[]>();
  missed = mine;
  try {
    check();
  } finally {
    missed = before;
  }
  return mine;
}
