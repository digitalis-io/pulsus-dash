# ADR-0089: Local users beside OIDC

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [T06](../technical/T06-bff-architecture.md) §4.11, T06-022 (interactive login only through an IdP; no user passwords); [T11](../technical/T11-postgres-schema.md) §4.2, T11-003, T11-027; [T18](../technical/T18-security.md) §4.1 |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md) (state in Postgres), [ADR-0073](0073-leader-elected-alert-evaluation.md) (the alerting lease) |
| **Source** | #60; its plan reviews r1 and r2 (a stranger who keeps everyone out behind a proxy, an old process that keeps the alerting lease) |
| **See** | [11](../product/11-enterprise.md) ENT-001, ENT-003, ENT-011; [T05](../technical/T05-testing-and-performance.md) §7.1 `itest:sign-in-throttle` to `itest:bind-org-switch` |

## Context

D12 deferred sign-in: everyone who reaches the server is one local administrator. The boards' Personal areas and the
roles need to know who somebody is, and most first installations have no identity provider at hand. T06-022 forbids
stored passwords, so without a provider there would be no sign-in at all.

Turning sign-in on also meets releases that don't know it. A process of the release before takes every caller for the
administrator, and one that hangs or was left over goes on doing so.

## Decision

**The server keeps its own users, with a password each, beside OIDC, which comes later. A switch in the database says
whether sign-in is required, and every transaction and the alerting lease hold to it, whatever the release.**

1. **Users** have a random id, never the local principal's, an e-mail in one normal form, and one built-in role. They are
   disabled, never deleted. There is no default password: whoever has the owner's database access adds the first
   administrator with a command, and can always set a password anew.
2. **Passwords** are argon2id (32 MiB, three passes, one lane). At most two are checked at once in a process, one of the
   places being for browsers that somebody has signed in on. A temporary password opens no session, only an own one.
3. **Sessions** are rows that hold the SHA-256 of a random id. They end after 3 days without use, 14 days at most, and
   when the user signs out, is disabled or gets another password. A process holds an answer for 2 seconds; while the
   database doesn't answer, for 60. Then nobody knows, which is 503 and never 401.
4. **Guesses are counted before the password is checked**, in the database, for all nodes: per account and address, per
   address, and per account. A browser the user has signed in on has a counter of its own instead, so wrong
   passwords tried elsewhere don't make it wait. No node lets anyone sign in without `server.trusted_proxies`, since behind a proxy that it doesn't
   know all clients share one address, and one of them could shut out all.
5. **Password hashes and sessions are reached only through definer functions** (T11-027). A session is opened only with
   the version of the password that was checked.
6. **The switch** is `install_state.sign_in_since`, which the application's role can't write. The form of
   `pulsus_bind_org` that earlier releases call fails while it is set (`PD401`), so they get no transaction. A trigger on
   `job_leases` skips every taking or renewal by a process that doesn't declare `sessions_v1`: otherwise an old
   process could hold the lease for ever while each of its evaluations fails.
7. **Requests from other sites, `GET`s excepted, are refused** before anything is read, by `Sec-Fetch-Site` whether
   sign-in is on or not. Where that is missing, `Origin` against `Host` decides, but only while sign-in is on: browsers
   send `Sec-Fetch-Site` only to HTTPS and `localhost`, so behind a proxy that sets its own `Host` an update would
   otherwise empty every board of an installation on plain `http`. While it is off such a request is served, with a warning.
8. **Strangers get a share of the connections, never the pool.** Sign-ins and look-ups of sessions hold a quarter of it
   each at most, and 8 connections. Of the sign-ins' share one address takes half at most, with a line of its own for
   browsers that somebody has signed in on. What a counter refuses is refused from memory for up to 5 seconds and takes none;
   attempts that only the cookie of a known browser could save share a quarter of them, since anybody can make one up. **A cookie
   that this server gave out is told apart without the database**: it has a tag over its value and the person's e-mail, an HMAC under
   a key made from the KEK for this alone. Attempts with a true tag have places of their own, a sixteenth of the pool and 2 at most.
   From first to last there is one such attempt at a time for each person on each browser, and two for each person, so that people who share a browser don't wait for each other. The tag gives a place, no access: whether the browser is known is still asked of the database. Boards and the evaluation of alert rules, which use the same pool, keep the rest.

9. **Every route declares who may call it**, in the API file: everyone, whoever is signed in, or a permission. The router wraps
   each handler with that check as it is registered, and the server doesn't start with a route that declares nothing. The built-in
   roles are a table from role to permissions. The server's own work, the alerting pass above all, asks no authoriser. A
   refusal goes to the log and a counter, not to the audit chain, whose lock a caller without permission must not hold.

10. **The sign-in page stands at the address that was asked for**, instead of a redirect with a return address. An open page whose
   session has ended is covered when it has unsaved changes, and what it has asked the server for is held and sent again once the
   same person is back. Every call names the person the page was loaded for, and the server refuses it when the session is
   somebody else's. A sign-out always ends in a new document.

11. **Administrators manage users on a page, only while sign-in is on.** While it is off everybody is an administrator, and could
   prepare an account for the day it is turned on; until then there are the commands. No administrator can take away the access of the last
   one with a password of their own, nor their own. Each change names the state it was decided on, so that of two administrators the
   second is told; and its caller must be an active administrator in the same transaction, since a session is answered from memory.

A second factor stays the provider's (ENT-011).

## Consequences

- Without a provider there is no second factor. The operator guide says so.
- A sign-out or a disabling holds on other nodes within 2 seconds, and within 60 while the database is away. A long
  answer that has begun goes on; the live alert feed ends within 5 seconds.
- A proxy must pass on `Host`. Otherwise, once sign-in is on, every browser that opens the app over plain `http` is refused
  each `POST`, board queries included, and no board shows data. `sign-in status` names the nodes where that would happen.
- A server of the release before the roles admits administrators only while sign-in is on.
- A permission holds for the whole organisation until there are grants (#391). Personal areas are closed to every role by a filter
  in the SQL, not by a permission.
- A client behind an address shared by many can use up that address for 15 minutes. Browsers known there go on.
- **Promised:** somebody who has signed in on a browser in the last 180 days, and whose browser has a tag, gets in there with the right
  password, whoever tries that account from wherever.
- **Not promised:** somebody on a new browser may have to wait up to an hour while their account is under attack, and some tens of
  addresses are enough to keep them out with 503. Who has a copy of a known browser's cookie can make that browser wait too, with ten
  wrong passwords. Many insiders together, each with a known browser, could crowd the places for them; one can't, however many
  tagged cookies they collect. Sessions, boards and alerts
  go on through all of it.
- Without a KEK there are no tags, and a known browser queues with the made-up cookies: some tens of addresses can keep it out. After a
  KEK is lost, or taken out of the configuration, tags are made anew at the next sign-in. A rotation keeps them while the old KEK is
  an extra one.
- A release before migration 48 can't serve while sign-in is on; that is its purpose.

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| OIDC only (T06-022 as it was) | No sign-in without a provider, which most first installations don't have |
| Signed tokens instead of session rows | A sign-out or a disabling wouldn't hold until they run out |
| Lock an account after some failures | Anyone who knows an e-mail could lock its owner out |
| Counters in each process | They multiply with the nodes and are forgotten at a restart |
| The switch in the configuration | Nodes would differ, and an old release would ignore it |
| A higher schema version alone | A process that already runs never looks at it again |
