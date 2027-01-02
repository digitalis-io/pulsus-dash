# Audit log

Every change that somebody makes leaves one entry in `audit_events`: who, what, when, and what was changed (ENT-017, T11-017). This page is for whoever
adds an action or changes how entries are written. The table's partitions are on [the database page](database.md#audit-partitions); what an operator needs
is in [the operator's page](../operations/audit-log.md).

## Writing an entry

`store.OrgTx.AppendAudit` is the only way. It runs in the transaction of the change, so the two are saved together or not at all. In this order it:

1. masks the e-mail addresses in the diff ([below](#the-mask));
2. has the database write the diff as `jsonb` and give it back: that is what is hashed and stored ([why](#the-chain));
3. takes the organisation's audit lock. Every other change of the organisation waits for it from here to the commit, so write the entry last;
4. sets `at`, strictly after the entry before;
5. works out the hash and writes the entry and the new head of the chain.

An entry needs a diff that is valid JSON and that `jsonb` takes: no `\u0000`, no half of a surrogate pair, no number beyond its range. Nothing else about an entry can refuse a change.

## What an entry has

| Column | Content |
|---|---|
| `actor_kind`, `actor_id`, `token_id` | Who, and the access token it was done with. `nobody` for [refusals](#refused-attempts) of a password or a token |
| `ip` | The client's address ([below](#the-address)) |
| `action` | One of `core.AuditActions` |
| `resource_kind`, `resource_id` | What it is about, by uid, or by id for a kind without one |
| `subject_id` | The thing's own id, for **boards, folders, contact points and saved queries**. Their uid can go to another thing after they are deleted; the id can't. `*.uid.free` has the id of the one that gave the uid up. Null for every other kind, and in entries from before [migration 57](database.md#schema-migration-57) |
| `subject_version` | The version of a board that the change made: `board.create`, `.update` and `.restore`. Null for any other action |
| `diff` | A JSON Patch, or for some actions an object. What is done in a Personal area has that of Shared ([ADR-0106](../../designs/adr/0106-the-audit-log-tells-everything-to-administrators.md)); entries from before have none. Entries from before 2 January 2027 (#1038) don't say in which folder a board was made, nor that a rule started paused or in a folder: that they say nothing of it means nothing |
| `request_id` | The request |
| `prev_hash`, `hash` | The chain |
| `reason`, `on_behalf_of` | Nothing writes them |

## The address

`core.Actor.Address` is the address that the sign-in counts too: the peer's, or behind a proxy of [`server.trusted_proxies`](../operations/sign-in.md#servertrusted_proxies) the last one of `X-Forwarded-For` that isn't such a proxy
(`auth.Proxies.Known`). What a client writes into that header itself is never taken. The gateway sets it once, where it makes the `RequestCtx`, and the sign-in service for the actors that it makes itself, so a service passes on `rc.Actor` and does nothing else for it.

There is none while the setting isn't there, since the peer may then be a proxy that all clients share; for commands; for the server's own work; and in entries from before.

## Refused attempts

A wrong password, a token that isn't good and a role that isn't enough are in the log, but never one by one: an entry takes the one lock of the organisation, which whoever has no right to anything must not hold. So `auditlog.Gatherer` counts them in
memory (`Note`: a mutex and a map, no request waits for more) and writes a few entries every minute (`gatherEvery`), none if there was nothing, and when the server stops. Each server writes its own. The lines in the server's log stay as they are.

| Action | Counted | `resource_id` | Actor |
|---|---|---|---|
| `sign_in.refused` | `failed` and `throttled`, also for the own password beside a change | the user's id; none if nobody has the e-mail | `nobody` |
| `token.refused` | `token.invalid`, `.malformed`, `.misplaced`, `.expired`, `.revoked`, `.throttled` and `bearer.unknown`; not `token.busy` and the like | the token's id, if it is known | `nobody` |
| `access.refused` | what is logged as `permission_denied`: the missing permission, or `token.not_allowed` for a route closed to tokens | the organisation's | who, with their token |

- **Nothing that was typed or sent is kept.** An e-mail or a token that nobody has counts with all others as unknown.
- **For each action the ten people or tokens with the most refusals** have an entry each, the most first, and all others one together: 33 entries at most each time, so 47,520 a day for each server if all three kinds of refusals go on without a pause, from more than ten each. `throttled` and `token.throttled` count only between those with equally many others: they are answered from memory, so anybody can send enough of them to hide somebody. The unknown count as one of them.
- **`diff`** is `count`, `from` and `to` (epoch ms), `reasons` with how many of each, `addresses`, `moreAddresses` and `others`, which is how many people or tokens the entry is of when it is of all others. `ip` is set if everything came from one address.
- **Addresses:** 32 are kept for each person or token, by the "space saving" count: each with more than 1/32 of their refusals is among them, an IPv6 one as its `/64`. The entry has the ten with the highest `atLeast`, which is how many came from
  each for certain. So however many addresses somebody uses, the memory stays small, and it is bounded by the people and tokens that there are.
- **An attempt that is refused from memory** doesn't ask the database who it was for. It counts for the user if an attempt on this server has found them since it started, else as unknown.
- **If writing fails** the counts are in the next write. Before that the gatherer looks, under the log's lock, whether the entries are there after all, since the answer to the commit may have been lost: so none is there twice. A write has 30 s, so it has ended before the next is due. An entry covers a minute, or more after writes that failed: `from` and `to` are the first and the last refusal, and the entry's own time is when it was written. A crash loses up to a minute.
- **When the server stops** it writes at once, beside the requests that still run, and once more after them, both within `server.shutdown_grace` and 5 seconds each. If that fails, the log says `audit_refusals_not_written`.

## The chain

`hash` is the SHA-256 of `prev_hash` and the entry in canonical JSON (`store.AuditHash`). `token_id`, `subject_id`, `subject_version` and `ip` are part of it
**only when they are set**. So entries from before those columns keep their hash, and a server of the release before, which doesn't know them, writes on in the
same chain. A new column must do the same.

**The hash is that of what the database gives back**, or nobody could work it out again. `jsonb` writes some numbers in another way than they were sent: `1e-9` as `0.000000001`, `1E+3` as `1000`, `-0` as `0`. Everything else comes back with the same canonical JSON
(`TestAuditHashStored` writes random entries and looks). Each other column that an entry gets must come back as it was hashed, too: so `at` is cut to microseconds, and an address has no zone and isn't an IPv4 one in IPv6.

**Two forms.** Releases before migration 59 hashed the numbers as they were sent. So a hash of the new form says so itself: its first 4 bytes are always `a5d17f02`, and only the other 28 are of the SHA-256. As the next entry's hash, or the head, covers them, no entry can be given the other form without all later
ones being written anew. `audit_chain_heads.new_since` has when the log got its first one. The release before writes the old form beside it, in the same chain.

`storetest.BrokenAudit` checks a chain in a test.

**The beginning.** Months go when nobody keeps them any more ([retention](retention.md#the-audit-log)). `audit_chain_cuts` then has the time and the hash of the last entry that went, so the chain can be followed from the oldest one
that is left. A log without a cut has its first entry still. For logs that had lost months before [migration 59](database.md#schema-migration-59) the time is only the latest that it can have been: just before the oldest entry, or the end of the last month that was over for 13 months then.

## The check

`auditlog.Service.AuditCheck` (`auditlog/check.go`; `POST /api/dash/v1/audit/check`, permission `audit.read`, [for programs](../api/audit-log.md#is-it-as-it-was-written)) works out every hash again, and looks that each entry has the hash of the one before.

- **In parts:** 20,000 entries or 2 s, read 500 at a time and fewer when their diffs are large, one in memory at once. `next` is the time of the last one; the next part reads that entry again for its hash, so parts join without a gap. If there is no such entry any more it is
  `audit.after.invalid`; if it has become too old meanwhile, the check goes on from the oldest that is left.
- **Written meanwhile:** the entries and the head are of one snapshot, and every writer changes both in one transaction.
- **The beginning:** the oldest entry must follow on from the newest hidden one, else from the cut, and a cut must be older than what the organisation can see, since nothing goes before that. `store.Db.AuditBefore` is the only read that looks below the floor, and gives nothing but hashes and times. It takes the lock of the drop, shared: a snapshot may have
  the cut of before a drop, while the month is gone already. If the cut is later than the oldest entry, that one went between the two reads, and the part begins anew, at most three times.
- **The end:** the last entry must be the head. If none is left above the floor, the newest hidden one or the cut must be, and the head's time must be below the floor.
- **`reason`, `on_behalf_of` and a mask in `ip`** are in no hash, and nothing writes them: an entry with one is `changed`.
- **Fields of a newer release** aren't known to a server, so during an update ask the newest one. Those that an older one didn't know aren't in its hashes, as they are there only when they are set.
- **The command** `pulsus-dash audit check` puts all parts together (`AuditCheckAll`; [for operators](../operations/audit-log.md#is-the-log-as-it-was-written)).
- **A fault** is `audit_chain_broken` in the server's log too, with `why`, `entry` and `after`.

### Entries of the old form

`store.AuditMatchOf` (`store/auditold.go`) says whether an entry has its hash:

| Hash | Fits | Else |
|---|---|---|
| The new form ([the chain](#the-chain)) | sound | `changed`, always |
| The old one, no number in the diff | sound | `changed` |
| The old one, with a number | sound | tried in other spellings; sound if one fits, else `unclear` |

- **The spellings:** those of the usual encoders for all numbers (Go and JavaScript, Python, Rust, Java), `-0`, then by hand (`1E+3`, `15e2`), one number at a time and several together, until 4,096 tries or 32 MB of hashing; an entry with more than 20,000 different numbers isn't tried. Each is one that `jsonb` stores as what is there, so a changed value never fits.
- **An entry of the new form can't be made an old one:** its hash would be another, which the next entry or the head doesn't have. Whoever writes all later hashes anew as well can do anything, but old ones long after `audit_chain_heads.new_since` are named (`late`), sound or not: 7 days are left for a roll or a step back to the release before. The check takes the first entry of the new form that it
  sees itself if that is earlier.
- **What remains:** an old entry with a number that was changed is `unclear` and not `changed`, until such entries have gone by their age. It goes for one that was put in, too, in those 7 days.

Measured with 1,000,000 entries on PostgreSQL 16, all in memory: 51 parts, at most 1.8 s each. `TestAuditCheckMany` holds 45,000 with diffs of 2 MB to 60 MB more memory; `DASH_AUDIT_ROWS` sets how many.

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

## Reading it

`store.OrgTx.AuditEntries(ctx, filter, limit)` gives a page, the newest entry first, and whether there are more; `AuditEntry(ctx, at)` gives one entry with its diff. Of a page only the actions of `core.AuditValues`
have their diff, which are small ones; the others say whether there is one (`HasDiff`). Nothing is masked or withheld here: whoever answers a person does that.

- **Paging.** An entry's time is its place, since each is strictly after the one before in its organisation. `Before` is the time of the last entry of the page before.
- **Filters** (`core.AuditFilter`) all hold together. `Changes` and `Kinds` become a set of actions; an action outside `core.AuditActions` is found only without them, or with every kind of change.
- **`Subject`** is by the thing's own id. **`Resource`** is by kind and uid, and for boards, folders, contact points and saved queries it means the thing that has the uid now, in whichever area and
  deleted or not: the entries with its id, and of those without an id the ones since it was made, but no `*.uid.free`, which is about the thing before. Without such a thing nothing is found.
- **The same for everybody** who asks.
- **After 5 s** a read ends; `store.IsTimeout` tells it.

| Filter | Index, read from its end |
|---|---|
| none, or a time | the primary key |
| change, kind | `audit_events_action`, for each action by itself: a rare one isn't looked for through all others |
| person, token | `audit_events_actor`, `audit_events_token`; with a change or a kind `audit_events_actor_action`, `audit_events_token_action` for each action |
| subject, resource | `audit_events_subject`, `audit_events_resource` |

Other filters are checked on the rows found. So with any one filter, or a person or token with changes and kinds, a page costs with the months that are kept and the actions asked for, not with the number of
entries. **Two filters that seldom meet cost more**, such as `Resource` a user who signs in often with somebody else as the person: all entries about that user are looked through, up to the 5 s. Measured with 3 million entries on PostgreSQL 16,
a page of 50, all in memory: at most 4 ms with 13 months, 20 ms with 84; the first read of a new connection took 23 ms and 103 ms. Of 13 months a page reads at most 1,500 blocks (`TestAuditPageCost`;
`DASH_AUDIT_ROWS` sets the number of entries).

## Answering

`auditlog.Service` turns stored entries into answers, for `GET /api/dash/v1/audit` and `GET /api/dash/v1/audit/{id}` (`gateway/auditlog.go`, permission `audit.read`; [for programs](../api/audit-log.md)).
Everything goes through `views`, the one place that decides what may be said, the export too.

- **Names are those of now**, read in the snapshot of the page by one statement (`AuditThings`). An entry without a subject goes by its uid, if the thing that has that now is older than the entry.
  Of an `*.uid.free` without one nobody can tell.
- **`exists`** is left out for annotations, secrets, data keys and instances of alerts: no statement looks them up, so nobody can say; and of an entry without a subject that may be about an earlier thing with the uid. A new kind needs its place in `AuditThings` or there (`names.name`).
- **Everything is told**, of Personal areas too, and the same to everybody who may read the log. `owner` says whose Personal area a thing is in now, or was in when it was deleted.
- **Read as the server.** The database hides other people's Personal rows from the caller. So `AuditThings`, `AuditFacts`, `AuditSubjectOf` and `LeaverBoards` run in `OrgTx.asSystem`, which sets the viewer for that one read and puts it back. The transaction is bound for the caller, so it is refused
  for the local principal once sign-in is on, and the routes answer as signed out (`TestAuditKeepsSignInGuard`). Nothing else may use `asSystem`; `systemStatements` has its statements.
- **Entries from before** have no diff of what was personal then. A deleted saved query leaves no row; its name is the title in its `saved_query.delete`, if that has a diff, and its `owner`, if the area there is `personal`, who deleted it: nobody else can.
- **Facts** are those of the board's history (`board_versions.changes`), of versions written in private too.
- **Values** are the members of the diff that `core.AuditValues` lists for the action.
- **Every diff is masked again** (`core.MaskAuditDiff`), for entries from before the mask.
- **Labels are masked as the API of their own thing masks them**, by the organisation's [redaction policy](redaction.md) of now, for everybody and in old entries too (`auditlog/mask.go`): the conditions in the scope
  of a silence by `silences.Scope.Masked`, which the silences use as well, and the names of alert rules and incidents. An alert that a silence names is stored as a hash over its labels, which a guess could confirm: it always reads `[redacted-hash]`.
  What their own API shows as it is stays so here: the spec of a rule, the routes of the notification policy with their quiet hours, templates, annotations and the reason of a silence; of contact points see [the mask](#the-mask).
- **If the policy can't be used**, as a newer release wrote it, every entry about a silence is withheld (the only ones that ever are), and rules and incidents have no name. The rest of the log is answered: it says who changed the policy. If the database
  fails to give the policy, the whole answer is a 503. Nothing is ever shown unmasked instead.
- Tokens have a name until 90 days after their end.

## The export

`GET /api/dash/v1/audit/export` (`gateway/auditexport.go`, `auditlog/export.go`) writes the entries of a filter as a file.

1. It writes `audit.export` and commits it. Only then it reads, so nobody reads the log unseen, and it reads what is older than that entry.
2. It reads the first page before the answer begins, so that what is wrong then is still a 503.
3. `AuditPages` gives page after page through `views`, each in a transaction of its own, so a slow reader holds no connection to the database, and names are those of the moment the page is read. A page has 500 entries at most and ends
   sooner when its diffs take 1 MB as they are stored, which is compressed (`AuditEntriesWhole`): the size is known without reading them. Measured with 50,000 entries and 40 diffs of 2 MB, which hardly compress: at most 6 MB in memory. Diffs that
   compress to a tenth take more: with 300 of 340 KB a page held 9 MB and the process less than 30 MB.
4. The thing that a filter by `resource` means is looked up once, with the first page (`AuditSubjectOf`). Later pages go by its id, so none of its entries is lost when it leaves Shared or its uid goes to another thing; what may be told is decided
   anew at each page.
5. Each entry is written by itself and each page is flushed. A piece has 30 s to be taken and the whole an hour; each read has the 5 s of any other.
6. Before each page that follows, `stillMay` (`gateway/recheck.go`, which the live feed of alerts uses too) asks again for the session or the token, the organisation and `audit.read`, as for a new request. If the answer is no, or nobody can say, the export is cut. What
   another server changed is noticed within 2 s, as everywhere; while the database doesn't answer, what it said in the last minute holds.

**An export that can't go on is cut.** The answer has begun by then, so no status could say it. Either way its place is free at once; one runs at a time for each server.

- The file says it by itself: both forms end with a line that has the number of entries, and a cut one lacks it.
- The handler ends the connection (`http.ErrAbortHandler`). To HTTP/1.0, which some proxies speak to the server, that is how any answer ends, so there the connection is reset (`cutOff`).
- The log says `audit_export_cut` with a `reason`: `stopped_reading`, `server_stopping`, or `failed` with the error. It says nothing when whoever asked went away.
- **A server that stops cuts a running export at once** (`Deps.Stopping`, `zipped.endWith`), also one that waits for its caller, so it holds no roll up. The caller goes on with `before`.

A `Sec-Fetch-Site` of `cross-site` or `same-site` is refused, since the check for other sites lets every GET pass, and this one writes. `none` may ask, as for writes: somebody typed the address or kept it. Programs don't send the header.

## The copy

With `audit_copy` on ([for operators](../operations/audit-copy.md)) every server runs an `auditlog.Copier` (`auditlog/copy.go`), which looks every 5 s, and every second while there is more:

1. It reads [`audit_export_cursors`](database.md#schema-migration-60) (`store/auditcopy.go`): the mark, up to which all is sent or skipped, and whether somebody sends or it is to wait.
2. It takes the claim for 60 s, by the database's clock. Whatever changes the cursor then holds only while the claim is its own; else it is `core.ErrFenced`, and another server goes on.
3. It skips what is older than `max_age`, in one step, and counts that in the same transaction: up to 100,000, or 1 if that takes more than 5 s.
4. It reads the next entries with `AuditLinks` (500, or 1 MB of diffs) and tells them by `views`, in one snapshot that ends before anything is sent. `copyLine` fills a struct of its own, so a new field of a view isn't in the copy before somebody puts it there, and in `docs/operations/audit-copy.md`.
5. It renews the claim, sends (`internal/otlplogs`, 10 s), and moves the mark. After a 413 a request has half the bytes, and after each that is taken twice as many again. Only a 200 in OTLP's form that came whole counts as taken, since a mark that has moved can't be taken back. The claim then runs on for a second, which holds the pace for all servers.

- **Nothing is missed:** `at` is given under the audit lock, which is held until the commit, and always rises. So once an entry can be seen, all before it can, and the mark needs no more than its time.
- **Nothing waits for it:** it takes none of the log's locks, and no transaction is open while it sends.
- **A failure** is kept in the cursor: `failures`, `retry_at`, and `failing_since` from the first one on. They go when the mark moves by sending, or when nothing is left after skipping.
- **A line that is refused** (`Copier.pass`): the request is halved until one line is refused alone, and the next ones are tried one by one, at most 10. Only when one of them is taken are those before it skipped, after another try, and the mark goes past it. So a source that refuses everything loses nothing. What a round has found out is in `Copier.doubt`, and the next one goes on from there without sending again what was taken. That is in the server's memory and not in the cursor: a server that takes over, or one that was started anew, begins with the whole batch. Between two requests of a round there is a second, as between two batches; a server that stops in it gives the claim back.
- **Without a redaction policy that can be used** entries about silences, rules and incidents wait, and so does whatever else `views` withholds: a line can't be mended later.
- **How it goes** is told by `auditlog.Service.AuditCopy` (`GET /api/dash/v1/audit/copy`, permission `audit.read`, [for programs](../api/audit-log.md#the-copy-of-the-log)), from the cursor alone. `last_error` never gets out: `core.AuditCopyFaultOf` makes one of eight words of it. A new error of `otlplogs` or `pushto` needs its place there, and `TestAuditCopyFaults` the error.
- **After an hour** of waiting the [watchdog](alert-watchdog.md) warns.

## A new action

1. Add it to `core.AuditActions`, with its kind of resource and its kind of change. An integration test whose database has an action that isn't there fails; names
   that begin with `test` are for tests.
2. Add it to `AuditAction` in `api/openapi.yaml`, a new kind to `AuditKind`; `TestAuditEnums` compares them.
3. Use the audit helper of the package. In `boards`, `contacts` and `savedqueries` the subject is a parameter; `uuid.Nil` is for a kind that has none.
4. Put no secret into the diff, and only what may be read by every administrator. Labels of alerts are masked by the redaction policy wherever they are shown: if the diff has some, `auditlog/mask.go` must mask them.
5. Give it its sentence on both sides: in `client/src/i18n/messages.audit.ts` for the page and in `auditlog/words.go` for [the copy](#the-copy), and in `wire/fixtures/audit/sentences.json` with a name and without. `TestAuditSentences` and `sentences.test.ts` fail until all three agree.

| Kind of change | For |
|---|---|
| `create`, `change`, `delete`, `restore` | what people make |
| `alert` | silences, acknowledgements, incidents, test messages |
| `access` | sign-in, sessions, refusals, exports |
| `system` | keys and retention |

## A new route

`auditRoutes` (`server/cmd/pulsus-dash/auditroutes_test.go`) has every route that isn't a GET, and the GETs that write an entry; `auditCommands` has every command that `run` takes. `TestAuditRoutes` and `TestAuditCommands` fail for one that isn't there. Enter a new one as

- `changes(…)` with the actions that it can leave, and add what it does to `auditSteps` or the list that it belongs to, or to `commands`, in `auditcomplete_itest_test.go`;
- `reads(…)` with the reason why it changes nothing that is kept, and in `auditReads` a body that it answers;
- `own`, only for a preference that nobody else sees.

`TestAuditEveryChange` carries out each step against a whole server, as a person and with a token, and a few as anybody while there is no sign-in. It compares

- the entries: action, resource, subject, version, who, with which token, from which address, by which request;
- **the rows that change**, by a trigger on every table: the step names each one and, of a row that was there, the columns that somebody decides about: `~users:$user(display_name)`. So a second change beside the first is told, whatever entry is there,
  in the same row too. With `DASH_AUDIT_ROWS_OUT=1` and `-v` the test's log has what each step changed, in the form of `rows`, and what its entries say. Read it before you enter it;
- **what the diff says** with those rows: a patch, applied to what was, has to give what is, and each member of an object has to be as the row is. What changed and no entry tells is an error, and so is what an entry tells and nothing changed;
- that all of a step, its rows and its entries, is in one transaction.

**Where a column is told** is in `auditTables` (`auditdiff_itest_test.go`), and a new column of its tables has to be entered there: in `tells` with the member of the diff, in `acts` with the actions that say it by themselves, or in `rest` if nobody decides about it.
A table whose rows only follow from what is told is in `auditFollows`. A member of a diff that no column has is in `auditAlso`, with what it has to be.

First it tries the step in every way that must leave nothing: by somebody who may not, of something that isn't there, with an old version, with a wrong body, and while the log takes no entry, which must undo the change. What only reads must answer and change nothing; `unanswered` has those that can't here, and why.

**What may change without an entry** is in `unrecorded`, and in `byServer` for what a server does for itself (`store.WithSystem`): evaluating, delivering, opening incidents. In the transaction of a request the same tables are held to the step, and who took or resolved an incident (`byPeople`) needs an entry whoever writes it. In a transaction in which the server makes a key of its own only the rows of keys are excused. A new table is held to an entry without being entered anywhere.

**What it doesn't see:**

- a change that no step, command or server makes in the test: a route that changes something only with a certain body needs a step for it;
- the members that `auditAlso` has without a check, and columns in `rest`, but for what lists show of a board or a rule (title, tags, kind), which is held to the newest version: a writer's own test has to hold them. `TestPolicyAudit` holds which routes and inhibition rules changed, `TestSilenceEndWindowOrAll` what was ended of a silence;
- what isn't told on purpose: e-mail addresses, and what rules of the redaction policy look for;
- `TRUNCATE` and dropped partitions, which fire no row trigger;
- the first `migrate`: it makes the organisation and its tenant before anybody can read a log, and leaves no entry.

## Tests

`TestMaskAuditDiff`, `TestAuditActionsList` (`server/internal/core`); `TestAuditHashNewFields`, `TestAuditMaskBeforeLock`, `TestAuditHashStored`, `TestAuditHashForm`, `TestAuditMatchOfOld`, `TestSpelled`, `TestMigration57`, `TestMigration57BesideWriter`, `TestAppendOnly`
(`server/internal/store`); `TestAuditFilterPersonAndKind`, `TestAuditFiltersAgainstModel`, `TestAuditEntry`, `TestAuditPageCost` (reading); `TestAuditOnlyAdministrators`, `TestAuditPersonalTold`, `TestAuditOldPersonalEntries`, `TestAuditKeepsSignInGuard`, `TestAuditOpensNothingElse`, `TestAuditReusedUid`, `TestAuditAnswers`, `TestAuditQuery`, `TestAuditEnums`, `TestAuditAddress`, `TestAuditAddressEverywhere`, `TestAuditCheckRoute` (`gateway`); `TestAuditCheck`, `TestAuditCheckOld`, `TestAuditCheckBeside`, `TestAuditCheckMany`, `TestAuditCheckBefore`, `TestAuditCheckLate`, `TestAuditCheckBetween`, `TestAuditCheckAllAnew`, `TestAuditCheckExpect` (`auditlog`); `TestAuditCheckCommand` (`cmd/pulsus-dash`); `TestAuditActionsListed` (`storetest`); `TestAuditSubjects` in `boards`, `contacts` and `savedqueries`; `TestAuditMasksEmail` in `contacts`; `TestAuditSilenceMasked` in `silenceapi`; `TestAuditExport` in `auditlog`; `TestAuditRoutes`, `TestAuditCommands`, `TestAuditEveryChange`, `TestServeStopsBesideExport` and `TestServeWritesRefusalsAtStop` in `cmd/pulsus-dash`; `TestHeaviest`, `TestGatherNamesTheTarget`, `TestGatherBounds`, `TestGatherKinds` and `TestGatherRun` in `auditlog`; `TestRefusalsTakeNoLock` and `TestRefusedSignInNamesNobody` in `gateway`; `TestAuditExportAccess`, `TestAuditExportThing`, `TestAuditExportForms`, `TestAuditExportRefused`, `TestAuditExportBrokenOff`, `TestAuditExportHTTP10` and `TestAuditExportStopping` in `gateway`, whose other tests compare every answer with the export of the same filter.

## Designs

ENT-017 and ENT-018 in [11](../../designs/product/11-enterprise.md); §4.7, T11-013 and T11-017 in [T11](../../designs/technical/T11-postgres-schema.md).
