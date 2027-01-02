# The audit log's page

`/t/{tenant}/admin/audit`, for who has `audit.read` (#992, ENT-018). What an entry is and what an answer may say is on [the server's page](../server/audit-log.md); the page shows it and decides nothing of it.

| Where (`client/src/`) | What |
|---|---|
| `pages/admin/audit/AuditPage.tsx` | Reads the list, 50 at a time, by day |
| `AuditFilters.tsx`, `useAuditExport.ts` | The row on top; the export |
| `AuditRows.tsx` | A row, and what it opens. Its parts and its look are those of a board's history (`pages/shared/history/`) |
| `auditText.ts`, `exactly.ts`, `refused.ts`, `words.ts`, `i18n/messages.audit.ts` | An entry in words; the exact change; refused attempts |
| `Linked.tsx` | The entry of the address that the list doesn't have, read by its id |
| `useAuditKeep.tsx`, `KeepDialog.tsx` | How long the log is kept, for who has `retention.write`: the button and the line under the filters; the dialog, loaded when it is opened |
| `CopyLine.tsx` | How the copy of the log at a PulsusDB goes: nothing while it is off, a quiet line, and a notice while nothing can be sent. Read on opening, on Refresh and when the window gets the focus; when it can't be read it says that, not what it was before |
| `useAuditCheck.tsx`, `checkText.ts` | The check of the log: part after part; the parts as one, and what was found in the words of `pulsus-dash audit check` |
| `state/useAuditParams.ts` | The filters and the open entry in the address, by the names that the API has for them. What can't be one counts as absent; an id that only the server refuses is told as a wrong address |
| `api/audit.ts`, `api/http/audit.ts`, `api/stub/audit.ts` | `Api.audit()`, loaded with the page |
| `pages/shared/useToAudit.ts` | The way in from elsewhere, null without the permission: the last 30 days, with one filter |

- **Up to now.** While the time ends "now" no end is sent: the page's "now" is when it was opened or refreshed, and somebody comes here to see what they have just done. The list is kept by the time as it was asked for, so on Refresh it stays until the new one is there. When that can't be read a line says so, and no older ones are offered, as in a board's history. The header's own refresh is followed while no entry is open and one page is read.
- **The focus** goes to the group below the filters when a button goes that had it.
- **An action without words doesn't compile:** `auditActions` is a `Record` over the API's enum. One that only a newer server knows is named as it is.
- **The exact change** is asked for when a row opens (`entry`), but not for a board, whose `facts` the list has, nor for what is withheld, nor for refused attempts, whose `values` say all. `exactly` tells a JSON Patch: "is now", and what was there only where a `test`
  has it. At most 20 parts, each at most 200 characters, and then how many more.
- **Nothing that isn't so:** a number is a time only in the members that `TIMES` names, two values are old and new only where the server writes them so, and a place in a list counts from 1 only below the members in `LISTS`. Everything else stands as the diff has it. What is empty is said to be empty, and a row without a part says that there is nothing more. A new kind of diff needs a look at these.
- **`withheld`** is a silence while the redaction policy can't be used. An entry without a diff, as older ones about a Personal area are, says that the log has nothing more.
- **A thing with an `owner`** is in a Personal area now, or was when it was deleted: whose stands beside the sentence, after what was changed, and in the open entry (`place`). It says "now" or "last", as the entry may be from when the thing was somewhere else. **Open** is there for the owner alone; with sign-in off that is everybody, `local` in the session and the local principal's id in the log (`pageOf`).
- **The sentence** is also in the copy of the log at a PulsusDB, in words that the server has for itself (`server/internal/auditlog/words.go`). `sentences.test.ts` holds both to one fixture: change all three together.
- **Refused attempts** (`refused.ts`) have sentences of their own, for one and many, known, unknown and "others". A new reason needs a word in `auditReasons`, else it is taken for the name of a permission.
- **The export** is read by the page, and the file saved by it once the last line is there (`isWholeExport`). A download by the browser itself couldn't tell a cut file behind a proxy that hides the cut, nor say why the server refused one. The price: the page must stay open. The browser holds the file, large ones on its disk.
- **A shorter time** (`KeepDialog`) is sent without `confirm` first. What the server's 409 says goes is told, and the next press sends its `hint.confirm` as it came. Another choice, a class that is read as another one than it was asked about, or a 409 that can't be told whole, drops it: of a class that has become shorter than the chosen one the same press would bring entries back. Without an answer the policy is read: if it has the chosen time, it is done; else the same press sends the same again.
- **How long it is kept is the server's word:** the line has the class as last read, not as it was chosen here. It is read on opening, on Refresh, when the window gets the focus and after each change, and when the class is another one the list and the entry of the address are read again. A change without an answer is looked for when the dialog closes, and once more 5 seconds later. All times are the server's, never the browser's.
- **The check** asks for part after part with `next` as `after`. A part with a `start` began anew, as what was checked is too old by now: it stands for all before it. Between two parts somebody else's check may have its turn (429): it waits 3 s, at most 10 times. After Stop, or when no answer came, **Go on** sends the same `after` again. Only a check that came to the end says "Unbroken", and after a fault there is no last hash, as it isn't the log's.

## Tests

`unit:audit-api`, `unit:audit-params`, `unit:audit-words`, `unit:audit-exactly`, `unit:audit-refused`, `unit:audit-page`, `unit:audit-keep`, `unit:audit-check-page`, `unit:audit-check-text`, `unit:audit-copy-line-page`, `unit:audit-links`; `e2e:audit` on the stub, `e2e:audit-http` with the server; `golden:audit`.
The stub's entries are made up (`StubAudit`); tests replace them with `reset`. Three are older than 13 months, for a shorter time to hide.
