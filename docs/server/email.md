# Email integration

The email integration (kind `email`, `server/internal/notify/email`, #574, ALR-055) sends each
notification as one message to an SMTP relay the organisation names: its own mail server, a
corporate relay or a provider's SMTP endpoint. There is no MX lookup and no direct delivery to
recipients' domains. It is a [delivery](alert-delivery.md) integration: the message is rendered
once per job, stored with a frozen envelope, and sent byte-identical on every retry, so a resend
after an unknown outcome carries the same `Message-ID`. The connection goes through the
[egress client](egress.md)'s `Dial`; the SMTP client is in-house so that every reply is bounded
and only its code is kept.

Design: T16 §4.9, T16-014, T16-019, T16-022 and T16-038 in
[T16](../../designs/technical/T16-alert-evaluator.md); ALR-055, ALR-061, ALR-062 and ALR-068 in
[07](../../designs/product/07-alerting.md); T18-021 and T18-030 in
[T18](../../designs/technical/T18-security.md);
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md) (stored bodies) and
[ADR-0076](../../designs/adr/0076-notification-episodes-and-lineages.md) (lineages, the thread).
The goldens `server/internal/notify/email/testdata/firing.eml` and `resolved.eml` are the
contract (`contract:endpoints-v1`).

## Settings

```json
{"uid": "mail", "kind": "email", "settings": {
  "host": "smtp.example.test", "security": "starttls", "from": "Alerts <alerts@example.test>",
  "to": ["ops@example.test"], "cc": ["lead@example.test"],
  "auth": {"username": "relay-user", "password": {"value": "…"}},
  "tls": {"caCertPem": "-----BEGIN CERTIFICATE-----…"}, "helo": "pulsus.example.test"}}
```

| Setting | Rule | Secret key |
|---|---|---|
| `host` | the relay: a host name of letters, digits and hyphens (at most 253) or an IP literal | — |
| `port` | 1 to 65535; default 587 (`starttls`), 465 (`tls`) or 25 (`none`) | — |
| `security` | `starttls` (default: STARTTLS required), `tls` (TLS from the first byte), or `none` (no TLS; only with `egress.allow_plain_smtp`) | — |
| `from`, `to` (1 to 50), `cc` (0 to 50) | mailboxes: no CR, LF or NUL; parsed as RFC 5322 addresses, then checked as RFC 5321 mailboxes (below); unique across `to` and `cc` | — |
| `auth` | `null` or `{username (1 to 256 bytes), password (1 to 1024 bytes)}`; refused with `none` | `auth.password` |
| `tls` | `null` or `{caCertPem, serverName}` as the webhook's (extra CAs, at most 64 KiB; the name to verify); refused with `none` | — |
| `helo` | optional host name for `EHLO`, default `localhost` | — |
| `digest` | optional digest mode (#633, ALR-055): `{severities, intervalSeconds}`, 1 to 16 distinct severities of 1 to 64 bytes, 60 to 86 400 s. A notification whose alerts all carry a listed `severity` is collected into a digest mailed `intervalSeconds` after the first one ([rate limits and digests](contact-points.md#rate-limits-and-digests)); a digest mail is not threaded | — |

**Mailboxes.** A display name (`Alerts <alerts@example.test>`) is accepted and **never sent**:
not in the envelope, not in `From`, `To` or `Cc`, so a team name never leaves through a header.
The address is split at its last `@`:

- the local part is ASCII, at most 64 octets as written, a dot-atom (`ops.team`) or a quoted
  string (`"a,b"`), and compared exactly: `Ops@example.test` and `ops@example.test` are two
  recipients;
- the domain is an address literal (`[192.0.2.1]`, `[IPv6:2001:db8::1]`) or a name converted to
  ASCII (`bücher.example.test` becomes `xn--bcher-kva.example.test`) and lower-cased, of labels of
  1 to 63 letters, digits and hyphens; compared case-insensitively;
- the whole mailbox is at most 254 octets.

Every invalid setting is one field error, `contact.<path>.invalid` at its pointer (for example
`/to/3`, `contact.to.invalid`; a duplicate is reported at the later one). Unknown members are
`contact.settings.unknown`. The password is sealed in the [secret store](secrets.md) and exists
only inside the send's `UseAll`; `SecretSlots` lists `/auth/password` only when `auth` is an
object. A uid keeps its kind: see [contact points](contact-points.md#kinds).

**The password is bound to its relay.** When a save sets the password, the server records the
relay identity it was given for in `auth.relay` (the hex SHA-256 of the host, the effective port
and security mode, the effective TLS verification name (`tls.serverName`, else the host in lower
case, so naming the host explicitly changes nothing) and the extra CAs; a value sent by a client is
ignored). One function derives that verification name, and the handshake verifies against the
same value (an IP literal against an IP subject alternative name, a name against a DNS one). A
`tls.serverName` that is not in its canonical form (a trailing dot, upper case, a non-canonical
IP literal such as `192.0.2.1.`) is refused with `contact.settings.invalid` at `/tls/serverName`,
so a stored name never verifies differently from the name the binding recorded. The binding is versioned (`v2:` and
the hex hash): a binding of any other version, such as one an earlier derivation wrote, never
matches, so keeping the password over it is `contact.secret.rebind_required`, and the worker
refuses it before it dials. A
save that keeps the password while any part of that identity changes is refused with
`contact.secret.rebind_required` at `/integrations/<i>/settings/auth/password`: supply the
password again, or drop `auth`, so a stored credential never follows an edit to another host. A
test send of settings whose binding no longer matches (edited outside the API) answers the same
422, and the worker never authenticates to them: the send fails `internal` before any connection.
The worker reads the settings, the binding and the password in one REPEATABLE READ snapshot, so a
save that changes the relay and the password together is seen whole or not at all
(`TestEmailPasswordRotationSnapshot`).

## The stored body

`Render` writes an **envelope frame** and the **message**:

```
PULSUS-ENVELOPE 1
F <alerts@example.test>
R <ops@example.test>
R <lead@example.test>

Date: Thu, 03 Dec 2026 12:00:05 +0000
From: alerts@example.test
To: ops@example.test
Cc: lead@example.test
Subject: =?utf-8?q?=E2=97=8F=20Firing=20=281=29=3A=20HighLatency=20=C2=B7=20?=
 =?utf-8?q?critical?=
Message-ID: <240d08bf…97e3@dash.example.test>
MIME-Version: 1.0
Auto-Submitted: auto-generated
X-Auto-Response-Suppress: All
Content-Type: multipart/alternative;
 boundary="=_pulsus_240d08bf8a6c840644bfcab6dd37642a"

--=_pulsus_240d08bf8a6c840644bfcab6dd37642a
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: quoted-printable
…
```

- Every line ends in CRLF and is at most 998 octets; headers are folded at a space to at most 78
  where possible.
- **The frame** is the envelope, frozen at render: one `F` line and one `R` line per `to` and `cc`
  mailbox, written by the same serialiser as the headers. **The relay receives the message only**:
  `DATA`, the `SIZE` check and the attempt's `payload_hash` use the message (`body_hash` stays the
  stored bytes'). Before any connection, `Send` parses the frame strictly (the version line, one
  `F`, 1 to 100 `R`, each mailbox valid and written exactly as the serialiser writes it, no
  duplicate, then the empty line and a non-empty message); any failure is class `internal`,
  permanent, with no connection. Parsing stops at the first empty line, so frame-like text in the
  message is payload. Headers are never reparsed.
- **Subject** is the rendered title ([templates](templates.md), kind `email`), or
  `Alert notification` when blank. A title with non-ASCII, `=?` or a control character is written
  whole as `=?utf-8?q?…?=` encoded words (at most 75 octets each, no UTF-8 sequence split, every
  octet outside `A-Z a-z 0-9 ! * + / -` as `=XX`), one per line; a CR or LF in a title can never
  start a header.
- **Message-ID** is `<hex(job key)@D>`. **In-Reply-To** and **References** name the lineage's first
  message (below), except on that first message itself.
- **Parts**: `text/plain` (the rendered text) and `text/html`, UTF-8, quoted-printable. The HTML
  part is `<!DOCTYPE html><html><head><meta charset="utf-8"><title>` + the escaped title +
  `</title></head><body>` + the rendered HTML fragment (`email.html`) + `</body></html>`. Without an
  HTML fragment the message is a single `text/plain` part. The boundary is
  `=_pulsus_<hex of the job key's first 16 bytes>`; `=_` never occurs in quoted-printable text.
- `Auto-Submitted: auto-generated` and `X-Auto-Response-Suppress: All` keep out-of-office replies
  away.
- Every part is on a closed list (`TestEmailFieldsClosed`): the Subject, the text, the HTML
  fragment and the document's title are the template engine's finished, redacted outputs; the
  mailbox addresses are exempt (`exemptMailboxAddresses`: the frame and `From`, `To`, `Cc`); the
  date, the ids, the MIME headers, the boundary and the HTML shell are fixed or derived from the
  job key. No setting other than the addresses (host, port, user name, HELO name) is in the
  message.

### Threading

A notification of an nflog lineage (one receiver's run for one aggregation group, ADR-0076)
carries two payload fields from the dispatcher:

- `thread`: the hex of the lineage's first nflog key, `NflogKey(org, lineage, 1)`;
- `msgDomain`: the lineage's `msgid_domain`, set when it opened.

The message's domain `D` is `msgDomain`, or the domain of `server.public_url` for a test send or
a job from an older leader: its host name in ASCII, lower case, or `pulsus.invalid` for an IP
literal. The parent is `JobKey(thread, integration index)`: the job key of the lineage's first
message to this integration, so every later message of the lineage replies to the one the
recipients got first, under the same domain even after `server.public_url` changes. A new lineage
(a group emptied, a route or kind change) starts a new thread. An absent `thread` is unthreaded; a
malformed one gives no `In-Reply-To`, a warning `alerting_email_thread_invalid` (`org`, `job`) and
`dash_alerting_email_thread_invalid_total`.

## The SMTP session

| Step | Command | On failure |
|---|---|---|
| 1 | parse the frame | `internal`, nothing dialled |
| 2 | `egress.Dial` (the policy, the organisation's exceptions); with `tls`, the TLS handshake | the egress refusal or network class; TLS errors below |
| 3 | the greeting (220), `EHLO helo` (250); after `EHLO` 500 or 502, `HELO` only when the session needs no extension (`security: none`, no `auth`) | the reply's code |
| 4 | `starttls`: `STARTTLS` must be advertised (else the local reason `starttls_unavailable`), then 220, the handshake, `EHLO` again | the reply's code (454 is retried) |
| 5 | `auth` (over TLS only): `AUTH PLAIN`, then after 334 the base64 credentials on their own line (never on the command line); else `AUTH LOGIN`; else `auth_unavailable` | the reply's code (535 fails) |
| 6 | `SIZE n` advertised with `n > 0` and a larger message: `size_exceeded`, nothing sent; a bare `SIZE` or `SIZE 0` is no limit | — |
| 7 | `MAIL FROM`, then one `RCPT TO` per mailbox; the first non-2xx stops | the reply's code |
| 8 | `DATA` (354), the message dot-stuffed, the final reply: only a complete, CRLF-terminated `250` is delivered | another code is that reply; a reply lost or cut (even after `250 `) is `connection_reset`, an unknown outcome retried with the same bytes |
| 9 | `QUIT` | ignored; the receipt is the final code (250) |

- **Complete replies.** Every reply line must end in CRLF. A line cut by the end of the connection
  is never read as a shorter reply: it is `connection_reset`, retried.
- **Credentials** are base64-encoded into one buffer with room for the CRLF, written straight to
  the connection, and zeroed on every outcome.
- **Bounded replies.** A reply over 4096 bytes, or a line over 1024, closes the connection with
  the local reason `reply_too_large` (permanent), before and after STARTTLS. Only the three-digit
  code of a reply is kept; its text is dropped as it is read.
- **Deadlines.** The connection's deadline is the send's (the contact point's timeout, at most
  30 s); a TLS handshake runs under at most 5 s of it. Cancelling the send (the worker's drain)
  closes the connection: irreversible, so nothing (a handshake restoring its deadline included)
  can carry a cancelled send on to AUTH.
- **The first definitive reply wins.** After a failing reply the client sends `RSET` (in a mail
  transaction) and `QUIT` under their own 1 s budget, ignoring their errors; the outcome is the
  first reply even if the send's deadline passes meanwhile. Without a definitive reply the outcome
  is the context's (`canceled` for a drain, `timeout` for the deadline), else the transport's.
- **TLS errors**: a handshake timeout (the 5 s cap included), a cancellation or a reset keep their
  retryable classes; certificate verification, an unknown authority, a host name mismatch, a
  record-header error and an alert (a protocol version the relay refuses, also when it arrives over
  TCP as a remote error) are the permanent class `tls`.

**Order.** The mails of one alert group are handed to the relay in order: a session starts only after the one
before it ended. The relay and the mailbox decide the order in the inbox. A mail can also list an alert that ended
earlier, when it passed a message that had to wait: [order](alert-delivery.md#order).

## Outcomes

| Outcome | Class | Row |
|---|---|---|
| final 250 | — | `delivered`, `response_code` 250 |
| reply 400 to 499 | `smtp_reply` | `retrying` (no `Retry-After` in SMTP; the T16-014 backoff), `failed` once exhausted |
| reply 500 to 599 | `smtp_reply` | `failed` |
| local stop | `smtp_reply` | `failed`, no `response_code` |
| no definitive reply | `timeout`, `canceled`, `connection_reset`, `connect_refused`, `dns`, `tls` | as for the webhook |

The fixed texts are `send failed: receiver answered SMTP 550` and
`send failed: SMTP send stopped (starttls_unavailable)` (the local reasons: `starttls_unavailable`,
`auth_unavailable`, `size_exceeded`, `reply_too_large`). A test send answers `status` with the SMTP
code and `class` `smtp_reply`.

**Unknown outcomes.** A reply lost after the DATA terminator (`connection_reset`, retried) and a
worker lost after the send (the attempt `unknown`, resent at the next claim) both send the stored
bytes again: the recipients may get the message twice, with one `Message-ID` (many mail clients
show such duplicates once).

## Troubleshooting

| Symptom | Cause |
|---|---|
| `failed`, internal, reason `denied_cidr` | the relay is on a private address: add an [egress exception](egress.md#per-organisation-exceptions) for the organisation |
| `SMTP send stopped (starttls_unavailable)` | the relay does not offer STARTTLS on that port: use `security: tls` (465) or fix the relay |
| `SMTP send stopped (auth_unavailable)` | the relay offers neither `AUTH PLAIN` nor `AUTH LOGIN` after TLS |
| `failed`, `tls` | the relay's certificate is not trusted for the host: add its CA in `tls.caCertPem`, or set `tls.serverName` |
| `receiver answered SMTP 535` | the relay refused the credentials |
| `receiver answered SMTP 550` / `554` | a recipient or the sender was refused; check `from` is allowed to relay |
| `retrying`, 421 / 451 / 452 | the relay is busy or greylisting; retried with backoff |

## Tests

`TestEmailMessageGolden`, `TestEmailContract`, `TestEmailFieldsClosed`,
`TestEmailDisplayNameDropped`, `TestMailboxAndDomain`, `TestSubjectEncoding`, `TestEmailSettings`,
`TestSMTPBounded`, `TestSMTPReplies`, `TestEmailFrame`, `TestSMTPFinalReplyComplete`,
`TestSMTPAuthBufferZeroed`, `TestSMTPTLSVersionAlert`, `TestEmailRelayBinding`,
`TestEmailVerifyNameOneSource`, `TestSMTPCancelAfterHandshake` (`server/internal/notify/email`, against
`notifytest.SMTPServer`, a scripted relay that also builds without the `itest` tag);
`TestEmailDelivery` (`itest:email-delivery`), `TestEmailTLSTransient`,
`TestEmailUnknownOutcomeSameMessageID`, `TestEmailRefusals`, `TestKindEditBetweenAttempts`,
`TestKindBackfillUIDReuse`, `TestEmailTitleInjection`, `TestEmailPartialFinalReplyResends` (`server/internal/notify`),
`TestLineageMsgDomain` (dispatcher), `TestTestSendSlackAndEmail`, `TestEmailPasswordRebind` and `TestEmailLegacyRelayBinding`
(contact points).
