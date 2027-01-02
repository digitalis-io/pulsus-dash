# The audit log's indexes

The audit log has an entry for every change, and its table has one partition for each month. This page is for whoever upgrades a server whose log is large. What an
entry holds is on [the server's page](../server/audit-log.md), and how your log collector gets the entries on [the audit log as lines](audit-lines.md).

## Migration 57 stops: `audit_index_size`

Migration 57 builds indexes on the audit log. While it does, no change can be saved. It does so only if the months that still lack an index are 1 GB or less together, which is some
million entries. Else `migrate` stops before it has changed anything:

```text
audit_index_size: 1480 MB of audit_events lack an index of migration 57; build them month by month first (docs/operations/audit-log.md)
```

The server of the release before goes on working. Build the indexes beside it; nobody waits for these builds. Connect with `psql` as `pulsus_owner` and run:

```sql
SELECT format('CREATE INDEX CONCURRENTLY ON public.%I %s', c.relname, i.def)
  FROM pg_inherits h JOIN pg_class c ON c.oid = h.inhrelid,
       (VALUES ('(org_id, actor_id, action, at)'),
               ('(org_id, token_id, at) WHERE token_id IS NOT NULL'),
               ('(org_id, token_id, action, at) WHERE token_id IS NOT NULL')) AS i (def)
 WHERE h.inhparent = 'public.audit_events_r13'::regclass
 ORDER BY c.relname \gexec
```

Then run `migrate` again. It takes these indexes as they are and builds only what is missing.

- **Not inside a transaction**: `CREATE INDEX CONCURRENTLY` refuses that.
- **Run it once.** Each run makes another set of indexes.
- **If a build is broken off**, it leaves an index that isn't valid, and that month still counts. This finds them; drop each with `DROP INDEX CONCURRENTLY` and build it again:

  ```sql
  SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
  ```

Each later month gets its indexes when it is made.

## E-mail addresses in older entries

From this release on, addresses are masked before an entry is written. Entries from before keep the addresses of contact points that they were written with, in the database and in
its backups. They can't be corrected, since each entry's hash covers what it says; they go with their month ([below](#what-stays-on-the-disk)).

## Network addresses

An entry has the address that the change was asked for from, once [`server.trusted_proxies`](sign-in.md#servertrusted_proxies) is set; without it, none. Set it on every node, and exactly: behind a proxy that isn't listed every entry
has the proxy's address, and a listed one that passes on what the client wrote lets each client choose its own.

An address may be personal data. It can't be taken out of an entry, and goes with the entry's month.

## Refused attempts

Wrong passwords, bad tokens and missing roles are summed up in the log every minute in which there were any, at most 33 entries each time for each server, however many there were ([what they say](../server/audit-log.md#refused-attempts)). Each single one is in the server's log too:
`sign_in_refused` and `permission_denied` all of them, `token_refused` once a minute for each address and reason. `sign_in_refused` has the address and the reason, but doesn't say for whom it was: only the audit log does.

**What the sums can't tell.** Ten people or tokens have a name in them each time, those with the most wrong passwords or bad tokens; attempts refused for coming too soon don't push anybody out. But somebody who fails with wrong passwords for ten others more
often than for the one they are after leaves that one in the entry for all others, which has no names. An e-mail that a server hasn't looked up, as its address was held back already, counts as unknown. If such an entry (`others`) has many, look at its addresses, and at `sign_in_refused` for them.

`audit_refusals_not_written` in the log: the database didn't take them. They are kept and written later, unless the server was stopping. That line comes every minute while it goes on; then one entry sums up all that time. A server that is killed loses those of the last minute.

## What stays on the disk

An organisation keeps its log for 13 months, or for 25, 37, 61 or 84 if an administrator chose so ([for programs](../api/audit-log.md#how-long-it-is-kept)). Older entries are hidden at that moment. They are deleted by whole months, in the daily run, and only when

- the month is over for **every** organisation in the database: if one keeps 84 months, hidden entries of all others stay on the disk for 84 months too;
- nobody can take a shorter time back any more, which is possible for 7 days. To undo a mistake, choose the longer time again within them.

**The time is counted by the database alone**, in UTC and by its own clock, and not by the servers: so all servers, those of the release before too, show and delete the same, and a server whose clock is wrong changes nothing. Keep the clock of the database right.

`audit_drop_waits` in the log, and `dash_retention_audit_held_months` above 0: months are due, but nothing ran for 2 days by the database's clock, or that clock has jumped. They are deleted once the runs have gone on for a day. If no server ran for days, there is nothing to do; but a server that never runs for a little over a day at a time, and is off for more than 2 days in between, deletes nothing: let it run that long once in a while. Else put
the clock right within that day: afterwards all that is too old by the wrong clock is gone.

Backups have what the database had when they were made.

`audit_maintain_rights` in the log (`audit_partitions_failed`): a row security policy that the daily run needs is missing, so it deletes nothing and makes no new months either. `migrate` doesn't repair that: put the policy back as it is in `schema.sql`. After three months
without new ones no change could be saved.

## Is the log as it was written?

```console
$ pulsus-dash audit check --config pulsus.yaml
Unbroken from 1 January 2026, 00:00:00 UTC to 27 December 2026, 09:00:00 UTC, 12,345 entries. It begins with the very first entry.
Last hash: 5f0c…, of the entry 1798362000123456 of 27 December 2026, 09:00:00 UTC
```

It follows the hashes of all entries that are kept, and changes nothing. It may run beside the servers, as often as you like, and connects as the owner of the database, like the commands for users. A million entries take a minute or two.

| Exit | Meaning |
|---|---|
| 0 | Unbroken, or the log is empty. An installation that is in use always has entries: if it says that there is no sign of any, somebody has emptied the log |
| 1 | Broken: it says which entry isn't as it was written, or between which two something is missing or was put in. What comes after the first fault isn't looked at. Or no entry has the hash of `--expect` |
| 2 | It couldn't be read |
| 3 | Unbroken, but it names [entries to look at](#entries-of-earlier-releases) |

**Keep the last hash.** Whoever owns the database can make everything in it fit: write all hashes anew, take the newest entries away and set the end of the log back, take the oldest ones away with a false beginning, or empty it altogether. Only a hash that is kept somewhere else shows that.
So write down the last line, for instance with each backup, and ask for it at the next check:

```console
$ pulsus-dash audit check --config pulsus.yaml --expect 5f0c…
```

`The hash that you gave is that of the entry …`: all up to it is as it was then. `No entry has the hash that you gave` (exit 1): the time in the line that you kept tells why. If it is longer ago than [the log is kept](#what-stays-on-the-disk), the entry has gone by its age; if not, the log was cut off or written anew.

It doesn't see a change in an entry that is hidden as too old, nor what a row security policy of your own hides.
During an update use the command of the newest release, since an older one doesn't know new fields.

### Entries of earlier releases

Releases before migration 59 kept the hash of numbers as they were sent, but the database writes some in another way: `1e-9` as `0.000000001`. The check tries the usual spellings. Two things can remain, until such entries have gone by their age:

- **`nobody can tell whether it is as it was written`:** none fits. Either a number was sent in another spelling, or somebody changed the entry. If it matters, compare it with a backup from before the update. Entries of this release are always the one or the other.
- **`a hash as an earlier release wrote it, long after this one began to write`:** more than 7 days after. That is right if a server of that release ran then, as after a step back. If none did, somebody put the entry in or changed it.

## `audit_chain_broken`

Somebody checked the log [on its page](../user/audit-log.md#is-it-as-it-was-written) or [by the API](../api/audit-log.md#is-it-as-it-was-written), and it isn't as it was written: `why` is `changed`, `gap` or `end`, and `entry` is where ([what they mean](../api/audit-log.md#is-it-as-it-was-written)). Whoever owns the database can do that. The application's own role can't change or remove an entry, but it writes the end of the log (`audit_chain_heads`), so somebody with its password can make a sound log look broken: an `end`, or a `gap`
once the next entry is written. Compare that entry with a backup. A database that was restored in part, `audit_events` without `audit_chain_heads` and `audit_chain_cuts` of the same moment, looks the same. So does a log that lost months too early, by a clock of the database that was ahead: a `gap` at the oldest entry.
