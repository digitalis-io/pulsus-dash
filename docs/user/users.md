# Users

For administrators: who can sign in, and what they may do (#60). The page is **Admin**, then **Manage users**. It works once sign-in
is on; before that it only says so, and whoever runs the server [adds people there](../operations/sign-in.md#the-commands).

The list shows everybody with their role, the state of their account and their last sign-in; who is disabled stands at the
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
| New temporary password… | For somebody who has forgotten theirs. The old one stops working and they are signed out everywhere |
| Disable… | They are signed out everywhere and can't sign in. Their boards, rules and history stay. Users aren't deleted. For their personal boards see [below](#the-boards-of-somebody-who-left) |
| Enable… | They can sign in again, with the role from before. The dialog says with which password |

On other servers of the same installation all this holds within 2 seconds.

## When it asks for your password

The dialog asks for **your own password** whenever somebody gets access or more of it, or an administrator loses theirs:

- adding somebody, and enabling somebody,
- a higher role,
- a new temporary password,
- a lower role for an administrator, or disabling one.

For another name, a lower role or disabling anybody else you aren't asked. The field asks for the password itself, and your browser isn't meant to fill it in: it shows that it is you who sits there. So somebody who finds your
browser open, or has stolen your session, but doesn't know your password can't give themselves or others access. What your role allows otherwise they can do until the session ends: if that may have
happened, change your password, which ends it everywhere, and have the audit log looked through.

Wrong passwords count like failed sign-ins: after a few you have to wait.

## When a password was replaced

Below somebody's status the list says when an administrator last gave them a new password, and whether it was you. It knows what the audit log still holds: no line doesn't prove that there was none, and for a time long ago the dialog may say nothing. **Before you give access back, read what the dialog says.** If a password was replaced while the person was disabled, or since they were last an administrator, it says so,
and when. Whoever did that may be the one who has it now. If you didn't expect it, don't go on: ask the person, and give them a new temporary password yourself.

## The boards of somebody who left

Personal boards are closed to everybody but their owner, to administrators too. That is a rule, not a safe: an administrator who gives somebody a
new temporary password can sign in as them and open their boards. The person is signed out by it, and the audit log has it. When you disable somebody, their row says how many there
are, and nobody can open them. They stay until you enable the person again, or choose in the menu of their row:

| In the row's menu | What it does |
|---|---|
| Move their boards to Shared… | Their whole Personal area becomes one folder in Shared, **From** and their name, with the folders in it. Everybody sees those boards then |
| Delete their boards… | Deletes them, with their folders. It can't be taken back here |

Both are asked first and only offered for somebody who is disabled. When another administrator was faster, the page says that nothing is left. If they are enabled later, they start with an empty Personal area. Boards they
had in Shared aren't concerned.

## What it won't do

- **Leave nobody to manage users.** The last active administrator with a password of their own can't be disabled, get another role or a
  temporary password. A second administrator counts once they have chosen their own password.
- **Take away your own access.** Another administrator changes your role or disables you; for your password there is **Change password…** in
  the user menu. You can change your name.
- **Overwrite somebody else's change.** When another administrator changed the same person meanwhile, nothing is written: the dialog says
  what they changed, and you decide again.

If the server doesn't confirm a change, it may have been made or not. The list shows how things are now; after a new temporary
password that never showed, make another.

Every change is in the audit log with who made it.
