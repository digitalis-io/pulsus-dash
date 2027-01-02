# Authentication

Local users, passwords, sessions and access tokens (#60). While sign-in is **off**, every request without an access token is the local principal.

Design: [ADR-0089](../../designs/adr/0089-local-users-beside-oidc.md), [ADR-0093](../../designs/adr/0093-access-tokens-for-programs.md);
[T06](../../designs/technical/T06-bff-architecture.md) §4.11, T06-022;
[T11](../../designs/technical/T11-postgres-schema.md) §4.2, T11-027;
[T18](../../designs/technical/T18-security.md) §4.1. For operators: [sign-in](../operations/sign-in.md), [access tokens](../operations/access-tokens.md). What a user may
do: [authorization](authorization.md).

| Package | Holds |
|---|---|
| `internal/auth` | passwords and their rules, the gate of the hashes, the client's address, the counters, the sessions and the switch, the changes to users; `token.go` a token's text and the header, `tokens.go` their check and changes, `memory.go` what a process remembers of sessions and tokens |
| `internal/store/auth.go`, `tokens.go`, `db.go` | the statements; hashes, sessions and tokens only through the `auth_*` functions of migrations [48](database.md#schema-migration-48) and [51](database.md#schema-migration-51) |
| `internal/gateway/session.go`, `token.go`, `auth.go`, `users.go` | who a request comes from; the four routes of sign-in; the users for administrators |
| `cmd/pulsus-dash/userscmd.go`, `tokenscmd.go` | the commands |
| `client/src/signin/`, `client/src/app/sessionEnd.ts` | the sign-in page, and open pages whose session ends: [the client's page](../client/sign-in.md) |

## The path of a request

`commonHeaders` → `accessLog` → `recoverer` → `readBearer` → `crossOrigin` → `session` → `bodyLimit` → … → the route's check of the
permission → the route. Nothing reads a body before the caller is known and allowed.

1. **`crossOrigin`** refuses every method but `GET`, `HEAD` and `OPTIONS` that comes from another origin
   (`http.CrossOriginProtection`: `Sec-Fetch-Site`, or `Origin` against `Host`). Only CSP reports are exempt. A program
   that sends neither header passes: it has no user's cookies. So does a request with a well-formed access token: another site's page can't send one, and cookies beside it are ignored. When only `Origin` against `Host` speaks against a request,
   a proxy that sets its own `Host` is the likely cause. While sign-in is off it is served, since an update must not stop
   boards; on, it is refused. Both log `origin_host_mismatch` at most once a minute, and the time goes to the other nodes
   as `hostMismatchAtMs` in [`members.stats`](alerting-leader.md).
2. **`session`** finds the caller:

| Case | Caller or answer |
|---|---|
| `Authorization` holds one of our [access tokens](#access-tokens), or what looks like one | the token's owner, or a refusal; nothing below is asked |
| Sign-in off | the local principal |
| A public path: the probes, `csp-report`, `/auth/options`, `/auth/password`, `/auth/logout`, `/assets/…`, the manifest, root files of the client that aren't documents | nobody |
| On, a live session | its user |
| On, no session | 401 `unauthenticated`, reason `signed_out`; a page load gets **the sign-in page** |
| The database is away and the session wasn't confirmed in the last 60 s | 503 `unavailable`, never 401; a page load gets the application |
| `X-Pulsus-User` names somebody other than the caller | 401, reason `user_changed`: the page was loaded for another user |

**A page load** is a `GET` or `HEAD` that accepts `text/html`, on any path but `/api/…` and `/auth/…`. Without a session it is
answered with `signin.html` at the address asked for: 200, the headers of every document, `Cache-Control: no-store`. The page
reloads once somebody has signed in, so there is no return address to check and the fragment survives. When nobody can
know whether there is a session, it is `index.html`, which holds no data; its bootstrap says 503. Neither file is
served by its own name (`assets.go`, `TestDocumentChoice`).

Public paths are compared with the escaped path, so another spelling of one only loses access. The live alert feed takes
the page's user from the query parameter `user`, since a browser can't add a header to an upgrade. It asks every 5 s
whether the session still stands and closes with 4401 when it doesn't, or when the switch was moved.

What the caller may do is checked next, by the route itself ([authorization](authorization.md)).

While sign-in is on, `GET /api/dash/v1/bootstrap` has the user as `principal`, `sign_in: true`, `can_sign_out: true` and the
role's `permissions`.
While it is off, its bytes are as before.

## Routes

| Route | Body | Answers |
|---|---|---|
| `GET /auth/options` | — | `{"sign_in", "ready", "methods": ["password"]}`; `ready` is false while there is no active administrator |
| `POST /auth/password` | `{"email", "password", "new_password"?}` | 200 `{"user_id"}` and the cookies |
| `POST /auth/logout` | none, or `{"everywhere": true}` | 204, also without a session |
| `POST /auth/password/change` | `{"current", "new"}` | 204 and a new session; the user's others end |

| Refusal | Status | `hint.reason` |
|---|---|---|
| Wrong password, unknown e-mail, disabled user, temporary password that ran out | 401 | `sign_in.failed`, always the same after the same work |
| A right temporary password without `new_password` | 403 | `password.change_required` |
| A new password against a rule | 400 | `password.weak`, with `password.weak.<rule>` at its field |
| The wrong current password in a change | 400 | none; `password.wrong` at `/current` |
| Too many failures | 429 | `sign_in.throttled`, with `Retry-After` |
| Too many passwords being checked | 503 | `sign_in.busy`, with `Retry-After` |
| `server.trusted_proxies` isn't set | 503 | `sign_in.trusted_proxies` |
| Sign-in is off | 409 | `sign_in.off` |

A body that isn't exactly the schema is 400 `auth.schema.invalid`, without naming the property: somebody may have typed a
password in its place.

## The users

`gateway/users.go`, for the permission `user.manage`. For people: [Users](../user/users.md).

| Route | Body | Answers |
|---|---|---|
| `GET /api/dash/v1/users` | — | `{"items": […]}`, every user by e-mail, disabled ones too |
| `POST /api/dash/v1/users` | `{"email", "name", "role", "password"}` | 201 `{"user", "temporaryPassword"}` |
| `PATCH /api/dash/v1/users/{id}` | `{"name"?, "role"?, "active"?, "password"?}` | 200, the user after it |
| `POST /api/dash/v1/users/{id}/password` | `{"password"}` | 200 `{"user", "temporaryPassword", "madeTokens"?}`: the live tokens that this person made for service accounts, which go on |
| `POST /api/dash/v1/users/{id}/boards/share` | none | 200 `{"user", "boards", "folder"?, "title"?}`: the Personal area of a disabled user is one folder in Shared now |
| `DELETE /api/dash/v1/users/{id}/boards` | none | 200 `{"user", "boards"}`: what was in it is deleted |

A user has `id`, `email`, `name`, `role`, `active`, `password` (`own`, `temporary` or `expired`), `temporaryUntil`, `createdAt`,
`lastSignInAt`, `personalBoards` (how many, absent for none), `passwordResetAt` and `resetWhileAway` (below), `etag`, and `kept`: why the caller can't take this user's access away, `last_admin` or `self`.

| Refusal | Status | `hint.reason` |
|---|---|---|
| Sign-in is off | 409 | `sign_in.off` |
| The user was changed since the `etag` in `If-Match` | 409, with the user as they are now in `current` | `users.changed` |
| No active administrator with a password of their own would be left | 409 | `users.last_admin` |
| The caller's own role, state or password | 409 | `users.self` |
| The e-mail is taken | 409 | `users.exists` |
| The boards of a user who isn't disabled; who has none; more than 10,000 at once | 409 | `users.active`; `users.no_boards`; `users.boards` |
| A malformed e-mail or name, or an unknown role | 400 | none; `users.email`, `users.name`, `users.role` at the field |
| No `If-Match`; a malformed one | 428; 400 | none |
| The caller's [own password](#the-own-password) is missing or wrong; too many wrong ones | 400; 429 | none, `password.required` or `password.wrong` at `/password`; `sign_in.throttled` |
| The caller is no active administrator any more | 403 | `user.manage` |

- **While sign-in is off none of them answers.** Everybody who reaches the server is an administrator then, and could
  make an account for the day it is turned on.
- **A temporary password is in one answer** (`no-store`). The database has its hash; no log, audit event or later answer has it. Lost, it is
  replaced by another.
- **A password that somebody else gave is told.** `passwordResetAt` is the last time, and `resetWhileAway` that it was while the user was disabled, as they are now, or since they were last an administrator, which they aren't now. The page says so before they get
  access back. `resetByYou` is that the caller did it. All come from the audit log (`user.password_reset`, `user.update`) and go back as far as it does. When the end of somebody's time as an administrator is no longer in it, `resetWhileAway` is missing, and only the time is there.
- **Two administrators.** Changes of users go one at a time in an organisation (an advisory lock), and each holds the rows of all active administrators, then the user's. So two who take each
  other out at once can't both succeed (`TestAdminsAgainstEachOther`), and of two changes to one user the second gets `users.changed`
  (`TestEditUserStale`). The `etag` moves with a new temporary password too, and when its owner replaces it by their own.
- **The caller must be an active administrator with a password of their own in that same transaction,** for the list too. A session is answered from memory for 2 s, and for 60
  while the database is away; somebody whose access was just taken away could otherwise use that time to make another account.
- **Open sessions:** another role holds in them at once here and within 2 s on the other nodes; disabling and a new
  password end them (`TestEditUserOpenSessions`). Disabling also forgets the known browsers, and a new password the failed attempts.
- **Refusals:** a caller who is no administrator any more is logged as `permission_denied` and counted, as by the route's own check.
  `users.last_admin` and `users.self` are logged as `user_change_refused`, with the caller, the user and the address.
- **Audit:** `user.create`, `user.update`, `user.password_reset`, with the caller, the user's id and the request's. Of a name it
  only says that it changed, and it never has an e-mail: the log can't be corrected.

## The own password

**The own password is asked for whatever gives somebody else access or more of it, or takes an administrator's away** (`password` in the body).

| Asked | Free |
|---|---|
| Every invitation, whatever the role | A name |
| A new password for somebody else, active or not | |
| Enabling anybody; a higher role, for a disabled person too | Disabling anybody who is no administrator; a lower role for them |
| Lowering or disabling an administrator | |
| Every new access token, one's own too | Revoking a token |
| Enabling a service account or raising its role, when a live token of it may do more by that | Any other change of a service account: without a token it can do nothing |
| | The boards of somebody who left, which have a confirmation of their own |

**Why taking away counts:** whoever finds an administrator disabled, or an Editor, gives them their access back. Somebody with a stolen session could take it away, get a password for them, and wait (`TestStolenSessionWaitsForRepair`).

**The rule stands in one place,** `Service.changing` (`auth/own.go`), through which every change of users, service accounts and tokens goes. It reads what everybody may do before and after the change, in the same transaction, and
takes the change back with `ErrPasswordRequired`. So it goes by what a change does, and a new route can't forget it. `TestOwnPassword` runs every such route with each role and state before and after; one
that is missing there fails it. Commands on the server aren't asked: whoever runs one has the database.

**What it doesn't do.** Whoever has an administrator's session, and not the password, can still do for as long as it lasts what the right column says, and all that a role allows elsewhere: change boards, rules and contact points, disable people who are no
administrators, revoke tokens. Those changes stay. The audit log has them, with the user and the request. Signing out everywhere, or a new password, ends the session. And a server of the release before asks for nothing, for as long as one still runs beside this release.

**The password is an attempt like a sign-in** (`Service.proven`): the same gate, places and [counters](#counting-guesses), whichever route it comes by. A thief without the browser's second cookie has a stranger's three guesses for each address, and the
owner goes on in their own browser (`TestStolenSessionGuesses`). What else is wrong with the request is said first where it needs no database. Its version is compared again when the change is written, under the lock of the user's row: changed meanwhile, or
the user disabled, nothing is made (`TestPasswordChangedMeanwhile`). A password that is sent where none is needed is checked all the same.

A page of the release before gets the 400 without a field to type into: it says "That didn't work. Try again." and keeps what was typed. That goes for adding users and new passwords too, until it is loaded again.

**The field on the page** has `autocomplete="new-password"` and nothing that says whose password it is. It is there to prove that the person is, and browsers offer no saved password for that value, while they ignore `off` on a password field. It also has a `<form>` of its own with nothing else in it: in one form with the e-mail of a new user Chromium offered to save the
caller's password under that e-mail; apart it offers to save it without a name. What a password manager does is its own affair.

## Passwords

argon2id with 32 MiB, three passes and one lane, stored as a PHC string. A stored hash that costs less is replaced after
its owner signs in; parameters out of range are refused before any memory is taken. All runs of a process go through one
gate (`gate.go`): two at once, one of them only for known devices, at most 32 waiting (4 of these places only for known
devices), for at most 3 s.

An unknown e-mail, a disabled user and a password that ran out cost one run against a dummy hash, so that neither the
answer nor its time tells them apart. The question whether the browser is known is asked for everybody too, with a
random user when there is none. The tests count both.

A temporary password (20 characters, 100 bits, valid 72 h) opens no session. The same request must bring an own one.

## Counting guesses

Each attempt is counted in `sign_in_failures` **before** its password is looked at, in one transaction that holds the
rows, so guesses at the same time count one after another on all nodes. Each transaction first takes an advisory lock for each of its keys, in their order (`LockSignInKeys`): a success deletes rows, and
without these locks several sign-ins of one account at once ended in a deadlock and a 503 (`TestSignInAtOnce`). An attempt that has to wait counts nothing.
What wasn't a guess is taken back: a success, a refusal for want of a place, an error. A success also clears the
counter of its account and address, or of its device, but not the totals. The third failure of an account and address holds the two back for 15 minutes (`limit.hold`); if one of the three is taken
back, so is the hold (`TestSignInThrottle`). As attempts count before they are decided, a second counter behind it has those that did fail (`Service.failed`, in a transaction of its own before the answer):
until it has three, the wait that is told and remembered is 1 s, or else people whose passwords are right would read 15 minutes. An attempt that isn't decided after 10 s, since its server was killed, counts as failed. `users unlock` (`Service.Unlock`) deletes all counters of the account, as a new password does, and writes `user.unlock` into the audit log. The limits are in
[the operator's page](../operations/sign-in.md#limits). The keys are hashes, as people type passwords into the wrong field.

**Connections.** Anyone can send sign-ins and made-up session cookies, and boards and the evaluation of alert rules use
the same pool. So sign-ins have a set of places, and look-ups of sessions, `/auth/options` and signing out another
(`places.go`): a quarter of the pool each, 8 at most (those for tagged browsers come on top, 2 at most). 64 sign-ins may wait for a place; the next gets `sign_in.busy` at
once, and who waits for 3 s gets it then. An attempt that has been counted may always wait, so that its count is settled. A
look-up without a place is 503. Of the look-ups' places a quarter, at least one, is kept for asking again about sessions that are remembered. Before that, an attempt waits for one of its own
address's places (IPv6: its /64), kept in memory: a quarter of the sign-ins' places for attempts with the cookie of a known
browser and as many for those without. So one client, refused or not, never has all the shared ones, and a known browser
gets in beside it, behind the same address too (`TestOneClientLeavesPlaces`).

A refused attempt counts nothing, so a client with many addresses could go on for ever without using one up. So a process
remembers for 5 s, or as long as the wait is if that is less, which counters let nothing pass, and answers 429 without a place.
Not longer, since a count can be cleared or taken back meanwhile. An attempt with a device cookie may be a known browser's, so
it is still looked up; but as anybody can make up a cookie, all such attempts that would be refused without theirs share a
quarter of the places (`TestManyAddressesLeavePlaces`).

**The tag** (`device.go`) keeps the owner of an account out of that crowd. The cookie is `value.tag.tag…`: a random value, and one tag for each of
the last four people who signed in on the browser, the last one first. It is sent anew at every sign-in, so its 180 days count from there. A tag is `HMAC(key, organisation ‖ SHA-256(value) ‖ e-mail)` cut to 16 bytes. The key is
`HMAC(KEK, "pulsus-dash device cookie v1")` (`secrets.Keyring.Derive`), so all servers have the same. New tags are made with the
primary KEK, and the extra ones still check. An attempt with a true tag passes by the queues above: it has places of its own for all its transactions, a quarter as many as
the sign-ins' share, and it waits for its turn (`inTurn`): from first to last one at a time for each person on each browser, and two for each person
(`TestTargetedAttackLeavesOwner`, `TestStolenCookieHasOnePlace`, `TestInsiderLeavesOthers`,
`TestSharedBrowserLeavesTheOther`). Its own counter is
remembered as the others are. The tag opens nothing: a browser that the database doesn't know is held to the counters of strangers.
A cookie without a tag, or a server without a KEK, goes the way of made-up ones. What is promised is in
[the operator's page](../operations/sign-in.md#limits). `TestPoolShare` blocks both in the database and
shows that other transactions go on.

## Sessions

| | |
|---|---|
| Cookie | `__Host-dash_session`: 32 random bytes; `Secure`, `HttpOnly`, `SameSite=Lax` (a link in an alert message opens signed in), host-only |
| Row | the SHA-256 of the id; never the id |
| Ends | after 3 days without use, 14 days at most, by signing out, disabling, or a new password |
| Second cookie | `__Host-dash_device`, 180 days: marks a browser the user has signed in on. It gives no access |

Every sign-in makes a new id and ends the session that the browser had. `auth_open_session` opens one only if the user is
active and the password still has the version that was checked. The locks put a disabling at the same moment wholly
before it or wholly after it.

A process keeps an answer for 2 s, and asks once for all who wait. A change made here holds here at once: the entries
are dropped, and an answer asked for before is not used. **The last answer goes on for up to 60 s only while the database was asked and didn't answer** (`memory.go`, the same for tokens): the question's 2 s count
from when it has its place, and one that got no place says nothing of the database, so it is 503. Else whoever sends enough made-up cookies could keep an ended session alive (`TestLateTurnKeepsNoSession`, `TestLateTurnKeepsNoToken`). Every node deletes what has run out once an hour
(`auth_prune`).

## Access tokens

A program sends `Authorization: Bearer pulsus_sa_…` (a service account's token) or `pulsus_pat_…` (a person's). [What an operator does](../operations/access-tokens.md), [what a program does](../api/access.md).

**The text** (`token.go`) is the prefix, 32 random bytes as 43 base62 characters, and the CRC-32 of all before as 6 more. A mistyped one is refused without a look-up. The database has its SHA-256 and
the last four characters. `auth.Secret` holds the hash alone and prints as `[token]`.

**The header** is read once (`readBearer`, `auth.ParseBearer`), for `crossOrigin` and for `session`. A public path reads none.

| `Authorization` | Is |
|---|---|
| One `Bearer` with a well-formed token, checksum included | that token, whether sign-in is on or off |
| Anything else that holds `pulsus_sa_` or `pulsus_pat_`, in any case, encoded as in `Basic` or for a URL, twice, or with its beginning mistyped | 401 `token.invalid` |
| More than 66,000 characters, all values together | 431 `authorization.too_long`, before anything is looked at |
| `Basic`, a `Bearer` with a JWT (three parts, `eyJ…`), another scheme | as if it weren't there: sign-in proxies add these |
| Another `Bearer`, or an empty one | as if it weren't there when the request has `Sec-Fetch-Site`, our session cookie or, for the live feed, `Origin`. Else 401 `token.invalid`: an empty variable in a script |
| None, but a whole token with its checksum in the query, a cookie or another header, and no such sign of a browser | 401 `token.invalid` |

**The check** (`Service.Token`):

1. The database says whose it is (`auth_lookup_token`), and by its own clock whether it has expired. The caller is the owner, with the lower of the two roles; the actor of writes also has `Token` and `TokenName`.
2. The answer holds for 2 s, and for 60 while the database doesn't answer ([as for sessions](#sessions)). A token that has ended is remembered too, with its reason. A change made here holds at once.
3. `X-Pulsus-User`, when it is sent, must be the owner's id, in upper or lower case: else 401 `user_changed`.
4. At most 20 requests of one token run at once on a node (429 `token.busy`). An open feed holds none of these places. It has its own, 10 for each token (429 `token.feeds`), so that one token can't take
   the 1,000 feeds of a node (`TestTokenFeedPlaces`).

**Who sends made-up ones** (`strangers`). First look-ups have places of their own, an eighth of the pool, 1 to 4, of which one address gets half. An unknown token is refused from memory for 5 s, 1,000 of them at most. An
address with 30 different unknown ones within a minute goes on one look-up at a time, 16 may wait for 3 s, and the rest gets 429 `token.throttled`. Asking again about a known token passes all that by, and has one place
more that first look-ups can't take (`TestTokenFlood`, `TestTokenStrangers`).

| Refusal | Status | `hint.reason` |
|---|---|---|
| Malformed, unknown, another organisation's | 401 | `token.invalid` |
| Ran out; revoked, or its owner disabled | 401 | `token.expired`; `token.revoked` |
| A route closed to tokens | 403 | `token.not_allowed` |
| Too many unknown ones; too many at once; too many feeds | 429, `Retry-After` | `token.throttled`; `token.busy`; `token.feeds` |
| No answer from the database, or no turn | 503, `Retry-After` | none |

All are JSON, for a page load too. Each 401 has `WWW-Authenticate: Bearer error="invalid_token"`.

**PulsusDB.** A query with a token takes a place in the tokens' lane first, half of `pulsusdb.tenant_concurrency` and at least one, then an ordinary one (`budget.go`). The metric types, which are fetched
once for everybody, don't count as the token's.

**Who did it.** Boards, annotations and acknowledgements name the owner. A rule's version stores `terraform (production)`, the account or person and the token. Versions of boards and rules have the source `api`, but
an import stays `import`. Each audit event has `token_id`; `service_account.create`, `service_account.update`, `token.create` and `token.revoke` have ids, roles and names, `service_account.update` the former one too. The `http` and `permission_denied`
records have `token_id`; `token_refused` comes at most once a minute for each address and reason, and the audit log counts [all of them](audit-log.md#refused-attempts). The scrubber masks what looks like a token in any record.

**A service account has no Personal area.** `core.Actor.Viewer` is nobody's id for it, and its transactions are bound to the viewer `shared`, which is no owner. A person's token sees that person's.

**What isn't recognised** is as if it weren't there: a secret without its prefix behind another scheme, a prefix encoded twice, base64 in another header, an empty `Authorization`, and a token in the query of a browser's request.
While sign-in is off that is the local principal, as for whoever sends nothing. `X-Pulsus-User` is what refuses it.

**Names** of accounts and tokens refuse what people's names refuse: characters that don't print, and a name in which nothing shows (Hangul fillers, the empty Braille pattern). `nameKey` makes an account's name comparable: without case, width, composition and extra blanks. The unique index and the look-up go by it, so a name
means one account or none.

**Making one** (`addToken`) needs every live node to have the capability `api_tokens_v1`: an older one ignores tokens. For a service account `admins` lets only a command or an able administrator without a token do it; for themselves
anybody may who is signed in. Both give their [own password](#the-own-password).

### Over the API

`gateway/tokens.go`. All are closed to tokens (`x-token: none`), answer 409 `sign_in.off` while sign-in is off, and are `no-store`. Bodies are read as strictly as a sign-in's, and a refusal repeats nothing of them.

| Route | Who | Body | Answers |
|---|---|---|---|
| `GET /api/dash/v1/service-accounts`, `?name=` | `user.manage` | — | `{"items": […]}`; with `name` the one that has it, or none. A name that no account can have, and any other parameter, is 400: a program mustn't take the whole list for what it looked for |
| `POST /api/dash/v1/service-accounts` | `user.manage` | `{"name", "role"}` | 201, the account, `ETag`, `Location` |
| `GET`, `PATCH /api/dash/v1/service-accounts/{id}` | `user.manage` | `{"name"?, "role"?, "active"?, "password"?}` with `If-Match` | 200, the account, `ETag` |
| `POST /api/dash/v1/service-accounts/{id}/tokens` | `user.manage` | `{"name", "role", "expiresInDays"?, "password"}` | 201 `{"token", "secret"}` |
| `GET /api/dash/v1/tokens` | `user.manage` | — | `{"items": […], "defaultDays", "maxDays"}`: everybody's |
| `DELETE /api/dash/v1/tokens/{id}` | `user.manage` | — | 204, also when it was revoked before |
| `GET`, `POST /api/dash/v1/me/tokens`; `DELETE /api/dash/v1/me/tokens/{id}` | whoever is signed in | as above | as above, for their own only: another's is 404 |

The refusals, and how a program goes on after each, are in [the API guide](../api/access.md#for-terraform-and-the-like).

- **The secret is in the one 201**, which has no `ETag`. A test looks for it in every log line, table and other answer.
- **An account is never deleted.** Disabled, it keeps its name, so `service_accounts.exists` brings it as `current`: a program that wants the name back enables it.
- An administrator sees whose tokens there are, their names, last use and address, and can end them. A person sees their own.
- Lists of everybody's look the caller up in the transaction that reads, as for the users.

## The switch

`install_state.sign_in_since`, null for off. Each process reads it at the start and then every second in the
background (`Watch`), so a change holds within 2 s and no request waits for it. When the database doesn't answer, it
keeps what it knew. `pulsus_app` can't write it.

**A process can't go on with an old value.** The middleware puts the caller's id into the context (`store.WithViewer`), the binding of each
transaction names it, and while the switch is on the database refuses the local principal (`PD401`, `core.ErrSignInOn`): 401 from the board
and data routes, 503 from the others, until the process has read the switch itself.

It also shuts out releases that know no sign-in: see [migration 48](database.md#schema-migration-48). A process
declares `sessions_v1` and `sign_in_v1` in its `members` row, and `trusted_proxies` when that key is set. `Service.Stats` adds to its
heartbeat the ids of its KEKs and when requests last came that point at a wrong proxy
([the members row](alerting-leader.md#members)).

### Turning it

`internal/auth/switch.go`, for the commands [`sign-in on` and `off`](../operations/sign-in.md#turning-it-on), which connect as the owner.
`SwitchPlan` reads what would happen and what is in the way (`Nodes.Faults`: refused; `Nodes.Warnings`: asked). `TurnOn` does all of the
following in one transaction, or nothing:

1. The locks: changes of users, the active administrators, the folder tree, the switch. The plan is made again under them.
2. `boards.Service.ShareLocalArea`: the local principal's Personal area becomes a folder in Shared, through `pulsus_share_area`
   ([migration 50](database.md#schema-migration-50)), and the rule links to its boards are computed anew. `shared_version` isn't touched: those boards
   were never private, so their versions and import records stay everybody's.
3. Every session is deleted, the switch set, and `sign_in.on` goes to the audit log, with the folder and the number of boards.

A request that began as the local principal's may still be under way. So the first write to its Personal area makes the area's root under the tree
lock and only while the switch is off: no root can appear after step 2 (`TestSignInOnRace`).

`TurnOff` deletes the sessions and clears the switch. A new database gets the switch from `bootstrap.sign_in` when it is seeded.

## Not built

OIDC and a second factor, which comes with it.
