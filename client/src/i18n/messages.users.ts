/** The Users page's strings (#60), a catalogue of its own so that they load with it (`tu`). */
import { fill } from './start';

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
  'users.boards': '{n} Personal boards',
  'users.boardsOne': '1 Personal board',
  'users.share': 'Move their boards to Shared…',
  'users.delete': 'Delete their boards…',
  'users.kept.last_admin':
    'Nobody else could manage users: no other active administrator has a password of their own.',
  'users.kept.self': 'Another administrator has to change your role or disable you.',
  'users.kept.password': 'Your own password: use Change password in the user menu.',

  // While sign-in is off.
  'users.off.body':
    'Everyone who can open this site is the local administrator, so users can’t be managed here yet. Whoever runs the server can add them:',

  // The Admin page's card.
  'users.card': 'Who can sign in here and what they may do, and the access tokens of programs.',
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
  'users.own': 'Your own password',
  'users.ownHint':
    'It is asked for whenever somebody gets access or more of it, or an administrator loses theirs.',
  'users.resetTitle': 'New temporary password',
  'users.resetBody':
    '{name} gets a temporary password in place of the one they have now, and is signed out everywhere. Their own access tokens end for good.',
  'users.resetConfirm': 'Make password',
  'users.disableTitle': 'Disable user',
  'users.disableBody':
    '{name} is signed out everywhere and can’t sign in any more. Their own access tokens end for good. Their boards, rules and history stay, and you can enable them again.',
  'users.disableBoards':
    'Nobody can open their {boards} then. You can move them to Shared afterwards, or delete them.',
  'users.disableConfirm': 'Disable',
  'users.shareTitle': 'Move boards to Shared',
  'users.shareBody':
    '{boards} of {name} become the folder “From {name}” in Shared. Everyone in the organisation sees them then. Nobody can open them now.',
  'users.shareConfirm': 'Move to Shared',
  'users.deleteTitle': 'Delete boards',
  'users.deleteBody':
    '{boards} of {name} are deleted, with the folders they are in. Only their owner could open them, and nobody can bring them back here.',
  'users.deleteConfirm': 'Delete',
  'users.enableTitle': 'Enable user',
  'users.enableBody': '{name} can sign in again as {role}, with the password from before.',
  'users.enableTemporary':
    '{name} can sign in again as {role}, with a temporary password: the one they were given last. It is valid until {until}.',
  'users.enableReset':
    'Their password was replaced {by} on {time}, while they were disabled or since they were last an administrator. Make sure that {name} has the new one, and nobody else.',
  'users.resetWhileAway':
    'Their password was replaced {by} on {time}, since they were last an administrator. Make sure that {name} has the new one, and nobody else.',
  'users.bySomebody': 'by somebody else',
  'users.byYou': 'by you',
  'users.wasResetAt': 'Password reset {time}',
  'users.wasResetByYou': 'Password reset by you {time}',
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
  'users.wasShared': '{boards} are in Shared now, in the folder “{title}”.',
  'users.wasDeleted': '{boards} of {name} were deleted.',

  // Refusals.
  'users.error.email': 'Enter an e-mail such as name@example.org.',
  'users.error.name': 'Enter a name of 1 to 100 characters.',
  'users.error.own': 'Enter your own password.',
  'users.error.ownWrong': 'That isn’t your password.',
  'users.error.throttled': 'Not done: too many wrong passwords. Try again in {time}.',
  'users.error.throttledLong':
    'Not done: too many wrong passwords. Wait a few minutes, then try again.',
  'users.error.exists':
    'Somebody has this e-mail already. Look for them in the list, disabled people too.',
  'users.error.last_admin':
    'Not done: no other active administrator has a password of their own, so nobody could manage users any more.',
  'users.error.self': 'Not done: another administrator has to do this to your account.',
  'users.error.active': 'Not done: they are enabled, so the boards are theirs.',
  'users.error.no_boards': 'They have no Personal boards any more: there is nothing left to do.',
  'users.error.boards': 'Not done: there are too many boards to move at once.',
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
  'users.now.noBoards': 'They have no Personal boards any more.',
  'users.now.boards': 'They have {boards} now.',
  'users.now.temporary': 'They have another temporary password now.',
} as const;

export type UsersMessageId = keyof typeof usersMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export const tu = (
  id: UsersMessageId,
  values?: Readonly<Record<string, string | number>>,
): string => fill(usersMessages[id], values);
