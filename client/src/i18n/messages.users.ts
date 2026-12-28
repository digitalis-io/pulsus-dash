/** The Users page's strings (#60), a catalogue of its own so that they load with it (`tu`). */
import { fill } from './t';

export const usersMessages = {
  'users.title': 'Users',
  'users.search': 'Search users',
  'users.placeholder': 'Name, e-mail or role',
  'users.count': '{n} users',
  'users.countOne': '1 user',
  'users.none': 'Nobody matches “{q}”.',
  'users.add': 'Add user',
  'users.failed': 'The users could not be loaded.',
  'users.retry': 'Retry',

  'users.col.name': 'Name',
  'users.col.role': 'Role',
  'users.col.status': 'Status',
  'users.col.last': 'Last sign-in',
  'users.col.actions': 'Actions',
  'users.you': 'You',
  'users.lastAdmin': 'Last administrator',
  'users.never': 'Never',
  'users.active': 'Active',
  'users.disabled': 'Disabled',
  'users.temporary': 'Temporary password',
  'users.until': 'until {time}',
  'users.expired': 'Password expired',
  'users.expiredHint': 'needs a new one',

  'users.actions': 'Actions for {name}',
  'users.edit': 'Edit…',
  'users.reset': 'New temporary password…',
  'users.disable': 'Disable…',
  'users.enable': 'Enable…',
  'users.kept.last_admin':
    'Nobody else could manage users: no other active administrator has a password of their own.',
  'users.kept.self': 'Another administrator has to change your role or disable you.',
  'users.kept.password': 'Your own password: use Change password in the user menu.',

  // While sign-in is off.
  'users.off.title': 'Sign-in is off',
  'users.off.body':
    'Everyone who can open this site is the local administrator, so users can’t be managed here yet. Whoever runs the server can add them:',

  // The Admin page's card.
  'users.card': 'Who can sign in here, and what they may do.',
  'users.manage': 'Manage users',

  // The dialogs.
  'users.cancel': 'Cancel',
  'users.save': 'Save',
  'users.done': 'Done',
  'users.addTitle': 'Add user',
  'users.addConfirm': 'Add user',
  'users.editTitle': 'Edit user',
  'users.email': 'E-mail',
  'users.emailHint':
    'Only the name to sign in with; nothing is sent to it. It can’t be changed later.',
  'users.name': 'Name',
  'users.role': 'Role',
  'users.role.viewer': 'Looks at shared boards, rules and alerts, and runs queries',
  'users.role.responder': 'Also acknowledges alerts',
  'users.role.editor': 'Also makes and changes boards and alert rules',
  'users.role.admin': 'Also changes contact points and routing, and manages users',
  'users.atOnce': 'A new role holds at once, on pages that are open too.',
  'users.resetTitle': 'New temporary password',
  'users.resetBody':
    '{name} gets a temporary password in place of the one they have now, and is signed out everywhere.',
  'users.resetConfirm': 'Make password',
  'users.disableTitle': 'Disable user',
  'users.disableBody':
    '{name} is signed out everywhere and can’t sign in any more. Their boards, rules and history stay, and you can enable them again.',
  'users.disableConfirm': 'Disable',
  'users.enableTitle': 'Enable user',
  'users.enableBody': '{name} can sign in again as {role}, with the password from before.',
  'users.enableNeeds':
    '{name} can sign in again as {role} once you have given them a new temporary password: theirs has expired.',
  'users.enableConfirm': 'Enable',

  // The temporary password.
  'users.passwordTitle': 'Temporary password',
  'users.passwordFor': 'For {name}, {email}',
  'users.passwordLabel': 'Temporary password of {name}',
  'users.copy': 'Copy',
  'users.copied': 'Copied',
  'users.copyByHand': 'The browser doesn’t allow copying here. It is selected: press Ctrl+C or ⌘C.',
  'users.passwordStay': 'You are still here so that it isn’t lost. Press Done when you have it.',
  'users.passwordOnce':
    'It is shown only now. Give it to them yourself; they choose their own when they first sign in. It is valid until {time}.',

  // What a change says.
  'users.added': '{name} was added.',
  'users.saved': '{name} was changed.',
  'users.wasReset': '{name} has a temporary password.',
  'users.wasDisabled': '{name} was disabled.',
  'users.wasEnabled': '{name} was enabled.',

  // Refusals.
  'users.error.email': 'Enter an e-mail such as name@example.org.',
  'users.error.name': 'Enter a name of 1 to 100 characters.',
  'users.error.exists':
    'Somebody has this e-mail already. Look for them in the list, disabled people too.',
  'users.error.last_admin':
    'Not done: no other active administrator has a password of their own, so nobody could manage users any more.',
  'users.error.self': 'Not done: another administrator has to do this to your account.',
  'users.error.changed':
    'Not done: somebody else has just changed this user. {what} Look again, then repeat it if you still want to.',
  'users.error.gone': 'This user doesn’t exist any more.',
  'users.error.forbidden': 'Not done: you aren’t an administrator any more.',
  'users.error.busy': 'Not done: the server is busy. Try again in a moment.',
  'users.error.network':
    'The server didn’t confirm this, so it may or may not have been done. The list shows how it is now.',
  'users.error.networkPassword':
    'The server didn’t confirm this, so it may or may not have been done, and a password that was made is lost. The list shows how it is now; from there you can make a new one.',
  'users.error.other': 'That didn’t work. Try again.',

  'users.now.name': 'The name is now “{to}”.',
  'users.now.role': 'The role is now {to}.',
  'users.now.enabled': 'They are enabled now.',
  'users.now.disabled': 'They are disabled now.',
  'users.now.own': 'They have a password of their own now.',
  'users.now.temporary': 'They have another temporary password now.',
} as const;

export type UsersMessageId = keyof typeof usersMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export const tu = (
  id: UsersMessageId,
  values?: Readonly<Record<string, string | number>>,
): string => fill(usersMessages[id], values);
