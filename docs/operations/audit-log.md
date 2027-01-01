# The audit log's indexes

The audit log has an entry for every change, and its table has one partition for each month. This page is for whoever upgrades a server whose log is large. What an
entry holds is on [the server's page](../server/audit-log.md).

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
its backups. They can't be corrected, since each entry's hash covers what it says; they go with their month after 13 months.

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
