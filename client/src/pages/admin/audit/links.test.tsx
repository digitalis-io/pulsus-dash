/** `unit:audit-links` (#992, ENT-018): each way into the audit log leads to its filter, and is there for administrators alone. */
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertRuleSpec } from '../../../alerts/spec';
import { StubApi } from '../../../api/StubApi';

import { engineWrapper } from '../../../test/boardTestKit';
import { personalApi } from '../../../test/boardTree';
import { fakeEngine } from '../../../test/fakeEngine';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../../test/renderApp';
import { seedWith } from '../../../test/seeds';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(installResizeObserver);
afterEach(cleanup);

const SHOW = 'Show in the audit log';
const WHERE = '/t/demo/admin/audit?from=now-30d&to=now&refresh=off';

const RULE: AlertRuleSpec = {
  title: 'Checkout errors',
  ownerTeam: 'shop',
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

const draw = (path: string, api: StubApi) =>
  renderApp(path, { api, wrapper: engineWrapper(fakeEngine()) });
/** `{rule}` in the path is the uid of a rule that is there. */
async function open(path: string, permissions?: string[]) {
  const seed = seedWith();
  if (permissions !== undefined) seed.session.permissions = permissions;
  const api = new StubApi(seed, () => T);
  const { uid } = await api.createAlertRule(RULE);
  return { ...draw(path.replace('{rule}', uid), api), uid };
}
type App = Awaited<ReturnType<typeof open>>;
const press = async ({ user }: App, name: string) => {
  await user.click(await screen.findByRole('button', { name }));
};

const MENUS = [
  ['a user', '/t/demo/admin/users', 'Actions for Ben Falk', 'actor=u-ben'],
  ['an account', '/t/demo/admin/users?view=accounts', 'Actions for terraform', 'actor=s-terraform'],
  ['a token', '/t/demo/admin/users?view=tokens', 'Actions for production', 'token='],
  [
    'a token that was revoked',
    '/t/demo/admin/users?view=tokens',
    'Actions for first try',
    'token=',
  ],
  ['a rule', '/t/demo/alerts/rules/{rule}', 'Rule actions', 'resource=alert_rule%3A{rule}'],
] as const;

describe('unit:audit-links', () => {
  it.each(MENUS)('leads from %s', async (_, path, button, filter) => {
    const app = await open(path);
    await press(app, button);
    await app.user.click(await screen.findByRole('menuitem', { name: SHOW }));
    await waitFor(() => {
      expect(locationOf(app.router)).toContain(`${WHERE}&${filter.replace('{rule}', app.uid)}`);
    });
  });

  it('leads from the history of a board in Shared', async () => {
    await open('/t/demo/board/b-1/history');
    expect(await screen.findByRole('link', { name: SHOW })).toHaveAttribute(
      'href',
      `${WHERE}&resource=board%3Ab-1`,
    );
  });

  it('isn’t there for an editor', async () => {
    const app = await open('/t/demo/alerts/rules/{rule}', ['board.write', 'alert.rule.write']);
    await press(app, 'Rule actions');
    await screen.findByRole('menuitem', { name: 'Delete rule…' });
    expect(screen.queryByRole('menuitem', { name: SHOW })).toBeNull();
  });

  it('isn’t over the history of a board in Personal, of which the log tells nothing', async () => {
    const { router } = draw('/t/demo/board/carts/history', personalApi());
    await screen.findByRole('link', { name: SHOW });
    await router.navigate('/t/demo/board/mine/history');
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: SHOW })).toBeNull();
    });
    expect(
      await screen.findByRole('region', { name: /^Versions of the board/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: SHOW })).toBeNull();
  });
});
