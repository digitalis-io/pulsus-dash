# Access tokens for programs

Terraform, a deployment job or a script calls the API with an access token (#60). This page is for whoever runs the server: making
tokens, keeping them safe, replacing them, and what to do when one leaks. How a program uses its token is in
[the API guide](../api/access.md), and how the server checks it in [the authentication page](../server/authentication.md#access-tokens).

## In short

```console
$ pulsus-dash service-accounts add --config pulsus.yaml --name terraform --role admin
added terraform (admin), id 0197c1f0-…
$ pulsus-dash tokens add --config pulsus.yaml --service-account terraform --name production --role admin --expires-in 90d
pulsus_sa_…
Shown this once. Valid until 28 March 2027. Send X-Pulsus-User: 0197c1f0-…
```

- **A token belongs to a service account**: a program's own identity, with a name and a role. It belongs to no person, so nothing stops when
  somebody leaves. It can't sign in.
- **A token is checked whether [sign-in](sign-in.md) is on or off.** It acts with its service account's role, never as the local administrator. So
  you can give your programs tokens today, and they go on unchanged on the day you turn sign-in on. `sign-in on` and `sign-in status` count the
  live tokens; programs without one stop then.
- **The token itself is the only line on standard output**, so you can pipe it into a store of secrets. The rest goes to standard error.
  It is shown this once: the database has only its hash. Lost, it is replaced by another.
- `X-Pulsus-User` is the service account's id. [Every program should send it](#what-a-proxy-and-an-older-release-can-do) beside the token.

## Which role

What a token may do is **the lower of two roles**: its own, and the one its service account has now. Without `--role` a token is a `viewer`.

| Program | Service account | Token |
|---|---|---|
| `terraform plan`, reports, anything that only reads | `viewer`, or the role of `apply` | `viewer` |
| `terraform apply` of boards and alert rules | `editor` | `editor` |
| `terraform apply` of contact points, the notification policy, retention | `admin` | `admin` |
| Marks deployments, pauses rules for maintenance | `editor` | `editor` |
| Acknowledges alerts from a chat | `responder` | `responder` |

Make one service account for each use. Then the audit log and the authors of boards say which program it was, and you can stop one without the others.

**No token, whatever its role,** manages users, service accounts or tokens, changes a password, stars boards or makes a token. A service account has no
Personal area: it sees what is in Shared, and saves there.

## The commands

They use `postgres.owner_url_ref`, like [the commands for users](sign-in.md#the-commands). One run on any host serves every node, and no server need run.

| Command | What it does |
|---|---|
| `service-accounts add --name … --role …` | Adds one. Names are unique, whatever their case, and have no characters that don't show. At most 100 active ones |
| `service-accounts list` | Name, role, state, live tokens, last use, id |
| `service-accounts set-role --name … --role …` | Gives another role. Its tokens follow within 2 seconds, up to their own role |
| `service-accounts disable --name …` | Ends all its tokens for good, within 2 seconds. Boards and the audit log keep its name |
| `service-accounts enable --name …` | Lets it have tokens again. The old ones stay ended |
| `tokens add --service-account … --name …` | Makes a token. `--role` is `viewer` and `--expires-in` 90 days (`90d`) unless you say otherwise. **At most 366 days, and 10 live ones for each service account** |
| `tokens list` | Everybody's: owner, name, the last 4 characters, its role and what it may do now, state, end, last use with address, id. Ended ones stay for 90 days |
| `tokens revoke --id …` | Ends one for good, within 2 seconds |

- Call a token after the place where it is used: "production", "laptop of the on-call".
- **It refuses to make a token while a node of an older release runs**, and names it. That release doesn't check tokens.

## In the pages and over the API

With sign-in on, an administrator can do all this without access to the server: in **Admin**, **Manage users**, under [**Service accounts** and **All tokens**](../user/users.md#service-accounts), or [over the API](../api/access.md#make-service-accounts-and-tokens). Each new token asks for their own password again. While sign-in is off there are only the commands:
everybody who reaches the server is an administrator then, and could make a token for the day it is turned on.

**People's own tokens** are made there only, by the person: with [**Access tokens…** in the user menu](../user/account.md#access-tokens-of-your-own) or [over the API](../api/access.md#a-token-of-your-own), for a program that acts for them. It has their role at most, and sees their Personal boards. `tokens list` shows them as
"(person)", and an administrator can revoke them. There is no command that makes one: it would open that person's boards.

## Keeping a token safe

- **Pipe it** straight into where it belongs:

  ```bash
  pulsus-dash tokens add --config pulsus.yaml --service-account terraform --name production --role editor | your-secret-store put pulsusix/terraform
  ```

  If the store's command has ended before the token is written, the token is revoked and `tokens add` says so. If it took the token and failed afterwards, revoke it yourself: `tokens list` has it.
  Without any output (`>/dev/null`) no token is made.

  Or write it into a file that only you can read: `umask 077; pulsus-dash tokens add … > token`.
- **Never as an argument** (`--header "Authorization: …"`): everybody on the machine sees the arguments of running programs. [The API guide](../api/start-here.md)
  shows how `curl` reads it from a file.
- Never in a repository, a script or a build's log. Scanners for secrets can look for `pulsus_(sa|pat)_[0-9A-Za-z]{49}`.
- The server writes no token into its log, the audit log or an error. Don't have your proxy log `Authorization`.

## Replacing one without a gap

1. `tokens add` a second one for the same service account.
2. Give it to the program.
3. Look at `tokens list` until "last used" of the first stands still. It moves every 5 minutes at most.
4. `tokens revoke` the first.

From 14 days before a token ends, each node logs `token_expiring` with the `token_id` once a day when it is used. Watch for it.

## When one leaks

1. `pulsus-dash tokens list`: the last 4 characters tell which it is. Then `tokens revoke --id …`. Within 2 seconds no node takes it any more.
2. If you don't know which, `service-accounts disable --name …` ends all of that program.
3. "Last used" and "from" say when and from where it was used last. What it changed is in the audit log (`audit_events`, by `token_id`), and each request in the server's log (`msg=http`, by `token_id`).
4. Make a new token for the program.

**When a person's password may have been known to somebody else**, their own tokens end with the new password. Tokens that they made for service accounts go on. `users set-password` lists those,
each with the command that revokes it, and after a new temporary password the page lists them, each with **Revoke…** (over the API they are `madeTokens` in its answer).

## What ends a token

| What happens | The token |
|---|---|
| It is revoked, or its service account or person is disabled | Ends within 2 seconds, for good |
| An administrator gives the person a new password | Their own end. Their own new password leaves them |
| It runs out | Ends |
| The service account gets a lower role | Goes on with the lower role within 2 seconds |
| Sign-in is turned on or off; whoever made it leaves | Nothing |
| The database is away | Goes on for up to 60 seconds after it was last confirmed, then 503 until the database is back. Only then can a revocation take longer than 2 seconds |

## What a proxy and an older release can do

**Have every program send `X-Pulsus-User` with its service account's id.** `tokens add` prints it, and the server compares it with the token's owner.
The reason is what happens while sign-in is off if the token gets lost on the way:

| | With `X-Pulsus-User` | Without it, sign-in off |
|---|---|---|
| A proxy strips `Authorization` | 401, nothing happens | **The request is the local administrator's**, like everybody's |
| A node of an older release answers | 401, nothing happens | The same |

The server can't tell by itself, since a request without a token is an ordinary one. With sign-in on both are 401. So tell your proxy to pass on `Authorization`.

**A sign-in proxy that adds an `Authorization` of its own** to what browsers send goes on working: `Basic`, a JWT, or an opaque `Bearer` beside a browser's
`Sec-Fetch-Site` or session. Two things to know:

- It must not replace the token of a program. Let the paths or addresses of your programs pass by it.
- **Over plain `http`, on another address than `localhost`, browsers send no `Sec-Fetch-Site`.** A proxy that adds an opaque `Bearer` there has to stop, or every page gets 401
  `token.invalid`. The log names it: `token_refused` with the reason `bearer.unknown`. A `Bearer` without a browser is refused because an empty variable in a script
  must not become the local administrator.

## Limits

| What | Limit | Answer |
|---|---|---|
| Requests of one token at the same time, for each node | 20 | 429 `token.busy` |
| Live feeds open with one token, for each node | 10 | 429 `token.feeds` |
| Queries of all tokens together, for each tenant and node | half of `pulsusdb.tenant_concurrency` | 429, as for everybody |
| Unknown tokens from one address (IPv6: its /64) | 30 different ones in a minute; after that one at a time | 429 `token.throttled`, when that takes over 3 seconds |

So neither a program in a loop nor somebody who guesses keeps people from their boards. An open live feed doesn't count as a request; it has its own limit.

## In the log and the metrics

| What | Where |
|---|---|
| Each request with a known token | `msg=http` has its `token_id` |
| A refused one | `token_refused` with `reason`, `address` and, when it is known, `token_id`; at most once a minute for each address and reason. [The audit log](audit-log.md#refused-attempts) counts all of them |
| Something that the role or the token doesn't allow | `permission_denied` with `token_id`; the permission `x-token` is a route closed to tokens |
| All of them | `dash_token_requests_total{result}`: `ok`, or the reason |

| `reason` | Meaning |
|---|---|
| `token.invalid` | Well-formed, but nobody has it |
| `token.malformed` | One of our tokens in a wrong form: no `Bearer`, in `Basic`, mistyped, two headers |
| `token.misplaced` | A token in the query or in another header |
| `bearer.unknown` | A `Bearer` that is no token of ours, or empty, and no sign of a browser |
| `token.expired`, `token.revoked`, `token.throttled`, `token.busy`, `token.feeds` | As they say |
| `user_changed` | `X-Pulsus-User` names somebody other than the token's owner |
| `authorization.too_long` | More than 66,000 characters: refused with 431 without looking at them |
| `unavailable` | The database didn't answer, or so many asked at once that this request got no turn. 503 |

## Going back a release

The release before (schema 50) serves this schema, but ignores tokens: programs get 401 there, or are the local administrator if sign-in is off and they send no `X-Pulsus-User`.
The tokens stay in the database and work again with this release. What that release disables, or gives a temporary password, loses its tokens all the same;
only its `users set-password` doesn't end them.

## Designs

[ADR-0093](../../designs/adr/0093-access-tokens-for-programs.md); [T06](../../designs/technical/T06-bff-architecture.md) §4.11;
[T11](../../designs/technical/T11-postgres-schema.md) §4.2; [T18](../../designs/technical/T18-security.md) §4.1, §4.8.
