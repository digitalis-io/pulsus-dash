# The secret store's key-encryption key (KEK)

Contact point secrets are encrypted at rest with per-organisation data keys (DEKs), and the DEKs
are stored in Postgres wrapped by one key-encryption key (KEK) that never enters the database
([secret store](../server/secrets.md), [T18-019](../../designs/technical/T18-security.md#48-secrets-handling),
[T19-010](../../designs/technical/T19-deployment.md)). This page covers creating, mounting,
configuring, backing up and [rotating](#rotating-the-kek) the KEK, and what to do when it is
[lost](#losing-the-kek). This release supports a local key file only (`provider: file`); KMS
providers come later.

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
replicas are about to drop. Keep every key that ever was a primary in `extra_key_refs` until
[a rotation](#rotating-the-kek) has proved that nothing uses it.

`postgres.maint_url_ref` (`PULSUS_DASH_POSTGRES_MAINT_URL_REF`) is a secret reference to the
connection URL of the `pulsus_maint` role. Only `secrets rewrap`, `secrets check` and `secrets
recover` read it: do not give it to `serve`.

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

## Rotating the KEK

A rotation replaces the KEK A with a new KEK B. It re-wraps the data keys only: no secret is
re-encrypted, nobody re-enters anything, and `serve` keeps running. Every secret stays readable on
every replica in every phase, as long as **no phase starts before the previous one is complete**.

### Before you start

- [Generate](#generating-the-key) B, [back it up](#backing-up-the-kek), and mount it on every
  replica beside A.
- Know both ids. `serve` logs them (`kek primary=file#… extra=[file#…]`), and `secrets check` lists
  the ids in use.
- Prepare one place to run the commands (a one-off pod or a host) that has both key files, a URL for
  `pulsus_app` (`postgres.app_url_ref`) and a URL for `pulsus_maint` (`postgres.maint_url_ref`) of
  the same database. `pulsus_maint` needs a password or another login method, and must have
  `BYPASSRLS` as `roles.sql` gives it: without it the commands refuse to run, because row-level
  security would hide the data keys from the count.

```yaml
postgres:
  app_url_ref: env:PG_APP_URL       # pulsus_app
  maint_url_ref: env:PG_MAINT_URL   # pulsus_maint
kek:                                # the configuration of phase 2
  provider: file
  key_ref: file:/var/run/secrets/kek/key-b
  extra_key_refs: ["file:/var/run/secrets/kek/key-a"]
```

### The five phases

| Phase | Do | Complete when | Back out |
|---|---|---|---|
| 1. Distribute B | On every replica: `key_ref: A`, `extra_key_refs: [B]`; roll | **every** running replica logged `kek primary=<A> extra=[<B>]`, and every replica with the old configuration has exited | remove B from `extra_key_refs`; nothing uses it yet |
| 2. Switch the primary | On every replica: `key_ref: B`, `extra_key_refs: [A]`; roll | every running replica logged `kek primary=<B> extra=[<A>]`, and every replica of phase 1 has exited: from then on no process can wrap with A | roll back to the configuration of phase 1. New data keys may already be wrapped by B, so keep B as an extra |
| 3. Re-wrap | `pulsus-dash secrets rewrap --config rotate.yaml` | it exits 0 with `rewrapped N data keys; 0 remain` | nothing needs undoing: replicas of phases 1 and 2 read both keys. To return to A, see below |
| 4. Prove A is unused | `pulsus-dash secrets check --config rotate.yaml --retired-kek <A>` | it exits 0 with `<A> may be removed from kek.extra_key_refs` | as phase 3 |
| 5. Remove A | On every replica: `key_ref: B`, no extras; roll | every running replica logged `kek primary=<B> extra=[]` | add A to `extra_key_refs` again |

Phase 4 counts twice, `--grace` apart (default `5m`, from `1s` to `1h`). A data key that a replica of
phase 1 made in a transaction that was still open at the first count shows up in the second. Set
`--grace` to at least the longest transaction the application may have. If either count is not 0,
run phase 3 again, then phase 4.

**Going back to A** after phase 3 is a rotation in the other direction: with both keys on every
replica, make A the primary and B the extra (phase 2 with the names exchanged), and run phases 3
to 5 for B.

**Interrupted runs.** `secrets rewrap` commits one organisation at a time. If it stops (Ctrl-C, a
lost connection), the data keys it finished are wrapped by B, the others by A, and both are readable
on every replica of phases 1 and 2. Run it again: it does the rest. Two runs at once are harmless.
A run waits up to a minute for an organisation whose secrets are being written.

**After phase 5 keep A in the vault.** Database backups taken before phase 3 hold data keys wrapped
by A: restoring one needs A as an extra key, followed by phases 3 and 4 again. Destroy A when the
last such backup has expired.

If A leaked, a rotation stops its use from now on, but a copy of the database taken earlier still
opens with it. Replace the secrets themselves at their receivers too.

### The commands

All take `--config PATH`, write results to stdout and problems to stderr, and exit 2 on a
configuration error, which includes `config: postgres.maint_url_ref must connect as pulsus_maint`.
They refuse a database whose schema `serve` would refuse.

| Command | Exit 0 | Exit 1 |
|---|---|---|
| `secrets rewrap` | `rewrapped N data keys; 0 remain`: every data key, retired ones included, is wrapped by `kek.key_ref` | data keys remain; one line for each KEK id on stderr (below), or a runtime error |
| `secrets check` | the data keys per KEK id, one `<id> <count>` line each | a runtime error |
| `secrets check --retired-kek <id> [--grace 5m]` | also `<id> may be removed from kek.extra_key_refs`: both counts were 0 | `N data keys still wrapped by <id> (check 1/2)`, or `(check 2/2)` |
| `secrets recover --lost-kek <id>` | `retired N data keys` ([losing the KEK](#losing-the-kek)) | a runtime error |

`secrets check --retired-kek` refuses the primary's id (exit 2), and warns when the id is not among
the configured extras: a mistyped id also counts 0.

| `secrets rewrap` says | Meaning | Action |
|---|---|---|
| `N data keys are wrapped by <id>, which is not configured` | the run does not have that KEK; the data keys were left as they are | add the KEK to `extra_key_refs` and run it again. If the KEK is lost, this line stays for good: judge the rotation by phase 4 |
| `N data keys wrapped by <id> do not open under it; they were left as they are` | the stored data keys are damaged; their secrets were already unreadable | restore the rows from a backup, or re-enter the secrets. Phase 4 keeps counting them |
| `N data keys are still wrapped by <id>; run the command again` | a replica made them during the run | check that phase 2 is complete, then run it again |

Every changed organisation gets a `secret.kek_rewrap` audit event with the two KEK ids and the
number of data keys.

## Losing the KEK

Without the KEK, the stored secrets cannot be decrypted by anyone; this is by design (T19 §4.12).
First make sure that it is lost. A replica that is still running with it holds it in memory and works
until it restarts, and a backup of the key added to `extra_key_refs` brings everything back.

If it is lost:

1. Configure a new key as `key_ref` on every replica and roll. Wait until every replica logged the
   new primary: a replica that still has the lost key would go on making data keys with it.
2. Setting or replacing a secret now fails in every organisation whose active data key the lost KEK
   wraps (`ErrKEKUnavailable`, `the secret cannot be read; re-enter it`) and stores nothing. The one
   exception is an active data key older than 90 days, which the write replaces.
3. Find the lost KEK's id with `pulsus-dash secrets check --config rotate.yaml`, then run
   `pulsus-dash secrets recover --config rotate.yaml --lost-kek <id>`. For each organisation, in a
   transaction bound to it, it retires the active data key that the lost KEK wraps and writes a
   `secret.dek_retire` audit event. It refuses an id that is still configured. It can be run again.
4. Re-enter every contact point secret. The next write in each organisation makes a new data key
   under the new KEK.

`recover` deletes nothing. The old secrets stay unreadable, and open again if the KEK is found and
configured as an extra. A write never retires an unusable data key by itself: a replica with an
incomplete `extra_key_refs` would retire healthy ones.

**Not covered:** the keys that the server makes for each organisation (the webhook group key, the
alert history's instance key and the push VAPID key, [secret store](../server/secrets.md)) are
sealed in the same store. They are not contact point fields, so nobody can re-enter them, and
`recover` does not replace them: what depends on them keeps failing in the affected organisations.

## Designs

T18-019, T18-020 and T18-030 in [T18](../../designs/technical/T18-security.md); T19-010 and §4.12
in [T19](../../designs/technical/T19-deployment.md); T06 §4.9 in
[T06](../../designs/technical/T06-bff-architecture.md); T16-040 in
[T16](../../designs/technical/T16-alert-evaluator.md).
