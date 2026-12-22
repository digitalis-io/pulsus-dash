# Egress

`server/internal/egress` opens every outbound connection to a user-configured receiver: the
[deliveries](alert-delivery.md) of the [webhook](webhook.md) and [Slack](slack.md) (`Do`, HTTP)
and of [email](email.md) (`Dial`, a TCP connection to the SMTP relay, #574). A contact point URL
or relay host is user input, so the client stops it from reaching the cluster, the cloud metadata
service or another tenant's private network. It is the only package besides `internal/pulsusdb`
that may build HTTP clients (`forbidigo`, `pulsusdb-only`) or dial (`forbidigo`, `egress-dial`:
`net.Dial*`, `tls.Dial*`, `net/smtp`'s dialers and the `net.Dialer` and `tls.Dialer` methods
anywhere else fail lint; tests and `internal/store/storetest` are exempt).

Design: T18-021 and §4.9 in [T18](../../designs/technical/T18-security.md) (the Go subset built
here); [ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md); T16-016 in
[T16](../../designs/technical/T16-alert-evaluator.md) for the recorded reason.

## The rules

`Client.Do(ctx, Request{Org, Method, URL, Header, Body, Timeout, TLS, Peek, Keep})` checks, in order:

| Check | Refusal (`*egress.DeniedError`) |
|---|---|
| `egress.mode` is `deny` | `mode`; nothing is dialled |
| The scheme is `https`, or `http` with `egress.allow_http` | `scheme` |
| With mode `allowlist`, the host is in `egress.allow_hosts` (exact, or `*.domain`) | `host` |
| Every dialled address, checked before the dial and again in `net.Dialer.Control` on the connected address | `cluster_cidr` (rule 1 below) or `denied_cidr` (rule 2) |

`Client.Dial(ctx, DialRequest{Org, Host, Port})` (#574) applies the same mode, allowlist (on the
host as written), resolver, address rule and 5 s connect timeout to a TCP connection, with the
same `DeniedError` reasons and no dial when refused; the scheme check does not apply. The caller
owns the connection and its deadlines. `Client.RefuseScheme()` (#767) is the same refusal, counted
alike, for a notifier that finds its stored URL to be `http` before `Do`: a webhook, Slack or push URL
saved while `egress.allow_http` was on, or one that is `https` whatever that key says (Teams, a
webhook with OAuth2). `Client.TLSConfig(host, *TLSOptions)` is the TLS
configuration `Do` uses (TLS 1.2 or later, the system pool plus the extra CAs, the server name or
else the host), for a caller that runs its own handshake (STARTTLS).

When a host name resolves to several addresses and every one is refused, the reason is the first
refused address's. When an allowed address was dialled and failed, that dial error is returned
instead. The reasons are the delivery refusal reasons (`core.DeliveryRefusals`, #615): fixed
tokens that name the rule, never the URL, the host or the address.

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

## Client certificates

A request whose `TLSOptions.ClientCert` is set (#602: a [webhook's](webhook.md#client-certificates)
mutual TLS) is sent on its own one-shot transport: HTTP/1.1 only, keep-alives off, the same dialer,
address rule, CAs and server name, and the certificate offered in the handshake. It never enters
the transport LRU and is closed when `Do` returns, so the private key is held no longer than the
request. Each such request makes a full TLS handshake. `TLSConfig` (SMTP) ignores `ClientCert`.

## No proxy, no redirects

- `Transport.Proxy` is nil: `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` are ignored. A proxy with
  destination pinning is #602 part B ([#750](https://github.com/digitalis-io/pulsus-dash/issues/750)).
- Redirects are returned as the answer, never followed, and the `Location` header is never read.

## Limits

| Limit | Value |
|---|---|
| Connect | 5 s |
| TLS handshake | 5 s (TLS 1.2 or later; extra CAs from `TLSOptions.RootCAsPEM`, added to the system pool) |
| Request | `min(Request.Timeout, 30 s)`, including the response body |
| Response body | drained and counted up to 10 MiB (`Response.Length`), never kept; a read that fails after the status and headers arrived sets `Truncated` and still returns them. `Request.Peek` (0 to 64) keeps that many leading bytes in `Response.Peek` for the caller to match and clear (Slack's error token). `Request.Keep` (0 to 64 KiB, #602) keeps that many leading bytes in `Response.Body` (the caller clears them) and sets `Overflow` when the body was longer: an OAuth2 token answer. `Peek` and `Keep` together, or `Keep` out of range, are refused before any dial |
| Replay | none: the request's body is not rewindable by the transport (`GetBody` is nil), so a failure on a reused connection is returned, never resent; one `Do` is at most one send |

## Errors

- A `*url.Error` is unwrapped, so no error carries the URL (paths and queries can hold secrets).
- A `DeniedError` carries only its reason; `Refusal()` returns it, and the
  [secret store](secrets.md) keeps it on the send's `SendError` (field `Refusal`, only one of
  the six refusal reasons; any other value is dropped).
- Dial errors name at most the address and port.
- The delivery worker sees every error only as the [secret store's](secrets.md) fixed class:
  `DeniedError` is `internal` with the fixed text `egress policy refused the receiver`, and a
  refused or reset connection is `connect_refused` or `connection_reset`.
- The worker records the reason in the attempt row's `reason`, logs it as
  `alerting_delivery_refused`, and the contact point's health shows it
  ([alert delivery](alert-delivery.md#refusals)).
- A test send's answer gives the reason as `egress_mode`, `egress_scheme`, `egress_host` or
  `egress_address` (#767, [below](#what-a-tenant-learns)).
- Denials are counted in `dash_egress_denied_total{reason}` with the same reasons.

## What a tenant learns

A contact point's owner chooses the destination, so the reason must not become a way to map the
internal network (#767):

- **One value for a blocked address.** `denied_cidr` and `cluster_cidr` are both `egress_address` in a
  test's answer, and both `denied_cidr` in the contact point's health and the attempts history
  (`core.DeliveryRefusal.Shown`, applied when the answer is built), so a tenant
  cannot tell which addresses inside the fixed deny list are the cluster's. The rows, the logs and the
  metric keep the exact rule. **The limit:** the fixed deny list is public, so a refused address
  outside it can only be in `cluster_cidrs`. A cluster on public or other unlisted ranges (such as
  `198.18.0.0/15`) can be told by the refusal itself, as before #767 by class `internal`.
- **No address.** No answer, log or row holds the address a name resolved to, the range or the
  exceptions. `egress_address` reads the same for an address typed literally, a name, a name without a
  usable answer and a cluster address. It tells no more than class `internal` did: a name that does
  not exist is `dns`, and an allowed address answers with its own class.
- **Before DNS.** `mode`, `scheme` and `host` are decided from the URL and the policy; nothing is
  resolved.
- **No part of the destination.** A stored URL is a write-only secret (ALR-062), and its host can be
  one too, so no answer or log repeats it. For a webhook with OAuth2 the reason is the same whether
  the receiver or the token URL was refused.
- **Names that change.** Each attempt is judged on its own DNS answer, and the reason is that
  attempt's only.
- **Redirects** are not followed, so a redirect's target is never checked or named. The proxy of #750
  must give the same four values.

A refusal is permanent, for a send and for a token request: one attempt, never retried.

## Configuration

| Key | Default | Rule |
|---|---|---|
| `egress.mode` | `open` | `open`, `allowlist` or `deny` (`must be one of open, allowlist, deny`) |
| `egress.allow_hosts` | `[]` | host names or `*.domain`; used by `allowlist` |
| `egress.allow_http` | `false` | also accept `http://` receivers (webhook and Slack URLs) |
| `egress.allow_plain_smtp` | `false` | also accept email integrations with `security: none` (SMTP without TLS, so no `auth` or `tls`); `PULSUS_DASH_EGRESS_ALLOW_PLAIN_SMTP` |
| `egress.exceptions` | `[]` | `[{org, cidr}]` as above; `PULSUS_DASH_EGRESS_EXCEPTIONS=<org>=<cidr>,<org>=<cidr>` |
| `alerting.delivery.egress.cluster_cidrs` | `[]` | the cluster's pod, service and node ranges; CIDRs, always denied |
