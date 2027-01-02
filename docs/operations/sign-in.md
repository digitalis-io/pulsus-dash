# Sign-in for operators

The server keeps its own users with passwords (#60). This page is for whoever runs the server: turning sign-in on and off,
adding users, what the proxies in front must do, and getting back in. How it works inside is in
[the authentication page](../server/authentication.md).

**Whether people have to sign in is one switch in the database**, for all nodes together.

| Installation | Sign-in |
|---|---|
| One that exists, whatever its release | **Off, and it stays off** until you run `sign-in on`. No update changes it |
| A new one, from this release on | On from the start, unless `bootstrap.sign_in: false` is set for the first `migrate` |

While it is off, everyone who reaches the server is the local administrator: restrict who can reach it at the proxy or the
network. `serve` warns at every start (`sign_in_off`).

## Turning it on

1. **Update every node** to this release, and run `migrate`.
2. **Set two things on every node**, and restart: [`server.trusted_proxies`](#servertrusted_proxies), and the same
   [key-encryption key](secrets-kek.md) (`kek.provider: file`, `kek.key_ref`). To make one: `openssl rand -base64 32`.
3. **Check [the proxy](#what-the-proxy-must-do):** HTTPS, `Host` and `X-Forwarded-For`.
4. **Add an administrator** with a password of their own, and whom else you like. Everybody else can be added afterwards,
   [on the Users page](../user/users.md).
5. **Give your programs [access tokens](access-tokens.md).** They work while sign-in is off too, and go on unchanged on the day. Those without one stop.
6. **Ask what is missing**, then turn it on:

```console
$ pulsus-dash sign-in status --config pulsus.yaml
sign-in is off: everyone who reaches the server is the local administrator
active administrators with a password of their own: 1
live access tokens of service accounts: 2; programs without one stop when sign-in is turned on
nothing stands in the way of "pulsus-dash sign-in on"

$ pulsus-dash sign-in on --config pulsus.yaml
Turning sign-in on for the organisation "Default organisation" (default) does this, on every node within 2 seconds:
- Everyone has to sign in. People who can: 4. Administrators among them, with a password of their own: 1.
- People have to open the site with https://. Over plain http:// browsers don't keep them signed in, except on localhost.
- Pages that are open now ask for it too, and keep their unsaved changes.
- The Personal area that everybody shares now (12 boards) becomes a folder in Shared, "Personal, before sign-in".
  Everybody still sees those boards, their earlier versions included, and can move their own to their new Personal area.
- From then on each person has a Personal area that nobody else can open.
  Administrators can't open it either, but they can give somebody a new password and sign in as them, or disable them and share their boards. Both are in the audit log.
- Starred and recent boards start empty for everybody.
- Scripts and programs that call the API without an access token stop. Live tokens of service accounts, which go on: 2.
- Alert rules and notifications go on as before.
"pulsus-dash sign-in off" takes it back; no board, user or password is lost by either.
Turn sign-in on? Type yes: yes
sign-in is on
the Personal area of before is the folder "Personal, before sign-in" in Shared, with 12 boards
```

One run on any host serves every node. In a script use `--yes`.

**It refuses, and changes nothing,** while somebody could be kept out:

| Refusal | What to do |
|---|---|
| "no active administrator has a password of their own" | `users add … --role admin`. A temporary password doesn't count |
| "these nodes run an older release" | Update them. A node that was killed counts for a minute, one that was stopped not at all |
| "`server.trusted_proxies` is not set on …" | Set it there, and restart |
| "no key-encryption key (KEK) on …" | Set the same key as on the other nodes, and restart |
| "not every node has the same key-encryption key (KEK)" | Give all the same `kek.key_ref`, or list the other key in `kek.extra_key_refs` |
| "`server.public_url` is http://" | Browsers don't keep the cookies over plain `http`, except on `localhost`. Put HTTPS in front and set the `https://` URL. Without a `server.public_url` the command can't know, and says so before it asks |
| "no server is running" | Start them: their settings are read from what they report |
| "the database is at schema version …" | Run `migrate` of this release |

**It asks, with a `WARNING`,** when a live node got requests in the last 24 hours that point at a proxy that isn't set up right: an
`Origin` that isn't the `Host`, no `X-Forwarded-For` from a listed proxy, or that header from an address that isn't listed. Look into
it before you answer. Anybody can cause these with a made-up request, so they are no refusal. `--yes` alone stops there; add
`--despite-warnings` once you know that they don't matter.

### What happens to what is there

| Thing | After turning it on |
|---|---|
| Boards, folders and alert rules in Shared | As before |
| Personal | Everybody used one Personal area until now. It becomes the ordinary folder "Personal, before sign-in" in Shared, with all its folders and boards, and a number after its name if that is taken. Everybody sees it, and links to the boards hold. **Earlier versions of these boards and the records of their imports stay open to everybody**: they were never private. Alert rules can link to them now |
| Saved queries in Personal | Become Shared, in the same moment: everybody sees them, and links to them hold. They are in no folder. `sign-in on` says how many there are |
| Who takes what | People [move what is theirs](../user/boards.md#shared-and-personal) from that folder to their own Personal area |
| Starred and recent boards | Start empty. What was starred before belongs to nobody |
| Old versions, annotations, acknowledgements, the audit log | Go on saying "Local user" |
| Programs with an access token | As before: they had their own identity and role already |
| Open pages | Ask for signing in at their next request. A draft stays, and is saved under the name of who signs in |
| Who signs in first | Nobody has a session: everybody signs in |

**Personal is private then**, and the database sees to it as well as the server: no list, search, link, alert, export or import record
shows a Personal board to anybody but its owner. An administrator sees how many each person has, and reads in the [audit log](../user/audit-log.md) what
people do there, with names and what they changed: no action is private. The product tells people so.
**An administrator can't open it, but can get in as that person:** by giving them a new temporary password and signing in with it, or can
disable them and move their boards to Shared. Both are in the audit log, and the person notices. When somebody leaves, an administrator
can [move their boards to Shared or delete them](../user/users.md#the-boards-of-somebody-who-left). For their personal saved queries there is no such way: they stay, unseen.

## Turning it off again

```console
$ pulsus-dash sign-in off --config pulsus.yaml
WARNING: Everyone who can reach this site becomes an administrator.
…
Type the organisation's slug, default, to turn it off: default
sign-in is off: everyone who can reach this site is an administrator
```

In a script, give the slug with `--confirm`. Every session ends. Users, passwords, stars and everybody's Personal boards stay in the
database, their personal saved queries too, but nobody sees those while it is off, and everybody shares one empty Personal area again. **The audit log is the exception:** everybody is an administrator then, and reads all
of it, also what was done in people's Personal areas while sign-in was on. **Turned on again**, people
find their Personal areas as they left them, and what was made in the shared one meanwhile becomes a second folder,
"Personal, before sign-in 2".

## The sign-in page

Once sign-in is on, a browser without a session gets the sign-in page at whatever address it opens, with status 200 and
`Cache-Control: no-store`. Nothing is redirected, so links keep working. Requests that aren't page loads get 401.
How it looks to people: [Your account](../user/account.md).

What it says when the fault is on the server's side:

| Message | Cause |
|---|---|
| "No administrator yet", with a command | No active administrator exists: run `users add … --role admin` |
| "Open this page with https" | Plain `http` on another host than `localhost`: the browser wouldn't keep the cookies, so nothing is sent |
| "`server.trusted_proxies` is missing" | [Set the key](#servertrusted_proxies) on this node |
| "The proxy in front of it has to pass on the Host" | [The proxy](#what-the-proxy-must-do) puts its own `Host` there |

**An open page keeps what it shows.** When a session ends, a page without unsaved changes goes to the sign-in page. A page
with unsaved changes is covered, and keeps them in the memory of that tab until its person signs in again, somebody
chooses another account, or the tab is closed. Nothing of it is written to disk. On shared computers people should
close the tab.

## The commands

They use `postgres.owner_url_ref`, like `migrate`, and one run on any host serves every node. They need the schema of
this release.

```bash
pulsus-dash users add --config pulsus.yaml --email ada@example.org --name "Ada Okafor" --role admin
pulsus-dash users set-password --config pulsus.yaml --email ada@example.org
pulsus-dash users set-role --config pulsus.yaml --email ada@example.org --role editor
pulsus-dash users unlock --config pulsus.yaml --email ada@example.org
pulsus-dash users list --config pulsus.yaml
pulsus-dash sign-in status --config pulsus.yaml
pulsus-dash sign-in on --config pulsus.yaml
pulsus-dash sign-in off --config pulsus.yaml
```

| Command | What it does |
|---|---|
| `users add` | Adds an active user with a password of their own. The roles are `viewer`, `responder`, `editor` and `admin` |
| `users set-password` | Sets a new password, ends the user's sessions and access tokens, forgets every failed attempt on the account, and lists the live tokens that they made for service accounts: [those go on](access-tokens.md#when-one-leaks). **It is the way back in** when nobody can sign in |
| `users set-role` | Gives another role. It holds on every node within 2 seconds |
| `users unlock` | Forgets the wrong passwords for the account, so that somebody who is [held back](#limits) needn't wait. Password, sessions and tokens stay. It doesn't free an address that is held back itself |
| `users list` | E-mail, name, role, state, whether the password is the user's own, and the last sign-in |
| `sign-in status` | Whether sign-in is on, how many administrators could sign in, what keeps it from being turned on, or, once it is on, what may keep people out, and the warnings about proxies. It changes nothing |
| `sign-in on`, `sign-in off` | [Turn the switch](#turning-it-on). They say what will happen and ask first |

The commands for programs, `service-accounts` and `tokens`, are on [their own page](access-tokens.md#the-commands).

- **The password is asked for twice, without showing it.** In a script, give it as the first line of standard input with
  `--password-stdin`. It is never an argument, since arguments show in the process list and the shell's history. Without a
  terminal and without that flag the command refuses.
- **There is no default password** and no user after an installation. A new installation has sign-in on, and its page names the command for the
  first administrator until there is one. That command refuses while a live node lacks `server.trusted_proxies`.
- The e-mail is only the name to sign in with. Nothing is sent to it. Upper and lower case are the same.
- The last active administrator with a password of their own can't be given another role.
- Once sign-in is on, administrators do the same [on the Users page](../user/users.md), but for the first administrator and the way
  back in. While it is off, that page only names these commands: anybody could open it.
- Each change is in the audit log, by the name of the account that ran the command, without the password or the e-mail.

## Roles

Every user has one role. Each holds what the one before it does, and more:

| Role | For | May |
|---|---|---|
| `viewer` | people who look | Read shared boards, annotations, alert rules, alerts and incidents; run queries under Query and on boards; star boards; keep saved queries of their own |
| `responder` | people on call | Also acknowledge and silence alerts, and acknowledge and resolve incidents |
| `editor` | people who build | Also create, change, move and delete boards, folders, annotations and alert rules, in Shared and in a Personal area of their own, and shared saved queries; read contact points, templates and the notification policy |
| `admin` | people who run it | Also change contact points, templates and the notification policy, the redaction policy and how long data is kept, and manage users |

- **Nobody opens somebody else's Personal area**, administrators included. What is done in it is in the audit log, which administrators read.
- Boards, rules and data aren't divided by team: a role holds for the whole organisation.
- **Alerts don't depend on roles.** Rules are evaluated and notifications sent as before when their author gets another role, is
  disabled, or nobody is signed in at all.
- A new role holds on every node within 2 seconds.
- Who tries something the role doesn't allow gets a 403 that names the role it needs, and nothing happens. The log has
  `permission_denied` with the user's id, the role, the permission, the route and the client's address, and `dash_permission_denied_total{permission}`
  counts them. The audit log has [a sum of them](audit-log.md#refused-attempts). `user_change_refused` in the log is an administrator who tried to take away the last
  administrator's access, or their own.
- While sign-in is off everybody is an administrator, whatever roles you have given.

The exact table for each permission is in [the authorization page](../server/authorization.md#the-built-in-roles).

## Passwords

A password has 12 to 128 characters. It is refused when it holds the person's name, the name in the e-mail or the
product's name, repeats itself, or is mostly a sequence such as `abcd` or `qwerty`. There is no rule about digits or
signs, and it never runs out.

## `server.trusted_proxies`

Guessing is slowed down by the client's address, so every node must be able to tell clients apart. Set the key on every
node, in the file or as `PULSUS_DASH_SERVER_TRUSTED_PROXIES`:

| Your setup | Value |
|---|---|
| Clients reach the server directly | `[]` (an empty variable) |
| A proxy or load balancer is in front | its addresses as CIDRs, exact ones, for example `[10.0.4.10/32, 10.0.4.11/32]` |

- **Without the key nobody can sign in on that node** (`sign_in.trusted_proxies`), and the log says so at the start.
  Behind a proxy that the server doesn't know, all clients would share the proxy's address, and one stranger could
  keep everybody out.
- The server believes `X-Forwarded-For` only from these addresses, and takes the last entry that isn't one of them.
- **Tell the proxy to add the client's address to `X-Forwarded-For`**, or to replace the header with it. Common proxies
  do neither by themselves, and pass on what the client wrote. Then all clients share the proxy's address, or each
  can write an address of its own and pass the limits. A listed proxy that sends no such header is logged (`forwarded_for_missing`,
  once an hour) and named by `sign-in status`, and so is the header from an address that isn't listed (`forwarded_for_unlisted`). **A proxy that
  passes on what the client wrote can't be told**: look at its configuration. Once sign-in is on, a wrong password logs `sign_in_refused` with the `address` that
  counted; it must be the client's, also when the client sends an `X-Forwarded-For` of its own.
- List the proxies' own addresses, not the network they are in. Whoever connects from a listed address can claim to be
  anyone, and with a wide range such as `10.0.0.0/8` every client inside it counts as a proxy.
- `sign-in status` names the live nodes that lack the key.

## What the proxy must do

- **Use HTTPS in front.** The cookies are marked `Secure`; over plain `http` a browser doesn't keep them, `localhost`
  excepted.
- **Pass on the `Host` that the browser sent.** Common proxies put their own there unless told. The server refuses
  requests other than `GET`s when they come from another site's page, and **board queries are `POST`s**. It goes by
  `Sec-Fetch-Site`, which browsers send only to HTTPS and `localhost`. Where people open the app over plain `http` no
  browser sends it, and the server has only `Origin` to compare with `Host`.

  | `Sec-Fetch-Site` | `Origin` and `Host` | Sign-in off | Sign-in on |
  |---|---|---|---|
  | names another site | any | 403 | 403 |
  | missing | differ | served, with a warning in the log | 403: **no board shows data and nothing can be saved** |
  | missing | the same, or no `Origin` | served | served |

  The 403 has the reason `cross_origin`. The warning is `origin_host_mismatch`, at most once a minute on a node, with
  `origin_host`, `host` and `refused`. `sign-in status` names the live nodes that got such a request in the last 24 hours;
  a restart of a node clears it. Neither may be there when sign-in is turned on.
- Don't log cookies.

## Limits

| What | Failures without a wait | Then |
|---|---|---|
| One account from one address (IPv6: its /64) | 2; forgotten 15 min after the last one | from the third on nothing for 15 min, then there are three again |
| One address (IPv6: its /64) | 30 in 15 min | nothing more until the 15 min are over |
| One account from browsers it isn't known on | 100 in an hour | nothing more until the hour is over |
| A browser the user has signed in on in the last 180 days | 10 | 1 s, doubling up to 5 min; the three others don't apply |

They hold for all nodes together, and count sign-ins, password changes and [passwords asked for beside a change](../user/users.md#when-it-asks-for-your-password) alike.
The page says how long to wait: "Too many wrong passwords. Try again in 14 minutes."

- **While somebody has to wait, the right password is refused too**, with the same answer: it isn't even looked at, so nobody learns that it was right. An e-mail that nobody has is held back just the same.
- **Trying meanwhile doesn't make it longer.** Otherwise anybody at the same address could keep a colleague out for ever without a pause, and a
  program with an old password would never get out.
- A success clears the count of its account and address, or of its browser.
- **Several attempts at the same moment:** while three are still being looked at, one more is told to wait for a second. The 15 minutes are said only once three have failed.
- The button to sign in is off for 5 seconds, or until the password is changed. Then the page asks the server again, so somebody who was let in early needn't reload.

**To let somebody in early** run `users unlock`, or `users set-password` if they have forgotten it; a new temporary password
[on the Users page](../user/users.md) does it too. They can also use a browser they have signed in on before. If the address itself is held back, for
30 wrong passwords of any accounts, only waiting or another address helps.

A node checks at most two passwords at once, with 32 MiB each, one of the places being for known browsers. When too many
wait, the answer is 503 with `Retry-After`. The same answer comes when too many sign-ins wait for the database: they, and the
look-ups of sessions, each hold at most a quarter of `postgres.pool_max` and never more than 8 connections, and first look-ups of access tokens an eighth, 4 at most, so that boards
and alert rules keep theirs. With `pool_max` below 4 that can't be kept. Of the sign-ins' share one address gets half at
most, and what a limit above refuses is refused from memory for up to 5 seconds, so that a client that tries again and again
doesn't keep others from signing in. For the same reason a limit that you clear with
`users unlock` or `users set-password` can hold for 5 seconds more.

**What this promises.** Somebody who has signed in on a browser in the last 180 days gets in there with the right password, even
while others try that account from many addresses. The browser's cookie has a tag that only your servers can make, so these
sign-ins have connections of their own, up to 2 more on a node.

- **It needs the KEK** (`kek.provider`, `kek.key_ref`), the same on every node. Without one there are no tags, and some tens of
  addresses can keep people out on their known browsers too. So `sign-in on` refuses without it; a node that starts without one while sign-in is
  on logs the error `sign_in_without_kek`, and `sign-in status` names it. [Rotating the KEK](secrets-kek.md#rotating-the-kek) keeps the tags
  as long as the old one is in `kek.extra_key_refs`; after that a browser gets a new tag at its next sign-in.
- It holds for the last four people who signed in on a browser.
- **It doesn't cover new browsers.** Who shares an address with somebody, in an office for example, and knows their e-mail can keep them out on new browsers there with three
  wrong passwords every 15 minutes. `sign_in_refused` has the address, and the audit log for whom it was. While an account is under attack, its owner may have to wait up to an hour on a browser that isn't
  known, or be told that too many people are signing in.
- Whoever copies a browser's cookies can make a person wait there, with ten wrong passwords for their e-mail. Clearing the site's
  data ends it.
- **People who share a browser don't hold each other up.** Each has a turn and a count of failures of their own there, whatever the
  other does with the cookie, here or elsewhere.
- One user can't crowd the others out, whatever they do with cookies of their own; many who work together could. `sign_in_refused`
  and the audit log name the address and the user: disable them.

Who is signed in notices nothing of an attack. Shut the client out at the proxy;
`sign_in_refused` has the addresses.

`dash_sign_ins_total{result}` counts the outcomes of sign-ins, password changes and passwords asked for beside a change: `ok`, `failed`, `throttled`, `busy`, `change_required`, `weak` and
`error`. The log line `sign_in_refused` holds the reason and the address, and never what was typed.

## When the database is away

Who was signed in goes on for up to 60 seconds, for example during a failover. After that the server answers 503 until
the database is back. Nobody is signed out by it. [Access tokens](access-tokens.md#what-ends-a-token) are the same.

**Only a database that doesn't answer does this.** When so many made-up sessions or tokens come in that a node has no turn to ask, it answers 503 rather than go by what it knew: so
nobody can keep an ended session alive by sending many.

**Limits.** During a failover a user who was just disabled may go on for those 60 seconds instead of 2. A long answer that has
begun, such as an export or a backtest, runs to its end after a sign-out; the page doesn't show it any more.

**A node that misses the switch.** Each node reads it every second. One that can't, for example because all its connections are
taken, gets no transaction for people who haven't signed in: the database compares the switch itself. So nothing is read or written for
the local user once sign-in is on; for a second or two such requests may get 503.

## Rolling back

**The oldest release to go back to while sign-in is on is the one before this one** (schema 49, with the Users page). It knows sign-in,
but not who a transaction is for, so everybody's Personal area looks empty there and nothing can be saved in it. Nothing is lost:
the boards are back with this release. While sign-in is off, both show the same.

To go back further, turn sign-in off first. A release that knows no sign-in (schema 47 and before) gets no transaction from the database
while it is on (`PD401`), answers 503, and can't hold the alerting lease. Those releases don't start on this schema anyway.

An older release refuses a configuration with `bootstrap.sign_in`. It is only read by the first `migrate`; take it out afterwards.
