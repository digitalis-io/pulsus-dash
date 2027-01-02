# Users

For administrators: who can sign in, what they may do, and the access tokens of programs (#60). The page is **Admin**, then **Manage users**. It works once sign-in
is on; before that it only says so, and whoever runs the server [adds people there](../operations/sign-in.md#the-commands).

Above the list you choose what it shows: **People**, [**Service accounts**](#service-accounts) or [**All tokens**](#all-tokens). The choice is in the address, so you can bookmark it.

The list of people shows everybody with their role, the state of their account and their last sign-in; who is disabled stands at the
end. The search finds a name, an e-mail or a role. The menu at the end of a row changes that person.

## Adding somebody

**Add user** asks for the e-mail, the name and the [role](account.md#what-you-may-do). The e-mail is only the name to sign in with:
nothing is sent to it, and it can't be changed later. If it was mistyped, disable the user and add another.

Then **the temporary password** shows, this once. Copy it and give it to them yourself. It is valid for 72 hours and opens
nothing by itself: at their first sign-in they choose a password of their own. If it is lost, or runs out, make another.

## Changing somebody

| In the row's menu | What it does |
|---|---|
| Edit… | Another name or role. A role holds at once, on pages that are open too |
| Show in the audit log | [What they did](audit-log.md), in the last 30 days. Service accounts and access tokens have it too, also tokens that have ended |
| New temporary password… | For somebody who has forgotten theirs. The old one stops working, they are signed out everywhere, and [their own access tokens end](#tokens-after-a-new-password) |
| Disable… | They are signed out everywhere and can't sign in, and their own access tokens end for good. Their boards, rules and history stay. Users aren't deleted. For their personal boards see [below](#the-boards-of-somebody-who-left) |
| Enable… | They can sign in again, with the role from before. The dialog says with which password |

On other servers of the same installation all this holds within 2 seconds.

## When it asks for your password

The dialog asks for **your own password** whenever somebody gets access or more of it, or an administrator loses theirs:

- adding somebody, and enabling somebody,
- a higher role,
- a new temporary password,
- a lower role for an administrator, or disabling one,
- every new access token, and a change of a service account that lets one of its live tokens do more.

For another name, a lower role or disabling anybody else you aren't asked. The field asks for the password itself, and your browser isn't meant to fill it in: it shows that it is you who sits there. So somebody who finds your
browser open, or has stolen your session, but doesn't know your password can't give themselves or others access. What your role allows otherwise they can do until the session ends: if that may have
happened, change your password, which ends it everywhere, and look through [the audit log](audit-log.md).

Wrong passwords count like failed sign-ins: after too many you have to wait, and the dialog says for how long.

**Somebody has to wait after three wrong passwords?** It is over after 15 minutes. To let them in earlier give them a new temporary password, or, if they know theirs, have whoever runs the server run [`users unlock`](../operations/sign-in.md#the-commands).

## When a password was replaced

Below somebody's status the list says when an administrator last gave them a new password, and whether it was you. It knows what the audit log still holds: no line doesn't prove that there was none, and for a time long ago the dialog may say nothing. **Before you give access back, read what the dialog says.** If a password was replaced while the person was disabled, or since they were last an administrator, it says so,
and when. Whoever did that may be the one who has it now. If you didn't expect it, don't go on: ask the person, and give them a new temporary password yourself.

## Tokens after a new password

A person's own access tokens end when you give them a new temporary password. Tokens that they made **for service accounts** go on, since programs depend on them. The dialog with
the password lists those that still work. If somebody else may have used the account, press **Revoke…** beside each and make new ones.

## Service accounts

A **service account** is a program's own identity: for a deployment job, a script, or whatever sets up your boards and rules. It has a name and a role, belongs to nobody, and can't sign in. What it does, its
**access tokens** do. Make one account for each program: its name stands in the audit log and at the boards it saves, and you can stop one program without the others.

The list shows each account's role, how many of its tokens work, and when one was last used. Click a name to see its tokens. Beneath them is the account's **id**, which its programs send as `X-Pulsus-User`.

| To do | How |
|---|---|
| Add one | **Add service account**: a name and a role. It opens in the list, and can do nothing until you make it a token |
| Make a token | **New token…** in its menu or beneath its tokens |
| Another name or role | **Edit…** Its tokens follow at once, each up to its own role |
| Stop a program | **Disable…** ends all its tokens for good. It keeps its name, and so do its boards and history. **Enable…** lets it have new tokens |

Accounts aren't deleted. If a name is taken, the dialog says so and leads you to the account that has it; if that one is disabled, enable it.

### A new token

- **Name:** where it is used, such as "production".
- **Role:** Viewer, unless you choose more. No token may do more than its account does. When the account later gets a lower role, the list shows what the token may do now and, below it, what it was made for.
- **Expires after:** 90 days unless you choose otherwise, a year at most. The dialog shows the date.
- **Your own password**, each time.

Then **the token shows, this once**. Press **Copy token** and put it where the program reads its secrets. If you close the dialog without copying, it asks first. Nobody can show it again: if it is lost, revoke it and make another.
In the lists you recognise a token by its last four characters.

**Before it ends,** make a second one, give it to the program, wait until "Last used" of the first stands still (it is noted every 5 minutes at most), and revoke the first. From 14 days before the end the list says how many days are left.

## All tokens

Everybody's tokens, people's too, the next to end first. The search finds a token's name, its owner, whoever made it, and its last four characters. You can revoke any of them, but make one only for a service account or
[for yourself](account.md#access-tokens-of-your-own).

**Revoke…** says when and from which address the token was last used, so that you see whether something still needs it. Programs with it are refused within 2 seconds, for good. Ended tokens stay in the list for 90 days.

## The boards of somebody who left

Personal boards are closed to everybody but their owner, to administrators too. That is a rule, not a safe: an administrator who gives somebody a
new temporary password can sign in as them and open their boards. The person is signed out by it, and the audit log has it. The [audit log](audit-log.md) also says what people do in their Personal areas, with names and what they changed. When you disable somebody, their row says how many there
are, and nobody can open them. They stay until you enable the person again, or choose in the menu of their row:

| In the row's menu | What it does |
|---|---|
| Move their boards to Shared… | Their whole Personal area becomes one folder in Shared, **From** and their name, with the folders in it. Everybody sees those boards then |
| Delete their boards… | Deletes them, with their folders. It can't be taken back here |

Both are asked first and only offered for somebody who is disabled. When another administrator was faster, the page says that nothing is left. If they are enabled later, they start with an empty Personal area. Boards they
had in Shared aren't concerned.

**Their personal saved queries stay** as long as the account does. Nobody else can see, open, share or delete them, and no page or command says how many there are. The audit log has who saved,
changed or deleted one and when, with its name and its text. They are there again when
you enable the person. What the person shared is everybody's and stays usable.

## What it won't do

- **Leave nobody to manage users.** The last active administrator with a password of their own can't be disabled, get another role or a
  temporary password. A second administrator counts once they have chosen their own password.
- **Take away your own access.** Another administrator changes your role or disables you; for your password there is **Change password…** in
  the user menu. You can change your name.
- **Overwrite somebody else's change.** When another administrator changed the same person meanwhile, nothing is written: the dialog says
  what they changed, and you decide again.

**While sign-in is off** none of this can be done here: everybody who opens the page is an administrator then. Programs can have tokens all the same, made [with commands on the server](../operations/access-tokens.md).

If the server doesn't confirm a change, it may have been made or not. The list shows how things are now; after a new temporary
password or token that never showed, make another, and revoke the token that the list has.

Every change is in the audit log with who made it.
