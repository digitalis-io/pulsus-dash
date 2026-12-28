# ADR-0093: Access tokens for programs: looked up by hash, the lower of two roles, always checked

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0089](0089-local-users-beside-oidc.md) (who a request comes from: a third way beside a session and, while sign-in is off, the local principal) |
| **Source** | #60, access tokens parts A to C; takes service accounts and tokens out of #392 |
| **See** | [T06](../technical/T06-bff-architecture.md) §4.11, T06-023; [T11](../technical/T11-postgres-schema.md) §4.2, T11-027; [T18](../technical/T18-security.md) §4.1; [11](../product/11-enterprise.md) ENT-002, ENT-015, ENT-017 |

## Context

A program could only sign in with an e-mail and a password, or do everything while sign-in was off. Terraform, deployments and an MCP
server need an identity of their own, with few rights, that ends when somebody says so. And installations have to be able to give their
programs tokens before sign-in is turned on, or that day stops all of them.

## Decision

1. **A token is 256 random bits behind a prefix**, `pulsus_sa_` for a service account's and `pulsus_pat_` for a person's, with a checksum at the end. The
   database has its SHA-256 and its last four characters. No pepper and no slow hash: those are for secrets that can be guessed.
2. **It may do the lower of two roles**: its owner's as it is now, and its own. Single permissions (#391) and data scopes come later as an intersection of the
   same kind.
3. **It is always checked, whether sign-in is on or off.** One well-formed `Bearer` is the only way in, and cookies beside it are ignored.
   A value of `Authorization` in which our prefix, or a mistyped one before a secret, is found is that token's owner or a 401. So is a whole token in the query or another header without a sign of a
   browser. **What can't be recognised isn't refused:** a secret without its prefix behind another scheme, a prefix encoded twice, an empty `Authorization`. Such a request is what it would be without the
   header, the local administrator while sign-in is off. It gains nothing, since sending nothing does the same, and 5 catches it.
4. **What others put into `Authorization` is ignored:** `Basic`, a JWT, and an opaque `Bearer` that comes with a sign of a browser. Without such a sign it is 401, since an empty
   variable in a script would otherwise run as the administrator.
5. **A program names itself:** it sends its owner's id in `X-Pulsus-User`, and the server compares it. So where a proxy strips `Authorization`, or a node of the
   release before ignores it, the request is refused too.
6. **No token makes, sees or ends tokens, manages users or changes a password.** The route says so (`x-token`, which the generator demands), the authoriser says so, and so does
   the transaction that writes. Else a token could outlive its own revocation.
7. **What ends a token ends it for good, in the database:** a trigger revokes when its owner is disabled or a person gets a temporary password, whichever release does that.
8. **Revoking holds within 2 s, whatever anybody sends.** A process keeps an answer for 2 s. The last answer goes on for up to 60 s only while the database was asked and
   didn't answer. A question that got no turn is 503. Asking again about a known token has a place that unknown ones can't take. The same rule holds for sessions now.
9. **It expires**, after 90 days unless chosen, 366 at most (`core/tokens.go`; SQL holds no maximum).
10. **Tokens are made by a command** as the owner of the database, or over the API by somebody who is signed in, never while sign-in is off: everybody would be an administrator then. None is made while a live node of an older release would ignore it.
11. **Over the API every new token needs the maker's own password**, through the counters of signing in, and its version is compared when the token is written. So a stolen session gets no token.
   Raising or enabling a service account needs it too when a live token of it may do more by that ([ADR-0089](0089-local-users-beside-oidc.md) item 11).
12. **People make tokens of their own**, see and end those only, and no administrator can make one for them. Administrators see all, without the secret, and can end them. A new password that an administrator gives ends the person's own, and
   its answer lists the live ones that the person made for service accounts.
13. **Service accounts are disabled, never deleted**, and keep their names. The refusal of a taken name brings the account that has it, so a program can enable it again.
14. **The pages show a token once,** in a dialog that asks before it closes uncopied. Its text is in that dialog's state only: no cache, store, address or log has it. The lists have its last four characters.
15. **One token holds 10 live feeds at most on a node**, apart from its 20 requests at once.

## Consequences

- An installation without tokens sees no difference. One exception: behind a proxy that adds an opaque `Bearer` over plain `http`, on another host than `localhost`, browsers
  give no sign of themselves, and the pages get 401 until the proxy stops that.
- The audit log has the token beside the actor, in the event's hash only when there is one: the chains from before hold.
- **Limit:** a program that doesn't send `X-Pulsus-User` runs as the local administrator where its header is stripped and sign-in is off. The server can't tell.
- **Limit:** `users set-password` of the release before doesn't revoke.
- A later release that narrows tokens gives them another `kind`; this one knows only `access` and refuses the others.

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| Signed tokens | They can't be revoked within 2 s without a look-up, and then the signature adds nothing |
| Only personal tokens | All stops when somebody leaves |
| The role copied when the token is made | A demotion wouldn't reach it |
| Tokens that count only while sign-in is on | A Viewer's token would write as administrator until then, and every program would change on that day |
| The database refuses older nodes once a token exists | While sign-in is off whoever sends nothing is an administrator there anyway, and going back a release would cost every token |
