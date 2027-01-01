# Audit log

Every change that somebody makes leaves one entry in `audit_events`: who, what, when, and what was changed (ENT-017, T11-017). This page is for whoever
adds an action or changes how entries are written. The table's partitions are on [the database page](database.md#audit-partitions); what an operator needs
is in [the operator's page](../operations/audit-log.md).

## Writing an entry

`store.OrgTx.AppendAudit` is the only way. It runs in the transaction of the change, so the two are saved together or not at all. In this order it:

1. masks the e-mail addresses in the diff ([below](#the-mask));
2. takes the organisation's audit lock. Every other change of the organisation waits for it from here to the commit, so write the entry last;
3. sets `at`, strictly after the entry before;
4. works out the hash and writes the entry and the new head of the chain.

An entry needs a diff that is valid JSON, as the column does. Nothing else about an entry can refuse a change.

## What an entry has

| Column | Content |
|---|---|
| `actor_kind`, `actor_id`, `token_id` | Who, and the access token it was done with |
| `ip` | The address the request came from (`core.Actor.Address`). Nothing sets it yet |
| `action` | One of `core.AuditActions` |
| `resource_kind`, `resource_id` | What it is about, by uid, or by id for a kind without one |
| `subject_id` | The thing's own id, for **boards, folders, contact points and saved queries**. Their uid can go to another thing after they are deleted; the id can't. `*.uid.free` has the id of the one that gave the uid up. Null for every other kind, and in entries from before [migration 57](database.md#schema-migration-57) |
| `subject_version` | The version of a board that the change made: `board.create`, `.update` and `.restore`. Null for any other action |
| `diff` | A JSON Patch, or for some actions an object. None for what is in a Personal area |
| `request_id` | The request |
| `prev_hash`, `hash` | The chain |
| `reason`, `on_behalf_of` | Nothing writes them |

## The chain

`hash` is the SHA-256 of `prev_hash` and the entry in canonical JSON (`store.AuditHash`). `token_id`, `subject_id`, `subject_version` and `ip` are part of it
**only when they are set**. So entries from before those columns keep their hash, and a server of the release before, which doesn't know them, writes on in the
same chain. A new column must do the same.

`storetest.BrokenAudit` checks a chain in a test.

## The mask

`core.MaskAuditDiff` masks, as `[redacted-email]` unless it says otherwise,

- every string at or below `to`, `cc`, `from`, `email` and `username` in the `settings` of a **contact point's** integration, whatever it looks like: `"Ada Lovelace" <…>`,
  `root@mailhost` and a plain account name too. It goes by the place, which is the patch's `path` and the way inside its `value` together;
- what a contact point's password or token is bound to, as `[redacted-hash]`: `auth.relay` of e-mail and `binding` of Jira are hashes over the account, so whoever
  guesses it could confirm it. The `binding` of a webhook is over its token URL and certificates; it is masked too, since a patch doesn't always say which kind it is about. That one changed still shows, since its place stays in the patch;
- everything that looks like an e-mail address in **any** diff, also in a name or a path. The pattern is that of [redaction](redaction.md).

**In free text only what fits that pattern is masked.** In the name of a contact point, the value of a webhook's header or a board's text, `ada@example.test` is, but `root@mailhost` and
`ops@bücher.example.test` stay.

Queries such as `rate(x[5m] @ end())` and numbers stay as they were written. The contact point itself keeps its addresses. So do entries from before this was
there, since an entry can't be changed: whatever answers with a diff masks it again.

A contact point's setting that holds an address under another name, or a hash over one, must be added to `maskAt`.

## A new action

1. Add it to `core.AuditActions`, with its kind of resource and its kind of change. An integration test whose database has an action that isn't there fails; names
   that begin with `test` are for tests.
2. Use the audit helper of the package. In `boards`, `contacts` and `savedqueries` the subject is a parameter; `uuid.Nil` is for a kind that has none.
3. Put no secret into the diff, and only what may be read by every administrator.

| Kind of change | For |
|---|---|
| `create`, `change`, `delete`, `restore` | what people make |
| `alert` | silences, acknowledgements, incidents, test messages |
| `access` | sign-in, sessions, refusals, exports |
| `system` | keys and retention |

`sign_in.refused`, `token.refused`, `access.refused` and `audit.export` are in the list, but nothing writes them yet.

## Tests

`TestMaskAuditDiff`, `TestAuditActionsList` (`server/internal/core`); `TestAuditHashNewFields`, `TestAuditMaskBeforeLock`, `TestMigration57`, `TestMigration57BesideWriter`, `TestAppendOnly`
(`server/internal/store`); `TestAuditActionsListed` (`storetest`); `TestAuditSubjects` in `boards`, `contacts` and `savedqueries`; `TestAuditMasksEmail` in `contacts`.

## Designs

ENT-017 and ENT-018 in [11](../../designs/product/11-enterprise.md); §4.7, T11-013 and T11-017 in [T11](../../designs/technical/T11-postgres-schema.md).
