import { userEvent } from '@testing-library/user-event';
import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signInCard, type Card, type CardOptions } from './card';
import { text, waitTime } from './text';

/** The answer of `/auth/password`; `/auth/options` says that all is well unless a test sets it. */
let answers: Response[] = [];
let status = { sign_in: true, ready: true };
const posts: unknown[] = [];

const refuse = (code: number, reason: string, more: object = {}, headers = {}): Response =>
  new Response(JSON.stringify({ error: { code: 'x', message: 'm', hint: { reason }, ...more } }), {
    status: code,
    headers,
  });

let card: Card | null = null;
function show(o: Partial<CardOptions> = {}) {
  const options = { onSignedIn: vi.fn(), onOff: vi.fn(), ...o };
  card = signInCard(options);
  document.body.append(card.el);
  card.focus();
  return { ...options, user: userEvent.setup() };
}
const email = () => screen.getByLabelText<HTMLInputElement>('E-mail');
const password = (name: string = text.password) => screen.getByLabelText<HTMLInputElement>(name);
const submit = (name: string = text.submit) =>
  screen.getByRole<HTMLButtonElement>('button', { name });
/** Types both and sends. */
async function sign(user: ReturnType<typeof userEvent.setup>, pass = 'right one') {
  await user.type(email(), 'ada@example.org');
  await user.type(password(), `${pass}{Enter}`);
}

beforeEach(() => {
  answers = [];
  status = { sign_in: true, ready: true };
  posts.length = 0;
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url === '/auth/options') return Promise.resolve(new Response(JSON.stringify(status)));
    posts.push(JSON.parse(init?.body as string));
    const a = answers.shift();
    return a === undefined ? Promise.reject(new TypeError('offline')) : Promise.resolve(a);
  });
});
afterEach(() => {
  card?.destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('unit:sign-in-card', () => {
  it('signs in, and keeps the password nowhere', async () => {
    answers = [new Response('{"user_id":"ada"}')];
    const { user, onSignedIn } = show();
    expect(email()).toHaveFocus();
    expect(email()).toHaveAttribute('autocomplete', 'username');
    expect(password()).toHaveAttribute('autocomplete', 'current-password');
    await sign(user);
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledExactlyOnceWith('ada');
    });
    expect(posts).toEqual([{ email: 'ada@example.org', password: 'right one' }]);
    expect(password()).toHaveValue('');
    expect(document.body.innerHTML).not.toContain('right one');
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
  });

  it('says what is missing before it asks the server', async () => {
    const { user } = show();
    await user.click(submit());
    expect(screen.getByRole('alert')).toHaveTextContent(text.noEmail);
    await user.type(email(), 'ada@example.org');
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    await user.click(submit());
    expect(screen.getByRole('alert')).toHaveTextContent(text.noPassword);
    expect(password()).toHaveFocus();
    expect(posts).toEqual([]);
  });

  it('a wrong one: said at the field, whose text is selected', async () => {
    answers = [refuse(401, 'sign_in.failed')];
    const { user } = show();
    await sign(user, 'wrong');
    expect(await screen.findByText(text.wrong)).toBeInTheDocument();
    expect(password()).toHaveFocus();
    expect(password()).toBeInvalid();
    expect([password().selectionStart, password().selectionEnd]).toEqual([0, 5]);
    expect(submit()).toBeEnabled();
  });

  it('counts a wait down, and another account needn’t wait', async () => {
    answers = [refuse(429, 'sign_in.throttled', {}, { 'Retry-After': '2' })];
    const { user } = show();
    await sign(user);
    expect(
      await screen.findByText('Too many wrong passwords. Try again in 2 seconds.', {
        selector: '[aria-hidden]',
      }),
    ).toBeInTheDocument();
    expect(submit()).toBeDisabled();
    await user.type(email(), 'x');
    expect(submit()).toBeEnabled();

    answers = [refuse(429, 'sign_in.throttled', {}, { 'Retry-After': '1' })];
    await user.click(submit());
    await waitFor(() => {
      expect(submit()).toBeDisabled();
    });
    await waitFor(
      () => {
        expect(submit()).toBeEnabled();
      },
      { timeout: 2000 },
    );
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });

  it('a long wait is in minutes', async () => {
    answers = [refuse(429, 'sign_in.throttled', {}, { 'Retry-After': '840' })];
    const { user } = show();
    await sign(user);
    expect(
      await screen.findAllByText('Too many wrong passwords. Try again in 14 minutes.'),
    ).toHaveLength(2);
  });

  // An administrator may have let them in meanwhile, which this page can't know.
  describe.each([
    ['on the sign-in page', {}],
    ['over an open page', { email: 'ada@example.org' }],
  ])('a long wait %s', (_, o: Partial<CardOptions>) => {
    const held = async () => {
      answers = [
        refuse(429, 'sign_in.throttled', {}, { 'Retry-After': '900' }),
        new Response('{"user_id":"ada"}'),
      ];
      const shown = show(o);
      if (o.email === undefined) await shown.user.type(email(), 'ada@example.org');
      await shown.user.type(password(), 'first{Enter}');
      await screen.findAllByText(/Try again in 15 minutes/);
      expect(submit()).toBeDisabled();
      return shown;
    };

    it('another password can be tried at once', async () => {
      const { user, onSignedIn } = await held();
      await user.clear(password());
      await user.type(password(), 'right one');
      expect(screen.getAllByText(/Try again in 15 minutes/)).toHaveLength(2);
      await user.keyboard('{Enter}');
      await waitFor(() => {
        expect(onSignedIn).toHaveBeenCalledExactlyOnceWith('ada');
      });
      expect(posts.at(-1)).toEqual({ email: 'ada@example.org', password: 'right one' });
    });

    it('the same one after some seconds', async () => {
      const { user, onSignedIn } = await held();
      const now = Date.now();
      const late = vi.spyOn(Date, 'now').mockImplementation(() => now + 4000);
      await user.keyboard('{Enter}');
      expect(submit()).toBeDisabled();
      late.mockImplementation(() => now + 5100);
      await waitFor(() => {
        expect(submit()).toBeEnabled();
      });
      expect(screen.getAllByText(/Try again in 15 minutes/)).toHaveLength(2);
      late.mockRestore();
      await user.click(submit());
      await waitFor(() => {
        expect(onSignedIn).toHaveBeenCalledExactlyOnceWith('ada');
      });
      expect(posts).toHaveLength(2);
    });
  });

  it('the time never goes up or skips a minute', () => {
    const said = Array.from({ length: 900 }, (_, i) => waitTime(900 - i));
    expect([...new Set(said)]).toEqual([
      ...Array.from({ length: 14 }, (_, i) => `${String(15 - i)} minutes`),
      '1 minute',
      ...Array.from({ length: 58 }, (_, i) => `${String(59 - i)} seconds`),
      '1 second',
    ]);
    expect(waitTime(60)).toBe('1 minute');
    expect(waitTime(61)).toBe('2 minutes');
  });

  it('a temporary password: an own one in the same step', async () => {
    const weak = (rule: string): Response =>
      refuse(400, 'password.weak', {
        fields: [{ pointer: '/new_password', message_key: `password.weak.${rule}` }],
      });
    answers = [
      refuse(403, 'password.change_required'),
      weak('length'),
      new Response('{"user_id":"ada"}'),
    ];
    const { user, onSignedIn } = show();
    await sign(user, 'temporary');
    const own = await screen.findByLabelText(text.own);
    expect(own).toHaveFocus();
    expect(own).toHaveAttribute('autocomplete', 'new-password');
    expect(own).toHaveAccessibleDescription(`${text.ownIntro} ${text.rules}`);
    expect(screen.getByRole('heading')).toHaveTextContent(text.ownTitle);

    await user.type(own, 'short');
    await user.type(password(text.again), 'other{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent(text.differ);
    expect(posts).toHaveLength(1);
    await user.clear(password(text.again));
    await user.type(password(text.again), 'short{Enter}');
    expect(await screen.findByText('Use 12 to 128 characters.')).toBeInTheDocument();
    expect(own).toHaveFocus();
    await user.click(submit(text.ownSubmit));
    await waitFor(() => {
      expect(onSignedIn).toHaveBeenCalledExactlyOnceWith('ada');
    });
    expect(posts.at(-1)).toEqual({
      email: 'ada@example.org',
      password: 'temporary',
      new_password: 'short',
    });
  });

  it.each([
    ['no connection', undefined, text.away],
    ['a server without its database', new Response('{}', { status: 503 }), text.away],
    ['a server without the setting', refuse(503, 'sign_in.trusted_proxies'), text.proxies],
    ['a proxy that changes the Host', refuse(403, 'cross_origin'), text.origin],
    [
      'a full server',
      refuse(503, 'sign_in.busy', {}, { 'Retry-After': '2' }),
      'Many people are signing in. Try again in 2 seconds.',
    ],
  ])('%s', async (_, answer, said) => {
    if (answer !== undefined) answers = [answer];
    const { user } = show();
    await sign(user);
    expect((await screen.findAllByText(said)).length).toBeGreaterThan(0);
  });

  it('no administrator yet: the command to run', async () => {
    status = { sign_in: true, ready: false };
    show();
    expect((await screen.findByText(/users add/)).textContent).toBe(text.command);
    expect(screen.queryByLabelText('E-mail')).toBeNull();
  });

  it('sign-in is off by now', async () => {
    status = { sign_in: false, ready: true };
    const { user, onOff } = show();
    await user.click(await screen.findByRole('button', { name: text.offGo }));
    expect(onOff).toHaveBeenCalledOnce();
  });

  it('without https it sends nothing', async () => {
    vi.stubGlobal('isSecureContext', false);
    const { user } = show();
    expect(screen.getByRole('alert')).toHaveTextContent(text.insecure);
    await sign(user);
    expect(submit()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(text.insecure);
    expect(posts).toEqual([]);
  });

  it('another account asks first', async () => {
    const go = vi.fn();
    const { user } = show({ email: 'ada@example.org', other: { loses: 'Ada’s are lost.', go } });
    expect(email()).toHaveValue('ada@example.org');
    expect(email()).toHaveAttribute('readonly');
    expect(password()).toHaveFocus();
    await user.click(screen.getByRole('button', { name: text.other }));
    expect(screen.getByText('Ada’s are lost.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: text.discardBack }));
    expect(go).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: text.other }));
    await user.click(screen.getByRole('button', { name: text.discardGo }));
    expect(go).toHaveBeenCalledOnce();
  });
});
