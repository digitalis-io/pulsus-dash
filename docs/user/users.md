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
| Enable… | They can sign in again, with the role and the password from before |

On other servers of the same installation all this holds within 2 seconds.

## When it asks for your password

The dialog asks for **your own password** before it

- adds an administrator, or makes somebody one,
- enables somebody who is an administrator,
- gives an administrator a new temporary password.

So nobody who finds your browser open, or has stolen your session, can make themselves an administrator for good. The field shows once you choose the role Admin. Wrong passwords count like failed sign-ins: after a few you
have to wait. For everything else you aren't asked.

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
