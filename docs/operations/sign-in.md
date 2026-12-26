# Sign-in for operators

The server can keep its own users with passwords (#60). This page is for whoever runs the server: adding users, what the
proxies in front must do, and getting back in. How it works inside is in
[the authentication page](../server/authentication.md).

**In this release sign-in is off and there is no command to turn it on.** Everyone who reaches the server is the local
administrator, so keep restricting who can reach it at the proxy or the network. You can add users already, and you
should set `server.trusted_proxies`, so that nothing is missing on the day sign-in is turned on.

## The commands

They use `postgres.owner_url_ref`, like `migrate`, and one run on any host serves every node. They need the schema of
this release.

```bash
pulsus-dash users add --config pulsus.yaml --email ada@example.org --name "Ada Okafor" --role admin
pulsus-dash users set-password --config pulsus.yaml --email ada@example.org
pulsus-dash users set-role --config pulsus.yaml --email ada@example.org --role editor
pulsus-dash users list --config pulsus.yaml
pulsus-dash sign-in status --config pulsus.yaml
```

| Command | What it does |
|---|---|
| `users add` | Adds an active user with a password of their own. The roles are `viewer`, `responder`, `editor` and `admin` |
| `users set-password` | Sets a new password, ends the user's sessions, and forgets every failed attempt on the account. **It is the way back in** when nobody can sign in |
| `users set-role` | Gives another role. It holds on every node within 2 seconds |
| `users list` | E-mail, name, role, state, whether the password is the user's own, and the last sign-in |
| `sign-in status` | Whether sign-in is on, how many administrators could sign in, and the live nodes where nobody could. It changes nothing |

- **The password is asked for twice, without showing it.** In a script, give it as the first line of standard input with
  `--password-stdin`. It is never an argument, since arguments show in the process list and the shell's history. Without a
  terminal and without that flag the command refuses.
- **There is no default password** and no user after an installation.
- The e-mail is only the name to sign in with. Nothing is sent to it. Upper and lower case are the same.
- The last active administrator with a password of their own can't be given another role.
- Each change is in the audit log, by the name of the account that ran the command, without the password or the e-mail.

A password has 12 to 128 characters. It is refused when it holds the person's name, the name in the e-mail or the
product's name, repeats itself, or is mostly a sequence such as `abcd` or `qwerty`. There is no rule about digits or
signs, and it never runs out.

## `server.trusted_proxies`

Guessing is slowed down by the client's address, so every node must be able to tell clients apart. Set the key on every
node, in the file or as `PULSUS_DASH_SERVER_TRUSTED_PROXIES`:

| Your setup | Value |
|---|---|
| Clients reach the server directly | `[]` (an empty variable) |
| A proxy or load balancer is in front | its addresses as CIDRs, for example `[10.0.4.0/24]` |

- **Without the key nobody can sign in on that node** (`sign_in.trusted_proxies`), and the log says so at the start.
  Behind a proxy that the server doesn't know, all clients would share the proxy's address, and one stranger could
  keep everybody out.
- The server believes `X-Forwarded-For` only from these addresses, and takes the last entry that isn't one of them. The
  proxy must add the client's address to the header, as proxies do by default.
- List only proxies. Whoever connects from a listed address can claim to be anyone.
- `sign-in status` names the live nodes that lack the key.

## What the proxy must do

- **Use HTTPS in front.** The cookies are marked `Secure`; over plain `http` a browser doesn't keep them, `localhost`
  excepted.
- **Keep `Host`** when it speaks plain `http` to the server. The server refuses writes that come from another site's
  page, and in browsers that don't send `Sec-Fetch-Site` it compares `Origin` with `Host`. This holds already
  now, while sign-in is off. The answer is 403 with the reason `cross_origin`.
- Don't log cookies.

## Limits

| What | Failures without a wait | Then |
|---|---|---|
| One account from one address | 5 | 1 s, doubling up to 5 min; forgotten 15 min after the last failure |
| One address (IPv6: its /64) | 30 in 15 min | nothing more until the 15 min are over |
| One account from browsers it isn't known on | 100 in an hour | nothing more until the hour is over |
| A browser the user has signed in on in the last 180 days | 10 | 1 s, doubling up to 5 min; the three others don't apply |

They hold for all nodes together. A user who is kept out can use a browser they have signed in on before, or you run
`users set-password`.

A node checks at most two passwords at once, with 32 MiB each, one of the places being for known browsers. When too many
wait, the answer is 503 with `Retry-After`.

`dash_sign_ins_total{result}` counts the outcomes: `ok`, `failed`, `throttled`, `busy`, `change_required`, `weak` and
`error`. The log line `sign_in_refused` holds the reason and the address, and never what was typed.

## When the database is away

Who was signed in goes on for up to 60 seconds, for example during a failover. After that the server answers 503 until
the database is back. Nobody is signed out by it.

## Rolling back

While sign-in is off, the release before (schema 47) runs on this schema as it did. **Once sign-in is on, it can't:** it
knows no users, so the database gives it no transaction (`PD401`), it answers 503, and it can't hold the alerting
lease.
