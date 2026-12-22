# Secret store

The secret store keeps the credentials of contact points (webhook URLs, tokens, passwords) so that
nobody can read them back: not through the UI, the API, the logs, the audit log or an error
message (ALR-062, [T18-019, T18-020, T18-030](../../designs/technical/T18-security.md#48-secrets-handling)).
It is the Go package `server/internal/secrets`; its SQL lives in `internal/store`
([database, migration 10](database.md#schema-migration-10)). Contact points
([#572](https://github.com/digitalis-io/pulsus-dash/issues/572); their API is
[#600](https://github.com/digitalis-io/pulsus-dash/issues/600)) are its first owner, and each
organisation's delivery group key is stored here too. The key it
depends on is configured as in [the KEK runbook](../operations/secrets-kek.md).

## Model

| Item | What it is |
|---|---|
| KEK | The key-encryption key: 32 random bytes the operator mounts as a file (`kek.key_ref`). It never touches Postgres. Its id is `file#` and the first 16 hex digits of HMAC-SHA256(key, `"pulsus-dash kek id v1"`); the id names the key without revealing it |
| DEK | A data-encryption key: 32 random bytes per organisation, stored in `data_keys` wrapped by the KEK as nonce(12) ‖ AES-256-GCM(dek) = 60 bytes, with AAD `"pulsus-dash dek v1\0"` ‖ org ‖ dek id. A DEK copied to another organisation or id does not unwrap |
| Secret | One value in `secrets`, sealed with AES-256-GCM under the organisation's active DEK, a fresh 12-byte nonce per seal, and AAD `"pulsus-dash secret v1\0"` ‖ org ‖ u16 length ‖ owner table ‖ owner id ‖ u16 length ‖ field |
| Owner | The row a secret belongs to (`contact_points`, or `orgs` for organisation-owned keys such as the delivery engine's [group key](webhook.md#the-body)) and a **stable** field key (`^[a-z0-9][a-z0-9_.-]{0,99}$`, for example `hook.url`; never an array index, which would move when an item is removed) |

The AAD binds a ciphertext to its organisation, owner row and field: a row copied to another
organisation, moved to another owner or field, or whose stored `aad` text is edited, fails to
decrypt (`ErrBinding`). The `aad` column is diagnostic only; decryption recomputes the AAD from the
owner the caller read from its own row.

AES-256-GCM is Go's `crypto/cipher`, which is the Go FIPS 140-3 module when the binary is built or
run with `GOFIPS140`.

**DEK rotation.** The first write in an organisation creates its DEK. A write that finds the active
DEK older than 90 days makes a new one, retires the old one (`retired_at`) and uses the new one.
Secrets under a retired DEK stay readable and move to the active DEK when they are next replaced
(T18-020 "lazily on write"). Concurrent creators serialise on the unique index `data_keys_active`:
the loser's insert does nothing and it uses the winner's key. Only the primary KEK
(`kek.key_ref`) ever wraps a new DEK; `kek.extra_key_refs` only unwrap, so a replica that has
already switched its primary never wraps with the old key.

**KEK rotation** (`internal/secrets/rewrap.go`; the operator's side is
[the runbook](../operations/secrets-kek.md#rotating-the-kek)). A re-wrap replaces `wrapped_dek` and
`kek_ref` of a `data_keys` row together and never the DEK, so secrets, AADs and cached DEKs stay
valid.

| Function | What it does |
|---|---|
| `Rewrap(ctx, app, maint, ring, actor)` | wraps every DEK, retired ones included, with the primary. Enumerates on the `pulsus_maint` pool (`secrets_data_keys`), writes on the `pulsus_app` pool in one transaction per organisation: lock the rows (`FOR NO KEY UPDATE`, so secret writes go on), unwrap, wrap, prove that the new wrapping opens to the same DEK, compare-and-set on `kek_ref`, then one `secret.kek_rewrap` audit event per former KEK. A key that the primary already opens is not wrapped again; a wrong `kek_ref` is corrected (`Relabelled`, one `secret.kek_relabel` event each). A DEK that no configured KEK opens is reported (`Unreadable`: the KEK it names is not configured; `Damaged`: it is) and left as it is. An organisation that fails is reported (`Failed`) and the others go on. Ends with a census: `Remaining` |
| `Census(ctx, maint)` | DEKs per KEK id |
| `CheckRetired(ctx, app, maint, ring, kek, grace)` | opens every DEK twice, `grace` apart, and counts those that the KEK opens, whatever their label; `ring` must have the KEK. Each count runs in a `store.LiveTx` on `maint`: a transaction on the live primary holding a random advisory lock, which every `app` transaction that reads DEKs must see. After the first count it records the transactions open in the database, of every role (`LiveTx.OpenTransactions`: the `virtualxid` locks of `pg_locks`, which need no privilege); the second runs only when all of them have ended and none is prepared (`LiveTx.StillOpen`). Only `Safe()` clears the KEK |
| `Recover(ctx, app, maint, ring, opts, actor)` (`recover.go`) | retires the active DEKs that a lost KEK wraps, or one damaged DEK named by its id, with a `secret.dek_retire` audit event each. Refuses a configured KEK (`ErrKEKConfigured`), a DEK that any configured KEK opens (`DataKeyOpensError`, which names the KEK; with a lost KEK such DEKs are skipped and reported in `Opens`) and ids nothing matches (`ErrNoDataKey`). Reports the server-made keys sealed under those DEKs; with `ReplaceServerKeys` it deletes them in the same transaction (`secret.delete`) |

**Server-made keys.** `GroupKeyField`, `InstanceKeyField` and `VAPIDKeyField` name the organisation
secrets that the server makes and nobody can enter again; `Recover` replaces only these. A new
organisation secret of this kind must be added to `serverKeyFields`.

**What opens a wrapping decides, never its label.** `kek_ref` names the KEK that should open a DEK, and
reads and writes use that one. After a partial restore it can be wrong, so these functions all ask
`Keyring.openAny`, which tries every configured KEK, before they call a DEK damaged, lost or unneeded.

**Caches of server-made keys.** Nothing may assume that such a key never changes. The group key and the
key a delivery signs with are read from their rows each time. `push.PublicKey` caches the derived
public key by the secret's ref, read on every call. The history routes cache only the instance key's
ref and drop it when the row is gone; that one request answers 503.

A write always opens the active DEK's stored wrapping, never the cached DEK. It fails with
`ErrKEKUnavailable` when this process does not have the KEK and with `ErrBinding` when the wrapping is
damaged: a value sealed under the cached DEK would be unreadable once the cache expired. It never
retires that DEK itself. Reads use the cache.

## Wire contract

Four components in `api/openapi.yaml`, referenced by the contact point routes:

| Component | Shape | Meaning |
|---|---|---|
| `SecretValue` | `{"value": "…"}`, 1 to 16384 bytes | set or replace |
| `SecretKeep` | `{"keep": true}` | keep the stored value |
| `SecretStatus` | `{"set": true, "last4": "e-17", "rotated_at": "…"}` | the only read form; closed, never a value |
| `SecretInput` | one of `SecretValue`, `SecretKeep`, `SecretStatus` or `null` | the write form of a secret field |

| Input | Operation |
|---|---|
| field absent | keep |
| `{"keep": true}` | keep |
| any `SecretStatus` echo | keep: `{"set": true, …}` keeps the stored value; `{"set": false}` creates nothing and deletes nothing |
| `{"value": "…"}` | set (a new secret) or replace (same ref, new value, new `rotated_at`) |
| `null` | clear: the row is deleted |

A client can therefore send back what it read and change nothing. `last4` is the last four
characters of a value of 16 characters or more, and absent for shorter values (a short value's
last four would reveal most of it) and for a slot whose value ends in a credential
(`notify.SecretSlot.NoLast4`, sealed through `Input.WithoutLast4`: the [Teams](teams.md#settings)
Workflows URL, which ends in its signature, #755).

**System values.** `secrets.SystemValue(v)` is a set made by the server itself, never decoded from
JSON, for system-owned secrets such as an organisation's delivery
[group key](webhook.md#the-body) (owner `orgs`, field `notify.group-key`). Its row keeps no
`last4` (`NULL`), so no part of a key is stored in clear; user secrets keep `last4` as above.

**Organisation secrets created on first use.** `notify.EnsureOrgSecret` (and `EnsureOrgSecretTx`
inside a caller's transaction) makes sure an organisation-owned slot holds a value, using
`Store.CreateIfAbsent`. That insert is `ON CONFLICT DO NOTHING`, so replicas racing on first use
keep one value, and only the winner appends `secret.create`. The row keeps no `last4`.
`CreateIfAbsent` refuses to run after the transaction has appended an audit event
(`ErrLockOrder`). The slots created this way are the history routes' instance key
(`alerting.instance-key`, through `EnsureOrgKey`) and the push integration's VAPID key
(`alerting.push.vapid`: the hex of a P-256 scalar, [push](push.md#the-vapid-key), #662).

Invalid input is an `*InputError` whose `Error()` is `secrets: invalid input (<key>)` and never
carries the value:

| Key | When |
|---|---|
| `secret.invalid_form` | not one of the forms above (`{"value": "x", "keep": true}`, `{"keep": false}`, `{"set": "yes"}`, `{"set": null}`, a string, a number) |
| `secret.empty` | `{"value": ""}` |
| `secret.too_long` | more than 16384 bytes |
| `secret.not_utf8` | the value is not valid UTF-8 |
| `secret.value.nul` | the value contains U+0000 (Postgres text cannot hold it in `last4` or `aad`) |

**Error mapping for owners' routes** (existing `ErrorCode` values; `fields[].pointer` is the field's
JSON pointer):

| Error | Status | `code` | Detail |
|---|---|---|---|
| `*InputError` | 422 | `invalid` | `fields[].message_key` = its key |
| `ErrDisabled` (a set without a KEK) | 503 | `unavailable` | `hint.reason: secret_store_unconfigured` |
| `ErrKEKUnavailable`, `ErrBinding` | 500 | `internal` | message `the secret cannot be read; re-enter it`, no detail |

## Using the store

```go
s := secrets.New(db, ring, logger) // ring nil: the store is disabled
```

### Writing: `ApplyAll`

```go
refs, err := s.ApplyAll(ctx, tx, actor, secrets.OwnerRow{Table: "contact_points", ID: id}, inputs)
```

`inputs` maps each secret field of the owner to its decoded `secrets.Input` (an `Input` decodes
itself from JSON; its zero value is keep). `ApplyAll` returns the ref (`secret_ref uuid`, T11-004)
of every field that has a secret afterwards; the owner stores them in its own row. On error the
caller rolls the whole transaction back.

**Preconditions:** the caller has locked its owner row (`SELECT … FOR UPDATE`) in `tx`, and has
not appended an audit event in `tx` yet. `ApplyAll` after `AppendAudit` returns `ErrLockOrder`
and writes nothing.

The contract for an owner write (the [contact points API](contact-points.md#writes-concurrency-and-errors), #600):

1. `SELECT … FOR UPDATE` the owner row.
2. One `ApplyAll` with every secret field of the request.
3. Write the owner row with the returned refs.
4. Append the owner's own audit event.

`ApplyAll` validates everything first (owner table, field names, inputs; `ErrDisabled` for a set
without a KEK) and runs no SQL until then. It writes one audit event per change, after all its
locks: `secret.set` (inserted), `secret.replace` (replaced in place) or `secret.delete`, with
resource kind `secret`, resource id the ref, and diff
`{"owner_table", "owner_id", "field", "kind": "inline", "dek_id"}`, never `last4`, the value, the
nonce or the ciphertext. A keep writes nothing.

### Lock order

Every secret write path (`ApplyAll`, `DeleteOwner`) takes its locks in one order, all held to
commit:

1. the owner row (the caller's `FOR UPDATE`);
2. the owner key, an advisory lock (it also serialises a caller that forgot its row lock);
3. one slot key per input field, keep included, in ascending byte order of the field;
4. the organisation's audit lock, last and once, when the events are appended.

Two writers of one owner serialise on the row and owner key before any slot, so their field
subsets cannot cross. Writers of different owners share no secret lock and take the audit lock
last. Two first writes to one field: the first inserts (`secret.set`), the second replaces it in
place after the first commits (same ref, `secret.replace`). A keep is serialised with a clear, so a
kept ref is never deleted before the keeping transaction commits.

### Reading: `Statuses`

```go
st, err := s.Statuses(ctx, tx, "contact_points", id) // map[field]secrets.Status
```

`Status` (`{set, last4, rotated_at}`) is the only read form. It works without a KEK.

### Deleting the owner: `DeleteOwner`

`DeleteOwner(ctx, tx, actor, owner)` clears every stored field of an owner row, with the same
precondition and lock order as `ApplyAll`, and returns how many secrets it deleted. Call it before
hard-deleting the owner; otherwise only orphan ciphertext remains.

### Sending: `GetForUse` and `Use`

```go
p, err := s.GetForUse(ctx, tx, ref, secrets.Owner{Table: "contact_points", ID: id, Field: "hook.url"})
err = p.Use(func(b []byte) error { /* build and send the request */ })
err = secrets.UseAll([]secrets.Plain{p1, p2}, func(bs [][]byte) error { … })
```

`GetForUse` is the only decrypting path (T16-022). The owner is the one the caller read from its
own row. Failures are logged at `warn` (`secret not usable`, with `org`, `secret_id`,
`owner_table`, `field`, `err`) and returned:

| Case | Error |
|---|---|
| no such ref in the organisation | `ErrNotFound` |
| the row's owner or field differs from the caller's, its `aad` text differs from the recomputed one, or its kind is not inline | `ErrBinding` |
| its DEK is wrapped by a KEK this process does not have | `ErrKEKUnavailable` |
| the DEK does not unwrap, or the value does not open | `ErrBinding` |
| no KEK and the DEK is not cached | `ErrDisabled` |

A `secrets.Plain` prints `[redacted]` in every form (`%v`, `%+v`, `%#v`, `%s`, `%q`, `slog`, JSON,
text) and has no accessor. Its bytes exist only inside `Use` or `UseAll`, which may run once; the
bytes are zeroed when `fn` returns and a second call returns `ErrUsed`. Strings `fn` builds from
the bytes cannot be zeroed; build none where you can.

**What leaves `Use`.** Nothing `fn` produces, no error text and no panic value, ever leaves
`Use`/`UseAll`. A failed `fn` becomes a `*secrets.SendError` whose `Error()` is
`send failed: <Detail>`, fixed text plus at most one number. A panic is recovered, its value
dropped unread, and returned as class `internal` with `Stack()`: the frames as
`function file:line` lines from `runtime.Callers`, never a goroutine dump (which prints argument
words). `SendError` keeps nothing of `fn`'s error: only its class, the status numbers and which of
`context.Canceled`, `context.DeadlineExceeded`, `os.ErrDeadlineExceeded` and `ErrBodyTooLarge`
the chain held. So `errors.Is(err, context.DeadlineExceeded)` works, `errors.As` reaches only a
copy of the `*HTTPStatus` numbers, there is no `Unwrap`, and every `fmt` verb (`%v`, `%+v`,
`%#v`, `%s`, `%q`, `%x`) prints only `Class`, `Status`, `RetryAfter` and `Detail`. The keyring,
the DEK cache and an `Input` likewise print no key or value bytes in any form.

| # | `fn` returned | Class | Detail |
|---|---|---|---|
| 1 | `*secrets.HTTPStatus{Code, RetryAfter}` | `http_status` (`Status`, `RetryAfter` set) | `receiver answered HTTP <Code>` |
| 2 | `secrets.ErrBodyTooLarge` | `body_too_large` | `response body too large` |
| 3 | `context.Canceled` | `canceled` | `send cancelled` |
| 4 | `context.DeadlineExceeded` or a `net.Error` with `Timeout()` | `timeout` | `receiver did not answer in time` |
| 5 | `*net.DNSError` | `dns` | `receiver host name did not resolve` |
| 6 | `ECONNREFUSED` | `connect_refused` | `receiver refused the connection` |
| 7 | `ECONNRESET`, `EPIPE`, `io.ErrUnexpectedEOF` or `io.EOF` | `connection_reset` | `receiver reset the connection` |
| 8 | a TLS or certificate verification error | `tls` | `TLS handshake with the receiver failed` |
| 9 | anything else | `internal` | `internal error during send` |

The first match wins, and only typed inspection (`errors.Is`, `errors.As`) is used. A
`connection_reset` is transient: a delivery retries it like a timeout.

**The send contract (#572).** Every send, by a delivery worker (test sends included: the API
enqueues a `kind=test` job, [contact points](contact-points.md#test-send)), runs inside
one `UseAll` over the integration's secrets. `fn` returns `*HTTPStatus` for a non-2xx answer,
`ErrBodyTooLarge` for a body over its limit, or the transport error as it is. Logs and attempt
rows keep only `SendError.Class`, `Status`, `RetryAfter`, `Detail` and, for panics, `Stack()`;
never `fmt` of any other error from the send path. A worker's own per-job `recover` logs a fixed
message, the job id and `secrets.Frames()` (the caller's frames, same format), never the panic
value or a goroutine dump. Receiver body text is never returned, logged or stored. A test send
(T16-028) answers only the HTTP status, the content kind, the response length in bytes and the
`SendError` class or success. The content kind is `secrets.ContentKindOf(header)`, one of `json`,
`text`, `html`, `xml`, `other` or `none`, never the header's own text.

`golangci-lint` (`forbidigo`, message `secrets-stack`) refuses `debug.Stack` and `runtime.Stack`
in `internal/secrets` and in the delivery send paths, `internal/notify` and `internal/egress`
([alert delivery](alert-delivery.md#secrets)).

`secrets.Redact(text, values)` replaces each value (raw, query- and path-escaped, standard and
URL-safe base64), then applies the [log scrub rules](#log-scrubbing). It is defence in depth only.

## DEK cache

Unwrapped DEKs are cached per `(org, dek_id)` for at most 1 hour from the unwrap, 4096 entries,
least recently used first out, under one mutex. Expired and evicted keys are overwritten with
zeros (best effort: the Go runtime may have copied them). There is no plaintext cache. After a KEK
is removed from the configuration, its cached DEKs keep serving reads until they expire (T18 §9, at
most 1 hour). The store is shared by all goroutines; `ctx` cancels the SQL in flight.

## Disabled store

Without a `kek` block, `serve` starts, logs `secret store disabled: kek.key_ref is not set` at
`warn`, and the store is disabled: a set answers `ErrDisabled` (503
`secret_store_unconfigured`), `GetForUse` answers `ErrDisabled`, and keep, clear, `Statuses` and
`DeleteOwner` work.

## Log scrubbing

Every log record passes a scrub handler (`internal/telemetry`, both formats) before it is written.
It rewrites the message and every string, `error` and `fmt.Stringer` attribute, in groups too,
with these rules in order:

| # | Pattern | Becomes |
|---|---|---|
| 1 | credentials in a URL: `scheme://user:pass@` | `scheme://[redacted]@` |
| 2 | `Bearer <token>` (any case) | `Bearer [redacted]` |
| 3 | `authorization`, `password`, `passwd`, `secret`, `token`, `api_key`/`api-key`/`apikey` followed by `:` or `=` and a value | the key, the separator, `[redacted]` |
| 4 | a chat incoming-webhook path `/services/<ID>/<ID>/<token>` | `/services/[redacted]` |

A `Plain` is redacted by its own `LogValue` before the handler sees it. `serve` also sets
`RLIMIT_CORE` to 0 at start-up (logged at `warn` if it cannot), so a crash leaves no core dump
holding keys.

## Limits

| Limit | Value |
|---|---|
| Value | 1 to 16384 bytes of UTF-8 without U+0000 |
| Field key | `^[a-z0-9][a-z0-9_.-]{0,99}$` |
| Owner tables | `contact_points`, `orgs` (migration 11) |
| DEK age before rotation | 90 days |
| DEK cache | 4096 entries, 1 hour |
| Extra KEKs | at most 4 |

Out of scope here: KMS, Vault Transit and external secret-manager references
(`kind` other than `inline`), the background re-encryption of secrets under retired DEKs, and
metrics for unwrap failures (they are logged).

## Tests

`internal/secrets` unit tests cover the formats, the keyring, input decoding, `Plain` and
`SendError` (`unit:secret-redaction`, with the scrub handler's test in `internal/telemetry`), and
the cache bounds. `secretstest.AssertAbsent` checks the raw, `%x`, `%X`, `%q`, query- and
path-escaped and base64 forms of a value against logs, rows and responses. The itests
(`make itest`) include `itest:secret-write-only` (`TestSecretWriteOnly`) and
`itest:secret-aad-binding` (`TestSecretAADBinding`), the lock order, and the concurrent first
writes, field subsets and keep-versus-clear races against a fake owner table.
`itest:secret-kek-rotation` is the KEK rotation: `rewrap_itest_test.go` (replicas of neighbouring
phases reading and writing together, a write with the old KEK beside a re-wrap, an interrupted run,
a damaged DEK, a lost KEK and its server-made keys, a wrong label, a stuck organisation, another
database, a standby or an unseen transaction),
`TestDeliveryAfterKEKLoss` in `internal/notify` (a notification arrives after the documented
procedure), `TestKeyScanMaintOnly` in `internal/store`, and the three commands in
`cmd/pulsus-dash/secretscmd_itest_test.go`.

## Designs

T18-019, T18-020 and T18-030 in [T18](../../designs/technical/T18-security.md); T11-002, T11-003,
T11-004, T11-017 and §4.7 in [T11](../../designs/technical/T11-postgres-schema.md); T16-022 and
T16-028 in [T16](../../designs/technical/T16-alert-evaluator.md); T19-010 in
[T19](../../designs/technical/T19-deployment.md);
[ADR-0015](../../designs/adr/0015-go-bff.md), [ADR-0006](../../designs/adr/0006-pulsusdb-and-postgres.md),
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) (delivery workers on every
replica read secrets).
