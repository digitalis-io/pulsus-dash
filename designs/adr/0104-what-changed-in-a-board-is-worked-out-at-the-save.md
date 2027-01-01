# ADR-0104: What changed in a board is worked out once, at the save, and kept as facts beside the version

| | |
|---|---|
| **Status** | Proposed (2027-01-01) |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md), [ADR-0015](0015-go-bff.md) |
| **See** | [04](../product/04-surfaces.md) SRF-023, SRF-092; [T11](../technical/T11-postgres-schema.md) T11-006, T11-029 to T11-031 |

## Context

The history of a board is a list of up to thousands of versions of up to a megabyte each, and each row has to say in words what its save changed. The patch of the audit
log can't be put into words: it goes by place, so that the first of ten panels removed reads as nine changed panels and one removed. And a list that reads every spec is slow, and
would wait for Git once the specs may be kept there.

## Decision

1. **At the save.** The server compares the two boards while it has both in hand, and writes the facts into the row of the new version. The first version has none. Every writer of a version
   does it: a save, an import over a board, a restore, an alert rule pinned to a new panel.
2. **Facts, not words.** A fact says what (title, panel, section, variable, layout, time, refresh, zone, tags, other), what happened to it (added, removed, changed), its id and name, from and to, and for a panel which parts
   (title, query, kind, look, thresholds, fields, options, description, step, section). The client makes the sentence, in its own language.
3. **By panel.** Panels are paired by id over all grids and sections, then by title and kind where both boards have one such panel. Sections are paired by title and panels, which tells several of one title apart, by id and title, by
   title where both boards have one such section, then by id: an import keeps the ids of panels, but numbers the sections by their place, so that without its first section every other one has the id of its neighbour. Variables are paired by name. Panels
   that only moved or changed their size are one fact with their number.
4. **Cut and ordered.** At most 50 facts, the most telling first, and how many more; names and texts of at most 80 code points. A comparison of two versions is worked out when it is asked for, and isn't cut.
5. **Numbered.** The facts carry the number of the rules they were worked out by. Versions never change, so facts by older rules aren't mended in place: whoever reads them works them out again.

## Consequences

- A list of versions opens no spec, whatever its boards weigh.
- A save takes about a millisecond more for a board of 200 panels, and some hundred bytes.
- Facts name panels and sections of the version before. Who may not see that one doesn't get them (T11-031).
- Versions from before have no facts. They are worked out when a list shows them, within a bound (T11-030).

## Alternatives considered

| Option | Rejected because |
|---|---|
| Words from the stored patch | It goes by place, see above |
| Work it out when the list is opened | 51 specs for each page, and with Git a list that waits for it |
| Keep the sentence | One language, and no wording could ever be changed |
| Fill in the old versions by a migration | It would read every spec of the installation under the migration's locks |
