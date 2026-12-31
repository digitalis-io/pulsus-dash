/** What each role is offered (#60 §6): the controls that the server would refuse aren't there. */
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StubApi } from '../api/StubApi';
import type { Role } from '../api/types';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { renderApp } from '../test/renderApp';
import { seedWith } from '../test/seeds';
import { can } from './can';

/** As `authz.RolePermissions` has them. */
const VIEWER = ['query.read', 'board.read', 'annotation.read', 'alert.rule.read'];
const RESPONDER = [...VIEWER, 'alert.ack', 'alert.silence'];
const EDITOR = [
  ...RESPONDER,
  'board.write',
  'annotation.write',
  'alert.rule.write',
  'alert.contact.read',
  'alert.policy.read',
];
const ADMIN = [
  ...EDITOR,
  'alert.contact.write',
  'alert.policy.write',
  'redaction.write',
  'retention.write',
  'user.manage',
];
const HELD = { viewer: VIEWER, responder: RESPONDER, editor: EDITOR, admin: ADMIN } as const;

/** The app as a user of this role sees it; null: as a server without sign-in answers. */
function open(path: string, role: Role | null) {
  const seed = seedWith();
  if (role !== null) {
    seed.session.user.role = role;
    seed.session.permissions = HELD[role];
  }
  return renderApp(path, { api: new StubApi(seed) });
}
const link = (name: string): HTMLElement | null => screen.queryByRole('link', { name });
const button = (name: string | RegExp): HTMLElement | null =>
  screen.queryByRole('button', { name });

beforeEach(installResizeObserver);
let close = (): void => undefined;
afterEach(() => {
  close();
});

const ROLES: readonly (Role | null)[] = [null, 'viewer', 'responder', 'editor', 'admin'];
const reaches = (role: Role | null, p: string): boolean =>
  role === null || (HELD[role] as readonly string[]).includes(p);

describe('unit:can', () => {
  it('an older server, or none with sign-in, allows everything', () => {
    expect(can(undefined, 'board.write')).toBe(true);
    expect(can([], 'board.write')).toBe(false);
    expect(can(EDITOR, 'board.write')).toBe(true);
  });

  it.each(ROLES)('%s: the menu and the list of boards', async (role) => {
    const { view } = open('/t/demo/boards', role);
    close = view.unmount;
    await screen.findByRole('table');
    expect(link('Rules')).not.toBeNull();
    expect(link('Routing') !== null).toBe(reaches(role, 'alert.policy.read'));
    expect(link('Contact points') !== null).toBe(reaches(role, 'alert.contact.read'));
    expect(link('Admin') !== null).toBe(reaches(role, 'user.manage'));
    const write = reaches(role, 'board.write');
    expect(button('New board') !== null).toBe(write);
    expect(within(screen.getByRole('table')).queryAllByRole('button').length > 0).toBe(write);
  });

  it.each(ROLES)('%s: a board', async (role) => {
    const { view, user } = open('/t/demo/board/b-1', role);
    close = view.unmount;
    const menus = await screen.findAllByRole('button', { name: /^Panel menu/ });
    const write = reaches(role, 'board.write');
    expect(button('Edit board') !== null).toBe(write);
    await user.keyboard('{Shift>}E{/Shift}');
    if (write) {
      expect(await screen.findByRole('button', { name: 'Add panel' })).toBeInTheDocument();
      return;
    }
    if (menus[0] === undefined) throw new Error('no panel');
    await user.click(menus[0]);
    const items = within(await screen.findByRole('menu')).getAllByRole('menuitem');
    const names = items.map((i) => i.textContent);
    expect(names).toContain('Open in Query');
    for (const n of ['Edit panel', 'Duplicate', 'Remove', 'Add alert…', 'Add alert'])
      expect(names).not.toContain(n);
    expect(button('Add panel')).toBeNull();
  });

  it.each(ROLES)('%s: the alert rules', async (role) => {
    const { view } = open('/t/demo/alerts/rules', role);
    close = view.unmount;
    await screen.findByRole('button', { name: /^Export/ });
    const write = reaches(role, 'alert.rule.write');
    expect(link('New rule') !== null).toBe(write);
    expect(button(/^Import/) !== null).toBe(write);
  });

  it.each([
    ['viewer', 'alerts/routing', 'Editor'],
    ['responder', 'alerts/contact-points', 'Editor'],
    ['viewer', 'alerts/rules/new', 'Editor'],
    ['editor', 'alerts/contact-points/new', 'Admin'],
    ['editor', 'admin', 'Admin'],
  ] as const)('%s at %s reads that it needs the role %s', async (role, path, needed) => {
    const { view } = open(`/t/demo/${path}`, role);
    close = view.unmount;
    expect(await screen.findByText(`This page needs the role ${needed}`)).toBeInTheDocument();
  });

  it('a page for its role opens', async () => {
    const { view } = open('/t/demo/alerts/routing', 'editor');
    close = view.unmount;
    await waitFor(() => {
      expect(button('Export')).not.toBeNull();
    });
    expect(screen.queryByText(/This page needs/)).toBeNull();
    // To look at only.
    expect(button(/^Import/)).toBeNull();
    expect(button(/Add route|Edit/)).toBeNull();
  });
});
