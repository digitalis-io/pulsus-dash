# Access

Who may use the API, and how a script gets in. This is how it is today.

## Which case is yours

Ask the server. This needs no session:

```sh
curl -sS "$PULSUSIX/auth/options"
```

```json
{"sign_in": true, "ready": true, "methods": ["password"]}
```

| `sign_in` | What it means for a script |
|---|---|
| `false` | **Everybody who reaches the server is an administrator**, your script too. Nothing to send. What it does stands under "Local user". Whoever runs the server has to limit who can reach it |
| `true` | Every request needs a session. Without one the answer is 401 with the reason `signed_out`. Only `/healthz`, `/startupz`, `/readyz` and the requests for signing in and out work without |

The person who runs the server can turn sign-in on at any time. Scripts that don't sign in stop then.

## There are no access tokens yet

There are no tokens, no API keys and no service accounts. A program can only sign in as a user does, with an e-mail and a password. So:

- **Give each script a user of its own**, with the [lowest role](#roles) that is enough. Never use a person's
  account: its password would be in more places, changing it would stop the script, and the script's changes
  would stand under that person's name.
- The script has to keep a password. Keep it [where other secrets are](#keep-the-password-safe).
- You can't limit a user to one board, one team or reading one kind of data. Only the role counts.
- Each run signs in and signs out.

An administrator adds the user [on the Users page](../user/users.md) and gets a temporary password.
Sign in with it once in the browser and choose the final one: a script can't go on with a temporary
password. Whoever runs the server can also use the
[command `users add`](../operations/sign-in.md#the-commands), which sets the final password at once.

## Sign in from a script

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

From now on `-b "$JAR"` sends the session, as `api` from [Start here](start-here.md) does:

```sh
api "$PULSUSIX/api/dash/v1/version"
```

**Sign out at the end.** Otherwise the session stays open for days, and the file opens it:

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

## Keep the password safe

- **Never on a command line**, such as `curl -d '{"password": …}'` or `--password=…`: everybody on the machine can see the
  arguments of running programs, and your shell keeps them in its history. The example above passes it through a pipe.
- **Never in a script**, a repository or a build's log. Don't use `set -x` near it.
- When nobody is there to type, read it from a file that only the job's user can read, or from the secret store of your build system:

  ```sh hand
  EMAIL=nightly-report@example.org
  PASSWORD=$(cat /run/secrets/pulsusix-password)
  ```

- The cookie file is worth as much as the password while the session is open. Don't copy it.

## When signing in fails

| Status | `hint.reason` | Meaning |
|---|---|---|
| 401 | `sign_in.failed` | The e-mail or the password is wrong, or the user is disabled. The answer doesn't say which |
| 403 | `password.change_required` | The password is a temporary one: choose the final one in the browser first |
| 409 | `sign_in.off` | Nobody signs in on this server. Leave the step out |
| 429 | `sign_in.throttled` | Too many failed tries. Wait for `Retry-After` seconds |
| 503 | `sign_in.busy` | Too many people are signing in. Wait for `Retry-After` seconds |
| 503 | `sign_in.trusted_proxies` | The server isn't set up for signing in: tell whoever runs it |

**Don't repeat a failed sign-in in a loop.** After 5 failures for one account from one address each further try has to
wait, longer each time, up to 5 minutes. After 30 failures in 15 minutes, for any accounts, the address is
shut out until the 15 minutes are over, and that can hit other people behind the same address.

## What ends a session early

| What happens | What it does to the script |
|---|---|
| The user's password is changed, by the user or an administrator | **All sessions of the user end.** The script gets 401 and needs the new password |
| The user is disabled | All sessions end, and signing in fails |
| The user gets another role | The session stays, and the new role holds within 2 seconds |
| Sign-in is turned off and on again | All sessions end |

To change the password of a script's user: change it in the browser, put the new one into the
secret store, then run the script again.

## Roles

Each role may do what the one before it may, and more:

| Role | May |
|---|---|
| `viewer` | Read boards, annotations, alert rules, alerts and incidents; run queries |
| `responder` | Also acknowledge alerts, and acknowledge and resolve incidents |
| `editor` | Also create, change, move and delete boards, folders, annotations and alert rules; read contact points, message templates and the notification policy |
| `admin` | Also change contact points, templates and the notification policy, what is masked in messages, how long history is kept; test sends; manage users |

| Your script | Role |
|---|---|
| Reports from metrics or logs, a list of what fires | `viewer` |
| Acknowledges alerts from another tool | `responder` |
| Marks deployments, keeps boards or rules, pauses rules for maintenance | `editor` |
| Sets up contact points or users | `admin` |

The role of each operation is in [the list of all operations](reference.md). A call that your role doesn't allow changes nothing:

```json
{"error": {"code": "forbidden", "message": "this needs the role Editor",
           "hint": {"reason": "board.write", "request_access": {"role": "editor"}}}}
```

Boards in somebody's Personal area are visible to nobody else, administrators included. For a script they don't exist (404).
Put what a script needs into Shared.
