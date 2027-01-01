/** What the sign-in form says (#60): a catalogue of its own, since the sign-in page loads no other. */
export const text = {
  product: 'PulsusIX',
  title: 'Sign in',
  email: 'E-mail',
  password: 'Password',
  submit: 'Sign in',
  busy: 'Signing in…',
  forgotten: 'Forgotten it? An administrator can give you a new one.',

  noEmail: 'Enter your e-mail.',
  noPassword: 'Enter your password.',
  wrong: 'E-mail or password is wrong.',
  wait: 'Too many wrong passwords. Try again in {time}.',
  many: 'Many people are signing in. Try again in {time}.',
  second: '1 second',
  seconds: '{n} seconds',
  minute: '1 minute',
  minutes: '{n} minutes',
  away: 'The server can’t be reached. Try again in a moment.',
  proxies: 'Sign-in isn’t set up on this server yet: server.trusted_proxies is missing.',
  origin:
    'The server doesn’t accept requests from this address. The proxy in front of it has to pass on the Host.',
  insecure:
    'Open this page with https. Over plain http the browser doesn’t keep you signed in, and your password isn’t protected.',

  ownTitle: 'Choose your password',
  ownIntro: 'The one you were given works once. This one is yours.',
  temporary: 'Temporary password',
  own: 'New password',
  again: 'New password again',
  rules:
    '12 characters or more. Several words are good; your name or a run such as 1234 or qwerty is not.',
  ownSubmit: 'Save and sign in',
  differ: 'The two passwords aren’t the same.',

  current: 'Current password',
  currentWrong: 'That isn’t your current password.',
  change: 'Change password',
  cancel: 'Cancel',
  done: 'Done',
  changedOut: 'You are signed out on every other device. This one stays signed in.',

  nobodyTitle: 'No administrator yet',
  nobody: 'Somebody with access to the server adds the first one with this command:',
  command:
    'pulsus-dash users add --role admin \\\n  --email you@example.org \\\n  --name "Your name"',
  nobodyAgain: 'Look again',

  offTitle: 'Sign-in was turned off',
  off: 'Everybody uses PulsusIX as the local user now.',
  offKept: 'Your changes on this page are kept.',
  offGo: 'Continue as the local user',

  outTitle: 'Signed out',
  out: 'Sign in again to carry on. This page is as you left it.',
  changedTitle: 'Somebody else signed in',
  changed: 'Another account is in use in this browser now. Sign in again to carry on here.',
  onTitle: 'Sign in to carry on',
  on: 'PulsusIX asks who you are from now on. Your changes on this page are kept, and saved under your name.',
  other: 'Use another account',
  discard: '{name}’s unsaved changes on this page will be lost.',
  discardMine: 'The unsaved changes on this page will be lost.',
  discardGo: 'Discard and go on',
  discardBack: 'Back',
} as const;

/** Why a new password is refused, by the last part of the server's message key. */
export const weak: Readonly<Record<string, string>> = {
  length: 'Use 12 to 128 characters.',
  control: 'It has a character that can’t be typed again.',
  name: 'It contains your name, the name in your e-mail or the product’s name.',
  repeated: 'It repeats itself. Mix in something else.',
  sequence: 'It is mostly a run such as abcd, 1234 or qwerty.',
  same: 'Choose another one than before.',
};

export function say(s: string, values: Readonly<Record<string, string>>): string {
  return s.replace(/\{(\w+)\}/g, (whole, k: string) => values[k] ?? whole);
}

/** How long to wait: whole minutes, never too few, and seconds in the last one. Counted down it only gets shorter. */
export function waitTime(seconds: number): string {
  const [n, one, many] =
    seconds < 60
      ? [Math.ceil(seconds), text.second, text.seconds]
      : [Math.ceil(seconds / 60), text.minute, text.minutes];
  return n === 1 ? one : say(many, { n: String(n) });
}
