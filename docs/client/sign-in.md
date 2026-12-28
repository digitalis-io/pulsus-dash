# Sign-in in the client

The sign-in page, and what an open page does when its session ends (#60). While sign-in is off nothing here shows. For people:
[Your account](../user/account.md). The server's half: [authentication](../server/authentication.md).
Design: [ADR-0089](../../designs/adr/0089-local-users-beside-oidc.md), T06-022, T06-023, T18-002.

| Where | What |
|---|---|
| `signin.html`, `src/signin/page.ts` | the page the server sends to a browser without a session |
| `src/signin/card.ts` | the card: the form and all it can say, in plain DOM |
| `src/signin/scene.ts` | the ridges behind it, a 2D canvas |
| `src/signin/veil.ts` | the same card over an open page, a lazy chunk |
| `src/api/sessionGate.ts` | every API call goes through it |
| `src/app/sessionEnd.ts`, `pageCover.ts` | what the page does when the gate shuts |
| `src/state/storageKeys.ts` | whose each stored key is |
| `src/app/can.ts` | what the role allows |

## The page and its build

`config/signinPage.ts` runs a second, small build into the same directory once the application's files are written. As a second
input of the application's build the page would share its one initial chunk. It loads no React and no message catalogue; its
strings are `src/signin/text.ts`. The size check has rows of its own for it, 15,000 bytes of script and 8,000 of style.

- The script in the head has `blocking="render"`, so nothing is painted before it has chosen the theme.
- When idle it loads the application's entry and style sheet ahead. The build names them in `<meta name="pulsus-app">`.
- After a sign-in the page reloads, and the server sends the application at the same address.
- The scene is still under reduced motion, once somebody types, and gone in forced colours.

What is typed is in the fields and in the body of the request, nowhere else. `src/signin/answers.ts` turns the server's answers into
the states of the card.

**On the dev server**, which always sends `index.html`, the application's first call is refused. It then shows the same card
itself, and reloads once after a sign-in.

## The session gate

`createApi` gives `openapi-fetch` the gate's `fetch`.

1. Each call names the page's user in `X-Pulsus-User`, `local` while sign-in is off. The server refuses a call whose cookie
   is somebody else's.
2. A call refused with 401 `unauthenticated` goes out again after 250 ms: another tab may just have changed the password.
3. Refused again, it is **held**, as is each later one. The server did nothing with it, so it can be sent again, a save too. An
   aborted call ends.
4. `open()` sends what is held, under the name the page has by then.
5. After `end()`, a sign-out, no call is sent or answered.

## When the gate shuts

| The page | Then |
|---|---|
| Its first call was refused | The card, and a reload after the sign-in |
| Nothing unsaved (`useUnsaved`) | It reloads. Not twice within 10 s, since two servers may disagree for a moment: then as below |
| Something unsaved | It is covered |

The cover is opaque and in the browser's top layer; everything beneath is `inert` and stays mounted. It is marked for React Aria,
whose open dialogs otherwise hide what comes after them. Keys typed into it don't reach the page's window listeners.

- **The same person** signs in: the cover goes, the focus returns, queries are read again, and the held calls go out.
- **A page from before sign-in was turned on** has no e-mail filled in. Whoever signs in takes it over with its changes.
- **Sign-in was turned off:** Continue as the local user.
- **Use another account** asks, then reloads.

The card's chunk is loaded as soon as something is unsaved. If it can't be loaded, a plain notice from the initial bundle sends people to
another tab. Continue there asks whose session it is by now: a page from before sign-in was turned on goes on as that person, anybody
else's page as its own user only. While covered, the browser's tab says only the product's name. **A view with something to lose must call `useUnsaved`**, else the page reloads over it.

## Signing out

After the server's 204: the gate ends, the other tabs hear it on the channel `pulsus-dash.session`, the user's keys are
removed, and the tab goes to `/` with `location.replace`. It is always a new document, never a route change, so no cache, engine
memory, worker or late callback of the user survives. A page restored by Back from the browser's memory reloads.
When the session turns out to be somebody else's by then, only this page is left: their session, tabs and keys stay.

**Stored keys** are in two lists in `storageKeys.ts`: the device's stay, the user's go, at a sign-out and when another person's page
opens. A new `pulsus-dash.*` key in neither fails `unit:storage-keys`.

## What a role is offered

`useCan(permission)` reads the bootstrap's `permissions`; without the list, as with sign-in off, all is allowed. It only hides what the
server would refuse. Buttons for what a role can't do are absent, Acknowledge is disabled and says why, and Routing,
Contact points and Admin leave the menu. Their addresses open `needs(…)` (`pages/Needs.tsx`), which names the role. An editor
page opened by a role that may only look is locked as a managed rule is. Losing a role while editing keeps the changes.

## The Users page

`pages/admin/UsersPage.tsx` has the switch between three views, `?view=` in the address (`state/useUsersView.ts`): `PeopleView.tsx`, `AccountsView.tsx` and `TokensView.tsx`
([below](#service-accounts-and-tokens)). The people's dialogs are in `UserDialogs.tsx`, the wording of states and refusals in `usersModel.ts`, and what all dialogs share in `dialogParts.tsx`: one change at a time, the field for the own password, the roles. The strings are
`i18n/messages.users.ts`, and the calls `api/users.ts`: `Api.users()` loads both sides' code with the page, so the first load has only the route.

- **It decides nothing.** `kept` in a user says what is disabled and why; `sign_in.off` turns the page into a notice.
- **The boards of a disabled person** (`personalBoards`) are offered to Shared or for deletion, in the same dialog as the other questions. After a
  move the menu's tree is read again.
- **A temporary password** is in the state of the dialog that shows it, never in a query's or mutation's cache: so there is no
  `useMutation` here. The dialog can't be closed while the answer is on its way, `useUnsaved` keeps the tab from reloading
  over it, and `useStay` holds Back ([who holds the page](#who-holds-the-page)).
- **"Not done" only when that is certain:** a 503 other than `sign_in.busy` may come from the end of the transaction, so it reads as a lost answer.
- **An edit sends only what the person changed.** On `users.changed` the dialog says what the other one did, takes it over where this
  person had typed nothing, and waits for another press.

## Service accounts and tokens

| Where | What |
|---|---|
| `pages/admin/AccountsView.tsx`, `AccountDialogs.tsx` | service accounts, each row opening to its tokens |
| `pages/admin/TokensView.tsx` | everybody's tokens |
| `shell/AccessTokensDialog.tsx` | one's own, from the user menu; asked for with the password's dialog as the menu opens, only with sign-in on |
| `pages/admin/TokenDialogs.tsx` | a new token, its text shown once, revoking: the same for all three |
| `pages/admin/tokensModel.ts`, `i18n/messages.tokens.ts`, `api/tokens.ts` | states and refusals, strings, calls |

- **The text of a token is in the state of `NewTokenDialog`** from the answer until that dialog closes. `onMade` hands on the token without it, and there is no `useMutation`, so no cache, store, address or log has it. `unit:tokens-page` and
  `e2e:tokens` look for it in all of them. It is selected as it opens.
- **Until it has been copied nothing leaves the dialog without a question:** Escape, a click beside it, Done and Back; for a reload `useUnsaved` has the browser ask. What counts is what the clipboard has: copying the whole token by hand counts too, and copying the id, or a part of the token, afterwards holds the dialog again until the token is copied anew.
- **The own password** is `useOwn`, the field of the Users page. A new token always asks. For a service account the page expects the question by the server's rule (`doesMore`: a live token may do more after the change); when the
  server asks where the page didn't expect it, the field appears.
- **Lifetimes** come from the list's `defaultDays` and `maxDays` (`lifetimes`); the page has only the usual steps between them.
- **`service_accounts.changed`** goes as `users.changed` does. `service_accounts.exists` brings the account that has the name, and the dialog leads to it: to its row, or to enabling it.
- **A lost answer to a new token**, a 500, or a 502 or 504 of a proxy reads as "may have been made": the list shows it, without its text.
- **After a new password** for somebody the dialog lists `madeTokens`. After one's own, `TokensGoOn` says how many of one's tokens go on.
- `sign_in.off` turns both views into a notice with the commands.

## Who holds the page

`state/leaveGuard.ts` is the only place with the router's `useBlocker`, and lint refuses it elsewhere. The router asks only the blocker that was registered last, whether it holds or not, so a dialog with a blocker of its own would hide
the question of the page beneath. `useLeaveGuard(on, …)` asks everybody who holds:

- **Who refuses** (`refuse`: a password or token that shows only once, or an answer with one on its way) stops every step, and nobody is asked.
- **Else each asks in turn**, the last one first: a changed board, rule, contact point or routing. The page leaves when all agree. Steps on the same page, such as another time range, go through.

## Tests

`unit:session-gate`, `unit:session-end`, `unit:sign-in-card`, `unit:storage-keys`, `unit:can`, `unit:users-page`, `unit:tokens-page`, `unit:my-tokens`, `unit:tokens-model`, `unit:tokens-api`, `unit:leave-guard`, `unit:leave-under-tokens`; `e2e:sign-in`, `e2e:sign-in-dev-server`,
`e2e:session-ends-while-editing`, `e2e:session-other-user`, `e2e:sign-out-leaves-nothing`, `e2e:switch-while-editing`, `e2e:users-page`, `e2e:tokens`, `golden:sign-in`, `golden:users`, `golden:tokens`. The browser tests need
[a second database, and a third for the switch](../development/build-and-ci.md#end-to-end-tests).
