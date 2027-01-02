# ADR-0106: The audit log tells everything to administrators

| | |
|---|---|
| **Status** | Proposed (2027-01-02) |
| **Narrows** | [ADR-0089](0089-local-users-beside-oidc.md) §15, for the audit log alone |
| **See** | [11](../product/11-enterprise.md) ENT-017, ENT-018; [02](../product/02-information-architecture.md) IA-029; [T11](../technical/T11-postgres-schema.md) T11-017, T11-028, T11-031 |

## Context

The log said of a Personal area only who did something, when, and to which uid: no name, no text, for nobody. So an administrator who had to find out what was done met entries that told nothing, and couldn't tell a harmless one from
another. This is a system of an organisation, and no action in it is private from those who answer for it.

## Decision

1. **Every action is written down in full,** in a Personal area as in Shared, also names of people, service accounts and tokens with the former one, and where something went. Passwords, the texts of tokens and secrets, e-mail addresses and what the redaction policy covers stay masked.
2. **Every administrator reads all of it,** the same for each: what a thing is called now, whose Personal area it is in, what was changed. Nobody else reads any of it.
3. **Reading the log opens nothing.** A Personal board, folder or saved query stays closed to everybody else in every other way: each route answers as for a uid that never was.
4. **The product says so** wherever it says that only you can open something.
5. **The statements that read names run as the server,** inside a transaction that was bound for the caller. So a server that doesn't know yet that sign-in is on still tells nobody anything (ADR-0089 §14).
6. **What an older entry doesn't say stays unsaid,** and the page says that there is no more: entries can't be changed.

## Consequences

- People wrote in Personal under the words "only you see it". Names and the short facts of that show from now on, so the release note has to say it. The exact text from before isn't in the log.
- With sign-in off everybody who opens the site is an administrator, and reads what was done in Personal areas while it was on.
- A name that somebody gave up, or that was personal data, stays in the log as long as the log is kept.
- The hash of an entry covers what is masked in an answer, so whoever has it can confirm a guess. Accepted: masking is for display.

## Alternatives considered

| Option | Rejected because |
|---|---|
| Say only that something was changed, as before | The log doesn't answer what it is there for |
| Tell it to the owner too, or ask for a reason first | Two kinds of answers, and a second way to ask; the reading of the log isn't hidden work |
| Read under the server's own binding from the start | A server that is behind would answer people who haven't signed in |
