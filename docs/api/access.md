# Access

Who may use the API, and how a script gets in. This is how it is today.

**In short:** a script sends an access token with every request. An administrator makes one, over the API ([below](#make-service-accounts-and-tokens)) or with a
[command](../operations/access-tokens.md) on the server. With sign-in on, everybody can also [make tokens of their own](#a-token-of-your-own).

## Which case is yours

Ask the server. This needs no token:

```sh
curl -sS "$PULSUSIX/auth/options"
```

```json
{"sign_in": true, "ready": true, "methods": ["password"]}
```

| `sign_in` | What it means for a script |
|---|---|
| `false` | Without a token **everybody who reaches the server is an administrator**, your script too. What it does stands under "Local user". With a token it does what the token may, under its own name |
| `true` | Every request needs a token or a session. Without one the answer is 401 with the reason `signed_out`. Only `/healthz`, `/startupz`, `/readyz` and the requests for signing in and out work without |

The person who runs the server can turn sign-in on at any time. **Scripts without a token stop then; those with one go on unchanged.** So use a token now, also where nothing asks for it.

## Use an access token

Ask an administrator for a **service account** for your script, with the [lowest role](#roles) that is enough, and a token of it.
They give you two things: the token, which begins with `pulsus_sa_`, and the id of the service account.

Put both into a file that only you can read, as the two headers that every request sends. `api` from [Start here](start-here.md) reads it:

```sh
umask 077                       # only you can read the files made from here on
read -rsp 'Token: ' TOKEN; echo
read -rp  'Id of the service account: ' ACCOUNT
printf 'Authorization: Bearer %s\nX-Pulsus-User: %s\n' "$TOKEN" "$ACCOUNT" > "$HEADERS"
unset TOKEN
```

Now ask who you are:

```sh
api "$PULSUSIX/api/dash/v1/bootstrap" | jq '{principal, permissions, token, default_tenant}'
```

```json
{"principal": {"id": "0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01", "name": "terraform", "email": "", "role": "editor"},
 "permissions": ["query.read", "board.read", "annotation.read", "alert.rule.read", "alert.ack", "alert.silence", "board.write"],
 "token": {"id": "0197c1f0-7c2a-7f10-9e55-0d9b6b1b2c02", "name": "production", "kind": "service_account", "expiresAt": "2027-03-28T09:00:00Z"},
 "default_tenant": "default"}
```

`role` and `permissions` are what the script may do now: the lower of the token's role and that of its service account.

- **`Authorization: Bearer …` is the only way in.** The server refuses a token that it finds in another form with 401: without the word `Bearer`, in `Basic`, in the query or in another header. It can't recognise every
  mistake, such as a token without its beginning. Where people don't sign in, such a request runs as the administrator, like one without a token: so
  **send `X-Pulsus-User` every time.** The server compares it with the token's owner. If something on the way takes `Authorization` out, the request is refused instead of
  running as somebody else ([why](../operations/access-tokens.md#what-a-proxy-and-an-older-release-can-do)).
- Cookies beside a token are ignored. So are `Origin` and `Sec-Fetch-Site`.
- A token runs out: `expiresAt` says when. Ask for a second one before, put it into the file, then have the first one revoked.

## What a token can't do

- Manage users, service accounts and tokens, or change a password.
- Star boards. A service account has no stars, no recent boards and **no Personal area**: Personal boards and saved queries don't exist for it (404). Save into Shared.
- More than its role. You can't limit a token to one board or one team.

The [list of all operations](reference.md) says for each whether a token may call it.

## Refusals

| Status | `hint.reason` | Meaning | What to do |
|---|---|---|---|
| 401 | `token.invalid` | The server doesn't know the token, or it isn't sent as `Authorization: Bearer …`. An empty variable in a script gives this too | Look at the file, then ask for a new token |
| 401 | `token.expired`, `token.revoked` | It ran out, or somebody ended it | Ask for a new one |
| 401 | `user_changed` | `X-Pulsus-User` isn't the id of the token's owner | Correct the id |
| 401 | `signed_out` | No token arrived | See whether a proxy takes `Authorization` out |
| 403 | `token.not_allowed` | No token may do this | |
| 403 | a permission such as `board.write` | The role doesn't allow it; `hint.request_access.role` names the one that does | Ask for a higher role |
| 429 | `token.busy` | More than 20 requests with this token at once | Wait for `Retry-After` seconds, and send fewer at once |
| 429 | `token.feeds` | 10 live feeds are open with this token on the server | Close one, or use another token |
| 429 | `token.throttled` | Too many unknown tokens came from your address | Wait for `Retry-After` seconds |
| 431 | `authorization.too_long` | `Authorization` has more than 66,000 characters | Look at the file |
| 503 | none | The server can't check the token now | Wait for `Retry-After` seconds, or a few |

**Try again after 429 and 503, never after 401:** the same token gets the same answer. Each 401 has the header `WWW-Authenticate: Bearer error="invalid_token"`.

## Keep the token safe

- **Never on a command line**, such as `curl -H "Authorization: …"`: everybody on the machine can see the arguments of running programs, and your
  shell keeps them in its history. The examples have `curl` read the header from a file.
- **Never in a script**, a repository or a build's log. Don't use `set -x` near it.
- When nobody is there to type, make the file from the secret store of your build system:

  ```sh hand
  umask 077
  HEADERS=$(mktemp)
  trap 'rm -f "$HEADERS"' EXIT
  { printf 'Authorization: Bearer '; cat /run/secrets/pulsusix-token; printf '\nX-Pulsus-User: %s\n' "$PULSUSIX_ACCOUNT"; } > "$HEADERS"
  ```

- If it may have leaked, say so at once: [it can be ended within 2 seconds](../operations/access-tokens.md#when-one-leaks).

## Roles

Each role may do what the one before it may, and more:

| Role | May |
|---|---|
| `viewer` | Read boards, annotations, alert rules, alerts, incidents and shared saved queries; run queries; a person also keeps [saved queries of their own](saved-queries.md) |
| `responder` | Also acknowledge and silence alerts, and acknowledge and resolve incidents |
| `editor` | Also create, change, move and delete boards, folders, shared saved queries, annotations and alert rules; read contact points, message templates and the notification policy |
| `admin` | Also change contact points, templates and the notification policy, what is masked in messages, how long history is kept; test sends; read the [audit log](audit-log.md). A person also manages users |

| Your script | Role |
|---|---|
| Reports from metrics or logs, a list of what fires | `viewer` |
| Acknowledges alerts from another tool, silences alerts during planned work | `responder` |
| Marks deployments, keeps boards or rules | `editor` |
| Sets up contact points | `admin` |

The role of each operation is in [the list of all operations](reference.md). A call that your role doesn't allow changes nothing:

```json
{"error": {"code": "forbidden", "message": "this needs the role Editor",
           "hint": {"reason": "board.write", "request_access": {"role": "editor"}}}}
```

## Sign in from a script

**Only if you can't get a token.** A program can also sign in as a user does, with an e-mail and a password. Then it has to keep a password, and
sign in and out at each run. An administrator adds a user for it [on the Users page](../user/users.md); sign in once in the browser and choose the final
password, since a script can't go on with a temporary one. Never use a person's account.

Signing in gives a cookie, which `curl` keeps in a file:

```sh
umask 077                       # only you can read the files made from here on
JAR=$(mktemp)
read -rp  'E-mail: '   EMAIL
read -rsp 'Password: ' PASSWORD; echo
export EMAIL
printf '%s' "$PASSWORD" | jq -Rs '{email: env.EMAIL, password: .}' |
  curl -sS --fail-with-body -c "$JAR" -H 'Content-Type: application/json' --data-binary @- "$PULSUSIX/auth/password"
unset PASSWORD
```

```json
{"user_id": "01a2b6d4-3d35-7c43-9b0e-0f3b0a6b2f11"}
```

From now on `-b "$JAR"` sends the session. Send it instead of the file with the headers, not beside it:

```sh
curl -sS --fail-with-body -b "$JAR" "$PULSUSIX/api/dash/v1/version"
```

### Make service accounts and tokens

An administrator who is signed in can do this, with sign-in on. **No access token can**, whatever its role: whoever stole one could make more. So a job that runs by itself uses tokens, and a person makes them.
The examples go on with the session from above:

```sh
me() { curl -sS --fail-with-body -b "$JAR" -H 'Content-Type: application/json' "$@"; }

ACCOUNT=$(me "$PULSUSIX/api/dash/v1/service-accounts" --data-binary '{"name": "nightly report", "role": "viewer"}' | jq -r .id)
```

Find it again by its name, or read it by its id. Case makes no difference in a name:

```sh
me -G "$PULSUSIX/api/dash/v1/service-accounts" --data-urlencode 'name=Nightly report'
me "$PULSUSIX/api/dash/v1/service-accounts/$ACCOUNT"
```

```json
{"items": [{"id": "0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01", "name": "nightly report", "role": "viewer", "active": true, "createdAt": "2026-12-28T12:00:00Z", "etag": "1"}]}
{"id": "0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01", "name": "nightly report", "role": "viewer", "active": true, "createdAt": "2026-12-28T12:00:00Z", "etag": "1"}
```

**A token needs your password once more**, though you are signed in: a stolen session must not become a token that lives for months. The answer has the token as `secret`, this once.
This writes it straight into a file with the two headers, for the program:

```sh
read -rsp 'Your password: ' PASSWORD; echo
printf '%s' "$PASSWORD" | jq -Rs '{name: "production", role: "viewer", expiresInDays: 30, password: .}' |
  me "$PULSUSIX/api/dash/v1/service-accounts/$ACCOUNT/tokens" --data-binary @- |
  jq -r '"Authorization: Bearer \(.secret)\nX-Pulsus-User: \(.token.owner.id)"' > report.headers
unset PASSWORD
curl -sS --fail-with-body -H @report.headers "$PULSUSIX/api/dash/v1/bootstrap" | jq .principal
```

```json
{"id": "0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01", "name": "nightly report", "email": "", "role": "viewer"}
```

- `expiresInDays` is 90 when it is missing, and 366 at most. The list of tokens says both numbers, as `defaultDays` and `maxDays`.
- `role` is the most the token may do, and never above the account's. `effectiveRole` is what it may do now.

See everybody's tokens, and end one:

```sh
TOKEN_ID=$(me "$PULSUSIX/api/dash/v1/tokens" | jq -r --arg a "$ACCOUNT" '.items[] | select(.owner.id == $a and .state == "live") | .id')
me "$PULSUSIX/api/dash/v1/tokens" | jq --arg id "$TOKEN_ID" '.items[] | select(.id == $id)'
me -X DELETE "$PULSUSIX/api/dash/v1/tokens/$TOKEN_ID"
```

```json
{"id": "0197c1f0-8a00-7b11-9c3d-0f3b0a6b2f11", "name": "production", "owner": {"kind": "service_account", "id": "0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01", "name": "nightly report"},
 "role": "viewer", "effectiveRole": "viewer", "last4": "x7Qf", "createdAt": "2026-12-28T12:00:00Z",
 "createdBy": {"kind": "user", "id": "01a2b6d4-3d35-7c43-9b0e-0f3b0a6b2f11", "name": "Ada Okafor"}, "expiresAt": "2027-01-27T12:00:00Z",
 "lastUsedAt": "2026-12-28T12:00:01Z", "lastUsedIp": "192.0.2.10", "state": "live"}
```

Revoking holds within 2 seconds and for good, and doing it twice is no error. The secret is in no list: if it is lost, make another token and revoke this one.

**Change an account** with its `etag` in `If-Match`. Only what you send changes. `"active": false` ends all its tokens for good:

```sh
ETAG=$(me "$PULSUSIX/api/dash/v1/service-accounts/$ACCOUNT" | jq -r .etag)
me -X PATCH "$PULSUSIX/api/dash/v1/service-accounts/$ACCOUNT" -H "If-Match: \"$ETAG\"" --data-binary '{"active": false}' | jq '{active}'
```

```json
{"active": false}
```

#### For Terraform and the like

| The tool wants to | Do |
|---|---|
| Create | `POST`. The answer has `id` and `etag`; `Location` is its address |
| Read | `GET` by id. 404: it never was there |
| Find it by name (import) | `GET …?name=`: one item or none. 400 for a name that no account can have, and for any other parameter |
| Update | `PATCH` with `If-Match` |
| Delete | **There is no deletion.** So a destroy disables: `PATCH` with `{"active": false}`. The account stays, so that boards and the audit log keep its name, and **the name stays taken** |
| Create it again after that | `POST` answers 409 `service_accounts.exists`, with the disabled account as `current`. Enable that one: `PATCH` its `id` with its `etag` and `{"active": true}`, and the role you want. Its old tokens stay ended |
| A token | It can't be changed: make a second one, then revoke the first. After a request without an answer look in the list for its name, revoke that one and make another: its secret is lost |

| Status | `hint.reason`, or the key in `fields` | Meaning |
|---|---|---|
| 400 | `service_accounts.name`, `service_accounts.role`; `tokens.name`, `tokens.role`, `tokens.expiry` | At the field that `pointer` names. `tokens.role` is also a role above the owner's |
| 400 | `password.required`, `password.wrong` | Your own password is missing or wrong. **Three wrong ones hold back your next tries for 15 minutes, as at signing in.** Don't repeat it |
| 401 | `signed_out` | Your session has ended, or your password was changed meanwhile |
| 403 | `token.not_allowed` | You sent an access token |
| 404 | none | No such account or token |
| 409 | `service_accounts.exists`, `service_accounts.changed` | The name is taken; or somebody changed the account since you read it. `current` in the answer is whose name it is, or how it is now |
| 409 | `service_accounts.disabled` | A disabled account gets no token |
| 409 | `service_accounts.many`, `tokens.many` | 100 active accounts, or 10 live tokens of one owner |
| 409 | `tokens.nodes` | A server of an older release still runs. Try again after the update |
| 409 | `sign_in.off` | Nobody has to sign in, so tokens are made by [command](../operations/access-tokens.md) only |
| 428 | none | `If-Match` is missing |
| 429 | `sign_in.throttled` | Too many wrong passwords. Wait for `Retry-After` seconds |

**A `PATCH` needs your password too, as `password`, when a live token of the account may do more by it:** with a higher role. The same goes for whatever gives [people](../user/users.md#when-it-asks-for-your-password)
access or more of it, or takes an administrator's away: adding or enabling somebody, a higher role, a new password.

### A token of your own

A program that acts for you, such as an assistant that opens your boards, takes a token of yours. It begins with `pulsus_pat_`, does what your role allows and no more than its own, and **sees your Personal boards and saved queries**. Even with
the role `viewer` it can change and delete those saved queries, as you can.
Everybody who is signed in can make one:

```sh
read -rsp 'Your password: ' PASSWORD; echo
MINE=$(printf '%s' "$PASSWORD" | jq -Rs '{name: "laptop", role: "viewer", password: .}' |
  me "$PULSUSIX/api/dash/v1/me/tokens" --data-binary @- | jq -r .token.id)      # a program would keep .secret
unset PASSWORD
me "$PULSUSIX/api/dash/v1/me/tokens" | jq '{defaultDays, maxDays, items: [.items[] | {name, state, expiresAt}]}'
me -X DELETE "$PULSUSIX/api/dash/v1/me/tokens/$MINE"
```

```json
{"defaultDays": 90, "maxDays": 366, "items": [{"name": "laptop", "state": "live", "expiresAt": "2027-03-28T12:00:00Z"}]}
```

- You see and end your own only. Administrators see that it exists, with its name and last use, and can end it; nobody can see the secret.
- Your own new password leaves your tokens; end them there if somebody knew the old one. A new password from an administrator ends them, and so does disabling you.

### Sign out

**At the end, always.** Otherwise the session stays open for days, and the file opens it:

```sh
curl -sS --fail-with-body -b "$JAR" -X POST "$PULSUSIX/auth/logout"
rm -f "$JAR"
```

In a script, put these two lines into `trap '…' EXIT` right after `JAR=$(mktemp)`, so that they also run after an error.

What to know about a session:

- It ends after 3 days without use, and after 14 days in any case. Then the answer is 401: sign in again.
- There is no request that makes it longer.
- **The address must be `https://`.** The cookie is marked for that, and `curl` doesn't send it over plain `http`, except to your own machine.
- `POST /auth/logout` with `{"everywhere": true}` ends all sessions of the user.
- A script needn't send `Origin` or `Sec-Fetch-Site`. These come from browsers: a change with one that names
  another site is refused with 403 and the reason `cross_origin`. If you get that from a script, take the header out.

### The password

- **Never on a command line**, as with a token. The example above passes it through a pipe.
- **Never in a script**, a repository or a build's log. Don't use `set -x` near it.
- When nobody is there to type, read it from a file that only the job's user can read, or from the secret store of your build system:

  ```sh hand
  EMAIL=nightly-report@example.org
  PASSWORD=$(cat /run/secrets/pulsusix-password)
  ```

- The cookie file is worth as much as the password while the session is open. Don't copy it.

### When signing in fails

| Status | `hint.reason` | Meaning |
|---|---|---|
| 401 | `sign_in.failed` | The e-mail or the password is wrong, or the user is disabled. The answer doesn't say which |
| 403 | `password.change_required` | The password is a temporary one: choose the final one in the browser first |
| 409 | `sign_in.off` | Nobody signs in on this server. Leave the step out |
| 429 | `sign_in.throttled` | Too many failed tries. Wait for `Retry-After` seconds |
| 503 | `sign_in.busy` | Too many people are signing in. Wait for `Retry-After` seconds |
| 503 | `sign_in.trusted_proxies` | The server isn't set up for signing in: tell whoever runs it |

**Don't repeat a failed sign-in in a loop.** After 3 failures for one account from one address nothing more is
accepted for the two for 15 minutes, not even the right password. Tries meanwhile don't make it longer. While three are still being looked at, one more gets 429 with a `Retry-After` of 1. After 30 failures in 15 minutes, for any accounts, the address is
shut out until the 15 minutes are over, and that can hit other people behind the same address.

### What ends a session early

| What happens | What it does to the script |
|---|---|
| The user's password is changed, by the user or an administrator | **All sessions of the user end.** The script gets 401 and needs the new password |
| The user is disabled | All sessions end, and signing in fails |
| The user gets another role | The session stays, and the new role holds within 2 seconds |
| Sign-in is turned off and on again | All sessions end |

To change the password of a script's user: change it in the browser, put the new one into the
secret store, then run the script again.
