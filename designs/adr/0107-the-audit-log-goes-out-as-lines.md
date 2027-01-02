# ADR-0107: The audit log goes out as lines that the machine's collector takes

| | |
|---|---|
| **Status** | Proposed (2027-01-02) |
| **Amends** | [ADR-0012](0012-derived-state-in-postgres.md): the audit export to PulsusDB, its one exception beside self-telemetry, isn't needed any more. Where another design still names a configured audit export beside self-telemetry, there is none |
| **See** | [11](../product/11-enterprise.md) ENT-019; [T11](../technical/T11-postgres-schema.md) T11-017; [T19](../technical/T19-deployment.md) §4.9, T19-011; [ADR-0106](0106-the-audit-log-tells-everything-to-administrators.md) |

## Decision

If an operator turns it on, the server writes each entry of the audit log as one line, into its own log or a file on its machine, and sends it nowhere: the collector that takes every other log from there takes this one too. PostgreSQL has the original. A cursor for each organisation says up to which entry lines are written; one server at a time writes, by a claim that runs out and with no transaction open, and moves the cursor when the lines are written. So no entry is without its line, one may have two after a crash, and no change waits. A line has what administrators read but for the exact change (of a board its short facts, with old and new titles), a fixed mark, and the entry's id and hash. The hash lets a reader confirm a guess of what is masked, which is accepted.

A sender of our own, over OTLP to a PulsusDB, was built first and dropped before it was merged. It needed an address, a login and a tenant, waits and retries, a way around lines that the source refuses or drops in silence, a state for administrators and a warning when it stood still: all that a collector has already, and that an operator already runs and watches. It also served one kind of source, where a collector reaches any. What we give up: the product can't say whether the lines arrived, so the collector has to be watched, and set so that it keeps what it can't send (the guide has how), and on a machine without one there is only the file.
