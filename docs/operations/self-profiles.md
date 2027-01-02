# The server's own profiles

`pulsus-dash serve` can take profiles of itself and send them to a PulsusDB: where its CPU time goes, what allocates and
holds memory, what its goroutines do, and where they wait for locks and for each other. It is **off** unless you turn it
on, and works without it in every way.

## Turning it on

```yaml
selftelemetry:
  url: https://pulsusdb.example:3100
  tenant: pulsus-dash-self
  credentials_ref: file:/var/run/secrets/pulsusdb/self
  profiles:
    enabled: true
```

| Key | Default | Rule |
|---|---|---|
| `selftelemetry.url` | `""` | the base URL of the PulsusDB that takes the profiles: `http` or `https`, no credentials, query or fragment. It may be the one that is queried or another |
| `selftelemetry.tenant` | `pulsus-dash-self` | the tenant they are written to; `""` sends no tenant. Letters, digits, `_`, `.` and `-`, at most 150 |
| `selftelemetry.database` | `""` | another database of that PulsusDB; the same letters |
| `selftelemetry.credentials_ref` | `""` | a [secret reference](../server/README.md#secret-references-t19-010) to `user:password`, of a user who may write. Read only while something is sent; `serve` and `config check` exit 2 if it can't be |
| `selftelemetry.node` | `""` | what this server is called beside the others; `""` is the name of the machine or pod. The same letters |
| `selftelemetry.profiles.enabled` | `false` | needs `selftelemetry.url` |
| `selftelemetry.profiles.interval` | `1m` | 15 s to 10 m: one round of profiles each time |

Each has its variable, such as `PULSUS_DASH_SELFTELEMETRY_PROFILES_ENABLED=true`. Set them on each replica that is to send;
a restart applies them. A release before this one refuses the keys, so take them out before you go back to it.

To see the profiles, a data source of the organisation must read the same tenant and database.

## What is sent

One request a kind and interval, `POST /api/profiles/v1/ingest` with a gzipped pprof profile, to be stored later
(`X-Pulsus-Async: 1`). At the default interval that is at most five small requests a minute, of a few kB each on a quiet server.

| Kind at the source | What it is | Counted |
|---|---|---|
| `process_cpu` | CPU time, 100 samples a second of CPU | the whole interval, without gaps but for about 0.2 s |
| `memory` | allocated (`alloc_…`) and in use (`inuse_…`), in objects and bytes; one sample for each 512 kB | allocated: since the round before; in use: now |
| `goroutines` | goroutines by where they are | now |
| `mutex` | waiting for locks; one in ten waits | since the round before |
| `block` | waiting for channels, locks and the like; one sample for each ms of it | since the round before |

A kind with nothing in it isn't sent. The labels are `service_name` (`pulsus-dash`), `service_version` and `node`; the source adds that it is a
Go program. The names of functions and the files and lines of the source code go with it. Left out are labels on samples,
the path of the program and of its files on a build machine, and the build's id. No query, name of a user, address or
value is part of a profile.

At most 16,000 stacks and 4 MiB before zipping go into a profile, which is what a source takes. Past that the largest stay and the others are
added up as one call named `other`.

## What it costs

Measured on 2026-12-31 with the release's kind of build, three servers side by side for five minutes each way, on a machine of 32 cores:

| CPU time of the process | off | every minute | every 15 s |
|---|---|---|---|
| idle | 0.13 % of a core | 0.17 % | 0.27 % |
| 60 requests a second | 6.95 % | 6.71 % | 6.67 % |
| Memory (resident) at the end | 48 MB | 53 MB | 54 MB |

So it costs about 0.04 % of a core when idle, and under load less than the runs differ among themselves. A server under full load wasn't measured. The profiles were 8.5 kB on average and
45 kB at most. With the option off nothing is sampled.

It is one goroutine with one request at a time. A round has 10 s, or half the interval if that is less; what hasn't been sent by then is dropped, never kept for later. The queries' client, its limits and its connections have no part
in it.

## When profiles don't arrive

The log says it once, at `warn`, and goes on trying at each interval:

`self_profiles_dropped error="cpu: the source answers 503"`

and once at `info` when they do again: `self_profiles_sent`. A source that comes and goes is named at most once an hour. The address isn't in the log.

| `error` ends in | Look at |
|---|---|
| `the source can't be reached`, `the source's name isn't known` | the address, the network |
| `the source's certificate isn't trusted` | the certificate, and that the server's system trusts who issued it |
| `the source doesn't answer in time` | its load; the round has 10 s |
| `the source answers 401`, `403` | the credentials: the user must be allowed to write |
| `the source answers 404` | the address: a PulsusDB that takes writes, without a path of a route |
| `the source answers 307` or another of 300 to 399 | give the address it leads to; a redirect isn't followed, as it could take the credentials elsewhere |
| `the source answers 422` | a source that doesn't know this form of profile |
| `cpu profiling already in use` | something else in the process takes CPU profiles; the other kinds go on |

On the [admin listener](../server/alerting-status.md#the-admin-listener), `dash_selftelemetry_profiles_total{kind,result}` counts what was `sent` and `dropped`, by `cpu`, `heap`, `goroutine`, `mutex` and `block`.
`sent` means that the source took it to be stored later; whether it was stored is seen there alone.

## Stopping

Set `selftelemetry.profiles.enabled` to `false` and restart. What was sent stays at the source until its own retention removes it.
When the server stops, the round that has begun isn't sent, and the end isn't held up.

## Designs

[T19-020, T19-011, T19-012](../../designs/technical/T19-deployment.md), [T06-017, T06-018](../../designs/technical/T06-bff-architecture.md).
