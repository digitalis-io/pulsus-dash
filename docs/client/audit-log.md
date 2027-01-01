# The audit log's page

`/t/{tenant}/admin/audit`, for who has `audit.read` (#992, ENT-018). What an entry is and what an answer may say is on [the server's page](../server/audit-log.md); the page shows it and decides nothing of it.

| Where (`client/src/`) | What |
|---|---|
| `pages/admin/audit/AuditPage.tsx` | Reads the list, 50 at a time, by day |
| `AuditFilters.tsx`, `useAuditExport.ts` | The row on top; the export |
| `AuditRows.tsx` | A row, and what it opens. Its parts and its look are those of a board's history (`pages/shared/history/`) |
| `auditText.ts`, `refused.ts`, `words.ts`, `i18n/messages.audit.ts` | An entry in words |
| `state/useAuditParams.ts` | The filters and the open entry in the address, by the names that the API has for them. What can't be one counts as absent |
| `api/audit.ts`, `api/http/audit.ts`, `api/stub/audit.ts` | `Api.audit()`, loaded with the page |
| `pages/shared/useToAudit.ts` | The way in from elsewhere, null without the permission: the last 30 days, with one filter |

- **Up to now.** While the time ends "now" no end is sent: the page's "now" is when it was opened or refreshed, and somebody comes here to see what they have just done. The list is kept by the time as it was asked for, so on Refresh it stays until the new one is there, and when that can't be read.
- **An action without words doesn't compile:** `auditActions` is a `Record` over the API's enum. One that only a newer server knows is named as it is.
- **The exact change** is asked for when a row opens (`entry`), but not for a board, whose `facts` the list has, nor for what is withheld, nor for refused attempts, whose `values` say all. `exactly` tells a JSON Patch: "is now", and "from … to …" only where a `test`
  says what was there. At most 20 parts, each at most 200 characters.
- **Two reasons for `withheld`:** of a silence it is the redaction policy, of everything else the Personal area. The answer doesn't name them; the kind of thing does.
- **Refused attempts** (`refused.ts`) have sentences of their own, for one and many, known, unknown and "others". A new reason needs a word in `auditReasons`, else it is taken for the name of a permission.
- **The export** is read by the page, and the file saved by it once the last line is there (`isWholeExport`). A download by the browser itself couldn't tell a cut file behind a proxy that hides the cut, nor say why the server refused one. The price: the page must stay open. The browser holds the file, large ones on its disk.

## Tests

`unit:audit-api`, `unit:audit-params`, `unit:audit-words`, `unit:audit-refused`, `unit:audit-page`, `unit:audit-links`; `e2e:audit` on the stub, `e2e:audit-http` with the server; `golden:audit`.
The stub's entries are made up (`StubAudit`); tests replace them with `reset`.
