# The audit log

For administrators: who changed what, and when (#992). Every change of a board, a rule, a user or a setting is there, every sign-in, silence and acknowledgement. Nobody can change or delete an entry. The log
keeps 13 months, or [longer](#how-long-it-is-kept).

Open it from **Admin**, then **Open the audit log**. It shows the last 30 days; the time at the top of the page is for another.

## Reading it

The newest change is on top, by day. Each row says what was done, by whom and at what time, and a thing or two that matter most: the first changes of a board, a user's role from and to, until when a silence lasts.
**Show older** reads on. The refresh at the top of the page, if you turn it on, brings what is new while no row is open and you haven't read older ones.

| Colour and mark | What it is |
|---|---|
| Plus | Made |
| Pencil | Changed |
| Bin in an octagon | Deleted |
| House with an arrow | Brought back |
| Bell | Alerts: silences, acknowledgements, incidents, test messages |
| Key | Signing in and out, exports of this log |
| Cross in an octagon | [Refused](#refused-attempts) |
| Server | What the server did by itself |

Click the arrow before a row to open it:

- **What changed exactly**, a line for each part. The log mostly knows what something is **now**, and says what it was before where it does. What a board looked like before is in [its history](boards.md#the-history-of-a-board).
  "Empty" is a part that was left empty; what has no words here stands as the log has it, and "and 5 more" says that the rest is in the export.
- **When** to the second, **From** which network address, with which access token, and the id of the thing and of the request. An address is there once the server knows [its proxies](../operations/sign-in.md#servertrusted_proxies).
- **Open** leads to the thing, if it is still there. **Only this** shows everything that was done with it, and **Only** with a name everything that this person or program did.

Things have the name that they have now; who or what was renamed has an entry with both names. E-mail addresses are masked, as are labels that your [redaction policy](../server/redaction.md) masks.

## Finding something

**Who**, **Change** and **Kind** above the list hold together. They are in the address of the page, with the time and the row that is open, so a link shows somebody else the same. An entry that the list doesn't have, as it is older or the filters leave it out, stands above the list, or the page says that it isn't there any more. If nothing is found the page says for which time; **Show everything** takes the filters away.

There are ways in from elsewhere, each called **Show in the audit log**:

| From | Shows |
|---|---|
| [A board's history](boards.md#the-history-of-a-board), if the board is in Shared | What was done with that board |
| The **⋯** menu of an alert rule | What was done with that rule |
| The menu of a person or a service account in [Users](users.md) | What they did |
| The menu of an access token there, also one that has ended | What was done with it |

## Personal areas

What people do in their Personal area is here in full, as everything else: the name of the board, folder or query, and what was changed. "Now in the Personal area of Ada" stands beside it, also beside changes from before Ada took the thing there; open the row to see what was moved where. Of what was deleted there it says "last in". Only Ada has **Open**: reading here opens nothing.
The product tells people so where it says that only they can open something.

## When a change isn't shown

- **"The log has nothing more about it":** there is no more to say, or the entry is from before the log told what is done in Personal areas. That can't be added later. The name that the thing has now is there, if it can be told which one it was, and of a board the short facts.
- **"It can't be masked now":** it is about a silence, and the redaction policy can't be read. Save that policy again, and the change is back.

## Refused attempts

Wrong passwords, access tokens that don't work, and what a role doesn't allow are summed up every minute: "412 sign-ins as Ada were refused". The ten people or tokens with the most have a row each, and all others one together, "of 490 others".

The open row says from when to when, how many for each reason, and from which addresses at least how many came. What somebody typed is never kept, so an e-mail that nobody has is only "an unknown e-mail".

Many refused sign-ins as one person from one address may be somebody guessing. The server slows them down by itself ([more](../operations/sign-in.md)).

## Exporting

**Export** saves all that the filters and the time leave, not only the rows that were read: **As a table (CSV)** for a spreadsheet, or **As lines of JSON** for a program. Stay on the page until it says that the file is saved; **Stop exporting** ends it.

The file is only saved when it is whole. If the export was broken off, the page says so: export again, or choose a shorter time. Two people can't export at once on the same server. Each export is an entry itself.

What the columns are, and how a program does the same, is in [the API guide](../api/audit-log.md#all-of-it-as-a-file).

## How long it is kept

**Keep for 13 months…** above the list says how long entries are kept now, and changes it to 13, 25, 37, 61 or 84 months. It is there for whoever may change that: administrators.

- **Longer** holds from now on. What was deleted before doesn't come back.
- **Shorter** first tells you what goes: from before which day and time, how many entries that is now, and for how many days you can bring them back. Only **Hide these entries** does it. If somebody else has changed it meanwhile, you are told again how it is now.
- **For 7 days a shorter time can be taken back.** The entries are hidden at once. Until then every administrator sees a line above the list that says so and until when, with **Bring them back…**: choose a longer time, and they are in the list again, as far as that time goes back. After the 7 days they are deleted for good.

If the page says that no answer came, send it again; that does no harm. Each change is an entry itself, "Changed how long the audit log is kept". How a program reads it is in [the API guide](../api/audit-log.md#how-long-it-is-kept).

## Is it as it was written?

Each entry has a hash over what it says and over the one before, so a change of the log behind the server's back shows. **Check** above the list follows them from the oldest entry to the newest. It changes nothing, and **Stop** ends it; **Go on** takes it up again. It says one of these:

- **Unbroken**, from when to when and how many entries.
- **Unbroken, but for what follows:** entries of an earlier release of which nobody can tell. Each is a button that shows it. [What they are](../operations/audit-log.md#entries-of-earlier-releases) is in the guide for operators.
- **Broken:** which entry isn't as it was written, or between which two something is missing or was put in. What comes after wasn't looked at. **Show this entry** leads there; then [read on](../operations/audit-log.md#audit_chain_broken). If the entry is too old to be shown, the page says that it isn't there.

Somebody who owns the database could write the whole log anew, and it would be unbroken. So **note the last hash and its time somewhere else**, say once a month. Later, **Compare with a noted hash** says whether an entry still has it: then all up to it is as it was. If none has, the entry has gone by its age, or the log was cut off or written anew.

One check runs at a time on each server. If another is running, try again in a moment.

## The copy in your logs

If the operators have turned it on, each entry is also sent to PulsusDB as a log line, where everybody who may query those logs can read it. A line above the list says how that goes:

- **Everything is copied**, up to which entry, or **No entry waits** if some were never copied. Or how many entries wait, and since when.
- **Not copied since** a day and time: why, and what to look at. The server goes on trying by itself. If one entry holds up the rest, **Show this entry** leads to it.
- **Never copied:** how many entries were too old when they could be sent, or were refused. This log has them all.

While the copy is off the page says nothing of it. Operators [turn it on](../operations/audit-copy.md).

## While sign-in is off

What is done then is by "Local user". Entries from a time when sign-in was on keep their names; **Only** with a name in an open row shows what that person did.
