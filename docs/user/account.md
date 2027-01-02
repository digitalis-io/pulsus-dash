# Your account

Signing in, signing out and your password (#60). Where nobody has to sign in yet, none of this shows: everyone is
"Local user", and the user menu ends with About.

## Signing in

Open any address of PulsusIX, a link in an alert message too. When you aren't signed in, the sign-in form stands at that
address. Enter your e-mail and your password; the page you asked for opens, with its time range and everything else in the
address.

- **There is no "forgotten password" mail.** An administrator can give you a new one.
- **After three wrong passwords** you wait for 15 minutes: "Too many wrong passwords. Try again in 14 minutes." Until then the right one doesn't work either, and
  trying doesn't make it longer. An administrator can let you in earlier: then just sign in, the button is there again after 5 seconds. On a browser that you have signed in on before you have ten tries before the first, short wait, and attempts
  that others make elsewhere don't make you wait. On a new one they can, for up to an hour.
- **A temporary password** from an administrator works once. The form then asks for a password of your own: 12
  characters or more. Several words are good. Your name, the name in your e-mail, or a run such as `1234` or `qwerty` are not.
- You stay signed in for 3 days after you last used PulsusIX, and for 14 days at most. An open board that refreshes itself
  counts as use.

## When your session ends while a page is open

Without unsaved changes the page goes to the sign-in form, and back to where it was.

**With unsaved changes nothing is lost.** The page is covered by the form and stays as it is beneath, with your changes and
any open dialog. Sign in again and carry on. A save that was under way is then finished, once.

- Somebody else has signed in in the same browser: your page is covered too. Nothing on it is saved under their name.
- **Use another account** leaves the page. It asks first, since your changes on it are lost.
- Changes are kept in the open page only, never on disk. They are gone when you close or reload it.

## Signing out

**Sign out** in the user menu ends the session in this browser, in all its tabs. **Sign out everywhere** ends it on your other
devices too, within a few seconds. If the page has unsaved changes, it asks first.

What you did here goes with it: the folders you opened, the last owner team, the sizes of the editor. How the screen looks
stays: theme, motion, patterns, the width of the menu.

On a computer that isn't yours, sign out before you leave. A tab with unsaved changes keeps them in memory, covered,
until you sign in again, somebody chooses another account, or the tab is closed. Close it if you won't come back.

## Changing your password

**Change password…** in the user menu asks for the current one and twice for the new one. All your other devices are
signed out. Your access tokens go on; if you have any, the dialog says how many and leads you to them.

## Access tokens of your own

With an access token a program calls the API as you: an assistant that reads your boards, or a script on your laptop. **Access tokens…** in the user menu lists yours and makes new ones.

- Choose a **name** for where it is used, a **role**, and when it **expires**: after 90 days unless you say otherwise. Viewer is chosen: it reads, and changes nothing that others see. The token can never do more than you.
- **It opens your Personal boards and saved queries too**, since it acts as you. With any role, Viewer too, it can also save, change and delete your personal saved queries. Give it only to a program that you trust with them.
- It asks for **your password**, so that nobody who finds your browser open can make one.
- **The token shows once.** Copy it straight to where the program keeps its secrets. Closing without copying asks first, and nobody can show it again.
- **Revoke…** ends one for good within 2 seconds. It says when and from where it was last used.

They also end when an administrator gives you a new password or disables you. Anything that has to go on without you needs a [service account](users.md#service-accounts), which an administrator makes. How a program uses a token: [the API guide](../api/access.md).

## What you may do

Your role stands under your name in the user menu. Controls that your role doesn't allow aren't shown, and a page
for another role says which one it needs.

| Role | May |
|---|---|
| Viewer | look at shared boards, rules and alerts, run queries, star boards |
| Responder | also acknowledge and silence alerts |
| Editor | also make and change boards and alert rules, have a Personal area, and see contact points and routing |
| Admin | also change contact points and routing, and manage users, service accounts and everybody's tokens |

If you lose a role while you are editing, your changes stay on the page, and saving says why it can't.

For administrators: [Users](users.md). For whoever runs the server: [Sign-in for operators](../operations/sign-in.md).
