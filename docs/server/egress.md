# Egress

`server/internal/egress` sends every outbound request to a user-configured receiver: today the
[deliveries](alert-delivery.md) of the [webhook](webhook.md). A contact point URL is user input,
so the client stops it from reaching the cluster, the cloud metadata service or another tenant's
private network. It is the only package besides `internal/pulsusdb` that may build HTTP clients
(`forbidigo`, `pulsusdb-only`).

Design: T18-021 and §4.9 in [T18](../../designs/technical/T18-security.md) (the Go subset built
here); [ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md).

## The rules

`Client.Do(ctx, Request{Org, Method, URL, Header, Body, Timeout, TLS})` checks, in order:

| Check | Refusal (`*egress.DeniedError`) |
|---|---|
| `egress.mode` is `deny` | `mode`; nothing is dialled |
| The scheme is `https`, or `http` with `egress.allow_http` | `scheme` |
| With mode `allowlist`, the host is in `egress.allow_hosts` (exact, or `*.domain`) | `host` |
| Every dialled address, checked before the dial and again in `net.Dialer.Control` on the connected address | `address` |

**The address rule.** IPv4-mapped IPv6 addresses are unmapped first. Then:

1. An address in `alerting.delivery.egress.cluster_cidrs` is denied, always.
2. An address in the fixed deny list is allowed only when one of the request organisation's
   exceptions covers it.
3. Any other address is allowed.

The fixed deny list is `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`,
`169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/4`, `255.255.255.255`, `::`,
`::1`, `fc00::/7`, `fe80::/10`, `ff00::/8` and `64:ff9b::/96`.

Host names are resolved by the client itself. The address it checks is the address it dials, so a
DNS answer that changes between check and connect cannot slip past.

## Per-organisation exceptions

`egress.exceptions` is a list of `{org, cidr}`. Each one opens a private range to one organisation
only, for example a webhook relay on the customer's own network. An exception applies only to a
request whose `Request.Org` is that organisation. `config check` (and start-up) refuses:

- an `org` that is not a uuid (`egress.exceptions[i].org: must be an organisation id (a uuid)`);
- a CIDR outside `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7` or
  `127.0.0.0/8`. Link-local (the metadata service), multicast and the rest of the fixed list can
  never be excepted;
- a CIDR that overlaps a cluster CIDR (`overlaps alerting.delivery.egress.cluster_cidrs[j], which
  is never excepted`).

**Connection pooling.** The client keeps one `http.Transport` per organisation and TLS settings
(the SHA-256 of the CA PEM and the server name), at most 64, least recently used dropped. A
connection opened under organisation A's exception is never reused for organisation B.

## No proxy, no redirects

- `Transport.Proxy` is nil: `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are ignored. A proxy with
  destination pinning is [#602](https://github.com/digitalis-io/pulsus-dash/issues/602).
- Redirects are returned as the answer, never followed, and the `Location` header is never read.

## Limits

| Limit | Value |
|---|---|
| Connect | 5 s |
| TLS handshake | 5 s (TLS 1.2 or later; extra CAs from `TLSOptions.RootCAsPEM`, added to the system pool) |
| Request | `min(Request.Timeout, 30 s)`, including the response body |
| Response body | drained and counted up to 10 MiB (`Response.Length`), never kept; a read that fails after the status and headers arrived sets `Truncated` and still returns them |
| Replay | none: the request's body is not rewindable by the transport (`GetBody` is nil), so a failure on a reused connection is returned, never resent; one `Do` is at most one send |

## Errors

- A `*url.Error` is unwrapped, so no error carries the URL (paths and queries can hold secrets).
- A `DeniedError` carries only its reason.
- Dial errors name at most the address and port.
- The delivery worker sees every error only as the [secret store's](secrets.md) fixed class:
  `DeniedError` is `internal`, and a refused or reset connection is `connect_refused` or
  `connection_reset`.
- Denials are counted in `dash_egress_denied_total{reason}`. The reason is not logged or recorded on the attempt (the worker sees class `internal`); surfacing it is [#615](https://github.com/digitalis-io/pulsus-dash/issues/615).

## Configuration

| Key | Default | Rule |
|---|---|---|
| `egress.mode` | `open` | `open`, `allowlist` or `deny` (`must be one of open, allowlist, deny`) |
| `egress.allow_hosts` | `[]` | host names or `*.domain`; used by `allowlist` |
| `egress.allow_http` | `false` | also accept `http://` receivers (and webhook URLs) |
| `egress.exceptions` | `[]` | `[{org, cidr}]` as above; `PULSUS_DASH_EGRESS_EXCEPTIONS=<org>=<cidr>,<org>=<cidr>` |
| `alerting.delivery.egress.cluster_cidrs` | `[]` | the cluster's pod, service and node ranges; CIDRs, always denied |
