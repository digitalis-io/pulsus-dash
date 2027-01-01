/** The strings of service accounts and access tokens (#60), a catalogue of their own so that they load with their pages (`tk`). */
import { fill } from './start';

export const tokensMessages = {
  'view.label': 'Show',
  'view.people': 'People',
  'view.accounts': 'Service accounts',
  'view.tokens': 'All tokens',

  // Service accounts.
  'accounts.search': 'Search service accounts',
  'accounts.placeholder': 'Name or role',
  'accounts.count': '{n} service accounts',
  'accounts.countOne': '1 service account',
  'accounts.none': 'No service account matches “{q}”.',
  'accounts.failed': 'The service accounts could not be loaded.',
  'accounts.add': 'Add service account',
  'accounts.empty.title': 'No service accounts yet',
  'accounts.empty.body':
    'A service account is a program’s own identity: for a deployment job, a script, or whatever sets up boards and rules. It belongs to nobody, so nothing stops when somebody leaves.',
  'accounts.live': '{n} live tokens',
  'accounts.liveOne': '1 live token',
  'accounts.noLive': 'No live token',
  'accounts.disabled': 'Disabled',
  'accounts.nothing': 'It has no tokens yet, and can do nothing without one.',
  'accounts.nothingDisabled': 'It has no tokens. Enable it to make one.',
  'accounts.id': 'Its programs send this id as X-Pulsus-User:',
  'accounts.copyId': 'Copy the id of {name}',
  'accounts.idCopied': 'The id of {name} was copied.',
  'accounts.newToken': 'New token…',
  'accounts.edit': 'Edit…',
  'accounts.disable': 'Disable…',
  'accounts.enable': 'Enable…',

  // Tokens.
  'tokens.search': 'Search tokens',
  'tokens.placeholder': 'Token, owner, maker or last 4 characters',
  'tokens.count': '{n} tokens',
  'tokens.countOne': '1 token',
  'tokens.none': 'No token matches “{q}”.',
  'tokens.failed': 'The tokens could not be loaded.',
  'tokens.empty.title': 'No tokens yet',
  'tokens.empty.body':
    'Programs call the API with an access token. Make one for a service account, or one of your own in the user menu, under Access tokens.',
  'tokens.col.token': 'Token',
  'tokens.col.owner': 'Owner',
  'tokens.col.tokens': 'Tokens',
  'tokens.col.last': 'Last used',
  'tokens.person': 'Person',
  'tokens.account': 'Service account',
  'tokens.by': 'made by {name}',
  'tokens.byCommand': 'made by a command on the server',
  'tokens.atMost': '{role} at most',
  'tokens.noRole': 'Nothing',
  'tokens.until': 'until {day}',
  'tokens.daysLeft': '{n} days left',
  'tokens.dayLeft': '1 day left',
  'tokens.today': 'Less than a day left',
  'tokens.expired': 'Expired {day}',
  'tokens.revoked': 'Revoked {day}',
  'tokens.ownerDisabled': 'Its owner is disabled',
  'tokens.never': 'Never used',
  'tokens.from': 'from {ip}',
  'tokens.used': 'Used {time}',
  'tokens.usedFrom': 'Used {time} from {ip}',
  'tokens.revoke': 'Revoke…',
  'tokens.revokeName': 'Revoke {name}…',

  // One's own.
  'mine.title': 'Access tokens',
  'mine.body':
    'With a token of your own a program acts as you, and can open your Personal boards and saved queries. For anything that has to go on without you, an administrator makes a service account.',
  'mine.empty': 'You have no tokens.',
  'mine.new': 'New token…',
  'mine.close': 'Close',
  'mine.afterChange':
    'You have {tokens}. They go on working with your new password. If somebody else may know one, revoke it.',
  'mine.show': 'Access tokens…',

  // While sign-in is off.
  'off.title': 'Sign-in is off',
  'off.body':
    'Everyone who can open this site is the local administrator, so tokens can’t be made here yet. Programs can have them already: whoever runs the server makes them with these commands, and they go on when sign-in is turned on.',

  // Dialogs: a service account.
  'account.addTitle': 'Add service account',
  'account.addConfirm': 'Add',
  'account.editTitle': 'Edit service account',
  'account.nameHint':
    'What the program is. Make one account for each: the audit log and the boards it saves name it.',
  'account.follow': 'Its tokens follow at once, each up to its own role.',
  'account.disableTitle': 'Disable service account',
  'account.disableBody':
    '{name} can’t have tokens any more. Its boards, rules and history stay, and it keeps its name. You can enable it again.',
  'account.disableTokens': 'This ends {tokens} for good. Programs are refused within 2 seconds.',
  'account.disableConfirm': 'Disable',
  'account.enableTitle': 'Enable service account',
  'account.enableBody':
    '{name} can have tokens again, as {role} at most. The ones from before stay ended.',
  'account.enableConfirm': 'Enable',
  'account.openIt': 'Show it',
  'account.enableIt': 'Enable it…',

  // Dialogs: a new token.
  'new.title': 'New token',
  'new.nameHint': 'Where it is used, such as “production” or “laptop”.',
  'new.mine':
    'It acts as you: it opens your Personal boards too. With any role it can also save, change and delete your Personal saved queries.',
  'new.ownerRole': 'Its owner is {role}, and a token can’t do more.',
  'new.ownRole': 'Your role is {role}, and a token can’t do more.',
  'new.expiry': 'Expires after',
  'new.days': '{n} days',
  'new.year': '1 year',
  'new.until': 'It stops on {day}. Before that, make another and put it in its place.',
  'new.own': 'It is asked for with every new token, so that nobody else can make one in your name.',
  'new.confirm': 'Make token',

  'role.viewer': 'Reads shared boards, rules and alerts, and runs queries',
  'role.responder': 'Also acknowledges alerts',
  'role.editor': 'Also makes and changes boards and alert rules',
  'role.admin': 'Also changes contact points and routing. No token manages users or tokens',

  // The token, once.
  'once.title': 'Copy the token now',
  'once.for': '{token}, for {owner}',
  'once.mine': '{token}, a token of your own',
  'once.label': 'The token {name}',
  'once.hint':
    'It won’t be shown again. In the list you recognise it by its last 4 characters. It works until {day}.',
  'once.id':
    'Have the program send this id too, as X-Pulsus-User: a request that loses its token on the way is refused then.',
  'once.idLabel': 'The id for X-Pulsus-User',
  'once.copyId': 'Copy the id',
  'once.idCopied': 'The id was copied.',
  'once.idInstead': 'The id is in the clipboard now, not the token.',
  'once.copy': 'Copy token',
  'once.copied': 'Copied. Keep it where secrets are kept.',
  'once.ask': 'You haven’t copied the token. Once this closes, nobody can show it again.',
  'once.askAgain':
    'The clipboard has something else now. If the token isn’t where it belongs yet, copy it again: once this closes, nobody can show it.',
  'once.back': 'Go back',
  'once.leave': 'Close without it',

  // Revoking.
  'revoke.title': 'Revoke token',
  'revoke.body':
    'Programs that use it are refused within 2 seconds, for good. To replace it, make another first.',
  'revoke.used': 'Last used {time}.',
  'revoke.usedFrom': 'Last used {time}, from {ip}.',
  'revoke.never': 'It has never been used.',
  'revoke.confirm': 'Revoke',

  // After a new password for somebody.
  'made.title': 'Tokens that {name} made for service accounts',
  'made.body': 'They go on working. If somebody else may have used the account, revoke them.',

  // What a change says.
  'said.accountAdded': '{name} was added. Now it needs a token.',
  'said.accountSaved': '{name} was changed.',
  'said.accountDisabled': '{name} was disabled.',
  'said.accountEnabled': '{name} was enabled.',
  'said.tokenMade': 'The token {name} was made.',
  'said.tokenRevoked': 'The token {name} was revoked.',

  // Refusals.
  'error.accountName': 'Enter a name of 1 to 100 characters.',
  'error.exists': 'A service account has this name already.',
  'error.existsDisabled':
    'A disabled service account has this name. It keeps it, so enable that one.',
  'error.accountMany': 'Not done: there are too many active service accounts. Disable one first.',
  'error.accountChanged':
    'Not done: somebody else has just changed this service account. {what} Look again, then repeat it if you still want to.',
  'error.accountGone': 'This service account doesn’t exist any more.',
  'error.tokenName': 'Enter a name of 1 to 80 characters.',
  'error.role': 'Not done: its owner’s role is lower by now. Choose the token’s role again.',
  'error.expiry': 'Not done: a token can’t live that long here. Choose another time.',
  'error.disabled': 'Not done: the service account is disabled.',
  'error.many':
    'Not done: there are as many live tokens as one owner can have. Revoke one that isn’t used any more.',
  'error.nodes':
    'Not done: a server of an older release is still running, which doesn’t check tokens. Try again once all are updated.',
  'error.gone': 'This token doesn’t exist any more.',
  'error.lost':
    'The server didn’t confirm this, so a token may have been made that nobody can see now. The list shows it if so: revoke it, and make another.',

  'now.name': 'The name is now “{to}”.',
  'now.role': 'The role is now {to}.',
  'now.enabled': 'It is enabled now.',
  'now.disabled': 'It is disabled now.',
} as const;

export type TokensMessageId = keyof typeof tokensMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export const tk = (
  id: TokensMessageId,
  values?: Readonly<Record<string, string | number>>,
): string => fill(tokensMessages[id], values);
