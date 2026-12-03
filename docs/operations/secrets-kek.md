# The secret store's key-encryption key (KEK)

Contact point secrets are encrypted at rest with per-organisation data keys (DEKs), and the DEKs
are stored in Postgres wrapped by one key-encryption key (KEK) that never enters the database
([secret store](../server/secrets.md), [T18-019](../../designs/technical/T18-security.md#48-secrets-handling),
[T19-010](../../designs/technical/T19-deployment.md)). This page covers creating, mounting,
configuring and backing up the KEK. This release supports a local key file only (`provider:
file`); KMS providers and the KEK rotation tooling come later
([#603](https://github.com/digitalis-io/pulsus-dash/issues/603)).

**A KEK is required while alerting delivery is enabled** (`alerting.delivery.enabled`, the
default; #617, T16-040). Every notification needs the secret store: the webhook URL is always a
secret, and each organisation's group key is sealed in it. Without `kek.provider`, `serve` and
`config check --for serve` exit 2 with `config: kek.provider: is required when
alerting.delivery.enabled is true (configure a KEK, or set alerting.delivery.enabled: false)`.
`migrate` never needs a KEK. An installation that sends no notifications sets
`alerting.delivery.enabled: false` (`PULSUS_DASH_ALERTING_DELIVERY_ENABLED=false`) and may run
without one.

## Generating the key

The key is 32 random bytes, written as standard base64 (one trailing newline is allowed):

```bash
umask 077
openssl rand -base64 32 > kek.key
```

Do not reuse a key between installations or environments.

## Mounting it

Store the file where only the server's user can read it, mode `0400`:

- Kubernetes: a Secret mounted as a file, for example at `/var/run/secrets/kek/key`, with
  `defaultMode: 0400`.
- A host or VM: a root-owned directory, the file owned by the server's user, `chmod 0400`.

A KEK can also come from an environment variable (`env:NAME`), but a file keeps it out of the
process environment and of crash reports.

## Configuration

```yaml
kek:
  provider: file
  key_ref: file:/var/run/secrets/kek/key
  extra_key_refs: []
```

| Key | Variable | Rule |
|---|---|---|
| `kek.provider` | `PULSUS_DASH_KEK_PROVIDER` | `""` (the default: the secret store is disabled; allowed only with `alerting.delivery.enabled: false`) or `file`. Anything else: `config: kek.provider: only file is supported in this release` |
| `kek.key_ref` | `PULSUS_DASH_KEK_KEY_REF` | a secret reference (`file:/absolute/path` or `env:NAME`). Required when the provider is `file` (`is required when kek.provider is file`); set without a provider: `needs kek.provider: file` |
| `kek.extra_key_refs` | `PULSUS_DASH_KEK_EXTRA_KEY_REFS` (comma-separated) | at most 4 references (`at most 4 references`), each checked as `kek.extra_key_refs[i]`; set without a provider: `needs kek.provider: file` |

**Primary and extra keys.** `key_ref` is the primary: it wraps every new DEK and unwraps. The
extra keys only unwrap DEKs that an earlier primary wrapped. A replica never wraps with an extra
key, so switching the primary on one replica cannot leave DEKs wrapped by a key that other
replicas are about to drop. Re-wrapping the existing DEKs under a new primary, and the procedure
for retiring an old KEK safely, are [#603](https://github.com/digitalis-io/pulsus-dash/issues/603);
until then, keep every key that ever was a primary in `extra_key_refs`.

Every key must decode to exactly 32 bytes (`config: kek.key_ref: must be 32 bytes,
base64-encoded`), and no two references may hold the same key
(`config: kek.extra_key_refs[0]: repeats another KEK`). A missing or unreadable file is
`config: kek.key_ref: cannot read file /var/run/secrets/kek/key`. No message contains key bytes.

`pulsus-dash config check --for serve` refuses a missing KEK while delivery is enabled and decodes
the keys the same way, without connecting to anything.

## Start-up

`serve` checks that a KEK is configured while delivery is enabled right after loading the
configuration, and reads the KEK after it has checked Postgres and before it listens:

| Situation | Behaviour |
|---|---|
| No `kek` block, `alerting.delivery.enabled` true (the default) | exit 2, `config: kek.provider: is required when alerting.delivery.enabled is true (configure a KEK, or set alerting.delivery.enabled: false)` |
| The key file is missing, unreadable or malformed | exit 2, the message above on stderr |
| No `kek` block, `alerting.delivery.enabled: false` | `warn` `secret store disabled: kek.key_ref is not set` and `alerting delivery disabled: no notification is enqueued or sent`; serve runs, writing a contact point secret answers 503 `unavailable` with `hint.reason: secret_store_unconfigured`, and a test send answers 409 `delivery_disabled` |
| The keys load | `info` `kek primary=file#3f9a0c1d2e4b5a6f extra=[file#…]` |

The ids are `file#` and 16 hex digits of an HMAC of the key: they identify a key (for example, to
check that every replica has the same primary) without revealing it.

`serve` also sets the core-dump size limit to 0 so that a crash cannot write keys or secret values
to disk; if the limit cannot be set, it logs `cannot disable core dumps` at `warn` and continues.

## Backing up the KEK

Back the KEK up **apart from** the database backups: a database dump holds only ciphertext and
wrapped DEKs, and the KEK alone holds nothing. Someone with both can read every secret; someone
with only one can read none. Keep the KEK in your secret manager or an offline vault with its own
access control and audit.

## Losing the KEK

Without the KEK, the stored secrets cannot be decrypted by anyone; this is by design (T19 §4.12).
Configure a new key as `key_ref` on every replica. What then works depends on what a request
needs.

**New writes** (setting or replacing a secret) need the organisation's active data key:

| Situation | A write |
|---|---|
| A running process still has the active data key cached (at most an hour after it last unwrapped it) | succeeds, sealed under that data key, whose wrapped copy only the lost KEK opens; it is unreadable once the cache expires, like the old secrets |
| The active data key is older than 90 days | succeeds: the write retires it without unwrapping it and makes a new data key under the new KEK; later writes in that organisation use the new key |
| Otherwise (the active data key is younger and not cached) | fails with `ErrKEKUnavailable` (`the secret cannot be read; re-enter it`), and nothing is stored |

**Old secrets**, sealed under data keys wrapped by the lost KEK, stay unreadable: a send that needs
one fails with the same error. They cannot be recovered; they must be re-entered, and a re-entry
succeeds only under the conditions of the table above.

**Recovery is not yet supported by a tool.** It will be a tenant-scoped
`pulsus-dash secrets recover` command
([#603](https://github.com/digitalis-io/pulsus-dash/issues/603)) that retires each organisation's
active data keys inside organisation-bound transactions that respect row-level security, so that
the next write makes a new data key under the new KEK. Once it has run, re-enter every contact
point secret. Secrets that are never re-entered stay unreadable.

## Designs

T18-019, T18-020 and T18-030 in [T18](../../designs/technical/T18-security.md); T19-010 and §4.12
in [T19](../../designs/technical/T19-deployment.md); T06 §4.9 in
[T06](../../designs/technical/T06-bff-architecture.md); T16-040 in
[T16](../../designs/technical/T16-alert-evaluator.md).
