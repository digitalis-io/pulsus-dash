# T26 — Log panel

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.10-rc · 2027-01-02 |
| **Milestone** | M-UI2 |
| **Related ADRs** | [ADR-0007](../adr/0007-in-house-vis-engine.md), [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0021](../adr/0021-query-planning-is-server-side.md) |
| **Source draft** | plans/225, plans/226, plans/227, plans/228 (not tracked) |

This document is the log stream's reading tools beyond the M-UI1 list: what the board Logs panel and
Query › LogQL show on top of the buffer, pager and virtualised `LogStream` of #66 (as built in
`docs/client/logs.md`; the gap record is [T24](T24-geo-schematic-and-widget-panels.md) §4.9). It is
written in parts, each with its own rule block:

| Part | Scope | Issue | Rules |
|---|---|---|---|
| L1 | Minimap of error density, JSON and logfmt tree expand, JSON prettify | #226 | T26-001–019 |
| L2 | Dedupe (exact, numbers, signature) and context lines around a hit | #227 | T26-020–039 |
| L3 | Log patterns with the NEW badge (VIZ-035) | #225 | T26-040–059 |
| L4 | A fling across slices at frame rate (#136; this revision) | #228 | T26-060–079 |

## 1. Context & problem

[VIZ-034](../product/05-visualisation-catalogue.md#viz-034--log-stream) lists, besides the gutter,
wrap and paging that are met, a minimap of error density, JSON tree expand and prettify; each must be
toggled and have a visible effect, and a fling over 10⁶ lines must hold the frame targets.
[SRF-036](../product/04-surfaces.md#srf-036--log-stream) makes the minimap a scrollbar that jumps to
its densest red band; [SRF-037](../product/04-surfaces.md#srf-037--line-expand-and-links) asks an
expanded line to show its parsed JSON or logfmt tree.

Today `LogStream` holds up to 10⁶ lines (`LogBuffer`), shows a slice of at most 200 000 rows, and its
scrollbar covers only the slice (Q-B1). Rows are 24 px and never measured unless wrapped. The line is
a text node; the Inspector shows a row's parsed fields and metadata (T25-005).

**Approach (L1).** The minimap is a Canvas 2D strip beside the scroller that maps the **whole shown
list** (every held line, or every match of Filter lines), not the slice, so it is also the overview
the slice scrollbar lacks. Error counts come from a per-page prefix array built in the buffer's
existing accept pass, so a redraw is O(bins × log pages) and scrolling only moves a box. Structured
lines are read by one in-house tokenizer that keeps every token as written; the tree and the pretty
text are views of it, built only for mounted rows. Rejected: density over the query's whole time
range from the volume route (it would not match the rows a press jumps to); `JSON.parse` plus
`JSON.stringify` (changes large integers, number spellings and escapes); a tree in the Inspector only
(SRF-037 asks for it on the line).

**Approach (L2).** VIZ-034 also lists dedupe (exact, numbers, signature) and context lines around a
hit. Both are views of the held lines, so the shown list becomes a pipeline: held rows, then Filter
lines (#288), then context, then dedupe. Any active stage renders in the derived list that Filter
lines already lays over the unfiltered one, with its bound. Dedupe folds runs of consecutive equal
rows, compared without allocation and scanned in 4 ms slices, as the filter is. A **hit** is a match
of Filter lines; context adds the held rows around each hit. Rejected: dedupe across the whole
buffer, which reorders rows; context fetched from the server per row (another request shape, and the
query's own line filter would hide the context); a dedupe key without the level, which could fold an
error into an info line.

**Approach (L3).** [VIZ-035](../product/05-visualisation-catalogue.md#viz-035--log-patterns-with-new-badge)
asks for a patterns list with a sparkline and a count per pattern, and a NEW badge on patterns absent
from a baseline window. PulsusDB's `/patterns` answers templates for a **stream selector only** and
returns no baseline diff (R9) and no line filters (R18). So the list has two sources behind one BFF
route: for a query that is just a selector, the BFF diffs two `/patterns` calls and verifies NEW
([T07](T07-scene-query-planner.md) §4.12, the R9 fallback); for a query with a pipeline, the browser
templates the **held** lines with PulsusDB's documented token rules, and the BFF only says which of
those templates its selector's baseline lacks. Rejected: patterns over the selector while the stream
shows a pipeline (counts that disagree with the lines beside them); a client-only diff that fetches the
baseline's lines (10⁶ lines to prove an absence); an online clusterer in the browser (templates that
could never match the server's).

**Approach (L4).** A fling over 10⁶ lines stops at every slice end today because the scroller's
native extent covers at most 200 000 rows: 10⁶ rows of 24 px are 24 × 10⁶ px, past Firefox's element
height limit. L4 gives the list **its own scroll position**: a row index and an offset into that row,
over the whole shown list. The viewport no longer scrolls natively. Wheel, touch, keys and a
scrollbar move the position, and one transform places a small pool of rows. There are no slices, so
nothing stops at a slice end; heights measured above the top move nothing, and the bound of the
derived list rises to the held rows. The position model does not depend on how rows are painted, so
the GPU text of #69 can replace the DOM rows without changing it. Rejected: a scaled native extent
(wheel steps become several rows and the thumb drifts from the rows); re-slicing during a fling (a
`scrollTop` write ends the platform's fling); waiting for #69 (text paint is not what stops the
fling).

## 2. Goals / non-goals

Goals (L1): the minimap, its bins, press, drag and previous/next error; the tree for JSON and logfmt
lines with its keyboard; prettify; the **Display** menu; the saved and URL forms of both toggles;
the budget at 10⁶ held lines; both themes, forced colours and reduced motion.

Non-goals (L1):
- part L2 to L4;
- JSON embedded after a prefix (`level=info {"a":1}`): only whole-line JSON is structured;
- links from tree values to traces and entity Lenses (the rest of SRF-037);
- editing, copying or filtering from a tree node;
- GPU text (#69): the rules hold for the DOM list and carry over.

Goals (L2): the pipeline; the three dedupe modes, their scan, count badge and saved and URL forms;
context lines around Filter lines hits, with gaps; the minimap and error buttons over derived rows.

Non-goals (L2):
- context from the server around a row of the same stream (a follow-up if asked);
- expanding a folded group (turn dedupe off to see its rows);
- dedupe or context beyond the derived list's 10⁶ rows (L4 lifted the bound from 100 000);
- saving the context choice (it belongs to the filter, which is not saved).

Goals (L3): the Lines/Patterns switch; the BFF patterns route and its two answers; the client
templater and index for the loaded source; rows with count, sparkline and the NEW badge; the care
order (AUD-010); the baseline choice and its saved and URL forms; the budget at 10⁶ held lines.

Non-goals (L3):
- filtering to or excluding a pattern, patterns as the default view over 10 000 lines (the rest of
  SRF-034), and "Chart this" (SRF-039);
- GONE patterns and ↑↓ change marks (the route keeps them out of the wire until asked);
- a level per pattern (PulsusDB returns none, R18);
- the Logs workbench's left Patterns region (SRF-034's layout; it reuses this list).

Goals (L4): the position model and layout; wheel, touch, keyboard and scrollbar input with chaining
at the ends; loading while moving; the derived list up to 10⁶ rows; the `bench:log-scroll` sweep
that #136's lab verdict reads.

Non-goals (L4):
- GPU text (#69); the lab run itself (#136);
- the patterns list (≤ 10 000 rows, 24 px, which stays on its virtualiser);
- middle-button autoscroll and the browser's find-in-page beyond mounted rows (limits, as today).

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [VIZ-034](../product/05-visualisation-catalogue.md#viz-034--log-stream) (staged: minimap, JSON tree expand, prettify; part L1) | §4 (T26-001 to T26-010, T26-012), §5 | `unit:log-minimap`; `unit:log-json`; `unit:log-own-time`; `unit:log-stream-json`; `e2e:log-minimap`; `e2e:log-json`; `bench:log-scroll` |
| [SRF-036](../product/04-surfaces.md#srf-036--log-stream) | §4 (T26-001 to T26-004) | `unit:log-minimap`; `e2e:log-minimap` |
| [SRF-037](../product/04-surfaces.md#srf-037--line-expand-and-links) (staged: the JSON and logfmt tree; links later) | §4 (T26-006 to T26-008) | `unit:log-json`; `unit:log-stream-json`; `e2e:log-json` |
| [PRF-020](../product/09-performance-contract.md#prf-020--10⁶-log-lines-scrollable) (with the minimap and prettify on) | §4 (T26-011), §7 | `bench:log-scroll`; `e2e:log-minimap` |
| [VIZ-057](../product/05-visualisation-catalogue.md#viz-057--field-configuration-parity) (the log-view version) | §4 (T26-010), §5.3 | `unit:board-spec-log-view` |
| [IA-022](../product/02-information-architecture.md#ia-022--deep-links-reproduce-the-view) (Query › LogQL `minimap`, `pretty`) | §4 (T26-010), §5.3 | `unit:logs-params` |
| [VIZ-067](../product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel), [VL-016](../product/08-visual-language.md#vl-016--reduced-motion) | §4 (T26-005, T26-007) | `golden:log-stream`; `e2e:log-minimap` |
| [VIZ-034](../product/05-visualisation-catalogue.md#viz-034--log-stream) (staged: dedupe, context lines; part L2) | §4 (T26-020 to T26-027), §5.4 | `unit:log-dedupe`; `unit:log-context`; `unit:log-stream-dedupe`; `e2e:log-dedupe`; `e2e:log-context` |
| [VIZ-057](../product/05-visualisation-catalogue.md#viz-057--field-configuration-parity), [IA-022](../product/02-information-architecture.md#ia-022--deep-links-reproduce-the-view) (`dedupe`; part L2) | §4 (T26-025), §5.3 | `unit:board-spec-log-dedupe`; `unit:logs-params` |
| [VIZ-067](../product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel), [VL-016](../product/08-visual-language.md#vl-016--reduced-motion) (part L2) | §4 (T26-024, T26-026) | `golden:log-stream`; `unit:log-stream-dedupe` |
| [PRF-020](../product/09-performance-contract.md#prf-020--10⁶-log-lines-scrollable) (dedupe over 10⁶ held lines) | §4 (T26-027), §7 | `e2e:log-dedupe` |
| [VIZ-035](../product/05-visualisation-catalogue.md#viz-035--log-patterns-with-new-badge) (part L3) | §4 (T26-040 to T26-052), §5.5 | `unit:logql-patterns-route`; `unit:log-templates`; `unit:log-pattern-index`; `unit:log-patterns-view`; `e2e:log-patterns` |
| [SRF-034](../product/04-surfaces.md#srf-034--patterns-as-the-default-for-large-results) (staged: templates, sparklines, counts, NEW; filter, exclude and the default view later) | §4 (T26-041 to T26-047) | `unit:logql-patterns-route`; `e2e:log-patterns` |
| [AUD-010](../product/01a-audiences-and-perspectives.md#aud-010--care-is-the-default-order) (log patterns: the care order) | §4 (T26-048) | `unit:log-patterns-view` |
| [VIZ-057](../product/05-visualisation-catalogue.md#viz-057--field-configuration-parity), [IA-022](../product/02-information-architecture.md#ia-022--deep-links-reproduce-the-view) (`mode`, `baseline`; part L3) | §4 (T26-051), §5.3 | `unit:board-spec-log-patterns`; `unit:logs-params` |
| [VIZ-067](../product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel), [VL-016](../product/08-visual-language.md#vl-016--reduced-motion) (part L3) | §4 (T26-046, T26-047) | `golden:log-stream`; `unit:log-patterns-view` |
| [VIZ-034](../product/05-visualisation-catalogue.md#viz-034--log-stream) (the 10⁶-line fling; part L4) | §4 (T26-060 to T26-069), §5.6 | `unit:log-viewport`; `unit:log-scroll-input`; `e2e:log-fling`; `bench:log-scroll` |
| [PRF-020](../product/09-performance-contract.md#prf-020--10⁶-log-lines-scrollable), [PRF-001](../product/09-performance-contract.md#prf-001--frame-rate-during-interaction), [PRF-003](../product/09-performance-contract.md#prf-003--input-to-photon), [PRF-005](../product/09-performance-contract.md#prf-005--no-main-thread-long-tasks-during-interaction) (part L4) | §4 (T26-066, T26-069), §7 | `bench:log-scroll`; `e2e:log-fling` |
| [VL-016](../product/08-visual-language.md#vl-016--reduced-motion) (part L4: glides) | §4 (T26-062, T26-064) | `unit:log-scroll-input` |

## 4. Design

#### T26-001 — The minimap maps the shown list
**MUST** — With the minimap on, the list body has a 24 px column (`size.log-minimap`) at its inline
end. Its strip maps the rows of the **shown list** top to bottom in display order: the held rows
`[firstOrd, endOrd)` of the unfiltered list, or the matches of Filter lines while it narrows (#288).
Row `i` of `n` occupies `[i / n, (i + 1) / n)` of the strip height. The strip is drawn for a metric
result never, and for `n = 0` as an empty track.

#### T26-002 — Error density bins
**MUST** — An **error** is a row of level `error` or `critical`. The strip has `B` bins, one per
device pixel row of its height (at most 2 048); with `n ≤ B` each row is its own bin. Bin `b` covers
rows `[⌊b·n/B⌋, ⌊(b+1)·n/B⌋)` and its density is `d = errors / lines` over them. A bin's bar starts
at the track's inline start with length `0` for `d = 0`, else `max(2 px, round(4 px × d / dmax))`,
where `dmax` is the largest density of the strip, so one error never vanishes and the densest band is
the longest. A bar takes a third of the track at most: a list of nothing but errors has a narrow strip, not a red column. Counts come from `LogBuffer.errorsIn` (held rows) or the match list (filtered); a redraw
does no per-row work for held rows.

#### T26-003 — Press and drag jump
**MUST** — A primary press on the strip outside the viewport box jumps so the row under the pointer
(`rowAtY`) is centred; a press on the box keeps the pointer's offset within it. While the pointer is
held, the list follows it, at most one jump per animation frame; release ends the drag. A jump on the
unfiltered list is `scrollToOrd` (a position change from L4, T26-060, counted as a move towards the row for loading, as
today); on the filtered list it is that list's `scrollToIndex`. The press counts as a pointer press
for the anchor rule (it stops the wrap re-anchor). Wheel and touch scrolling over the strip are not
handled.

#### T26-004 — Previous and next error
**MUST** — Above the strip, inside the column, are two 24 × 24 icon buttons, **Previous error** and
**Next error** (`chevron-up`, `chevron-down`). From the first visible row `t`, Next error goes to the
first error below `t` in display order, Previous error to the last error above it; the target is
brought to the second row of the viewport (`scrollTo(max(0, e − 1))`). Focus stays on the button.
The polite announcer (T08-018) says "Error 3 of 41 loaded lines, 12:00:01.123" (the rank among the
shown list's errors, `en-GB` grouping); with none in that direction, "No later error" or "No earlier
error" and nothing moves. Both are disabled while the shown list has no error. They are the keyboard
and screen-reader form of the strip, which is `aria-hidden` and not a tab stop.

#### T26-005 — Minimap look and motion
**MUST** — The track is 12 px wide, centred in the column, `segment-track` fill with 3 px corners
(`radius.tag`); bars are `level-error` in the current theme; the viewport box spans the visible rows
(at least 4 px), `segment-thumb` fill with a 1 px `border-control` edge and 3 px corners, placed by
`transform: translateY` with its height set through CSSOM (T08-023). Scrolling moves only the box,
in the scroll event's frame. A jump by a press or a button glides the box over `motion.fast`
(transform only); turning the minimap on fades the column in over `motion.fast` (opacity only); under
reduced motion both are instant (VL-016). In forced colours bars are `CanvasText` and the box edge
`Highlight`. A theme change redraws the strip. Bar length, not colour, carries density (VIZ-067).

#### T26-006 — Structured lines
**MUST** — `structure(line)` reads a line as:
1. **JSON** when, after ASCII whitespace is trimmed, it begins with `{` or `[` and the whole text is
   one valid JSON value (RFC 8259) of depth ≤ `JSON_MAX_DEPTH` 64 and length ≤ `JSON_MAX_UNITS`
   65 536 UTF-16 units (the decoder's line limit);
2. else **logfmt** when the whole line is two or more `key=value` pairs separated by spaces (key: one
   or more characters other than space, `=` and `"`; value: empty, bare up to the next space, or
   double-quoted with `\"` and `\\` escapes);
3. else **plain**, with the reason (`plain`, `invalid`, `tooDeep`, `tooLong`).

The tokenizer keeps each number and literal exactly as written; strings are decoded for display only;
object members keep their order, duplicates included. Nothing is evaluated and nothing becomes HTML
(T18-013). Results are cached per pager and ordinal (`STRUCT_CACHE` 1 024 entries, least recently
used); only mounted rows are read.

#### T26-007 — Tree expand
**MUST** — Every row has a 24 px disclosure slot after the level tag; a structured row whose tree has at
least one node shows a disclosure button there (`chevron-right`, rotated 90° when open, "Expand line" / "Collapse line",
`aria-expanded`). A press toggles the row and never inspects it. An expanded row shows, below its
line, a tree of 20 px node rows (`size.log-tree-row`), each indented 16 px per depth
(`size.log-tree-indent`): `key: value` with the key in `text-muted` and the value on one line, cut
with an ellipsis (strings in quotes, numbers and literals as written). A container shows
`{…} 3 keys` or `[…] 12 items` until opened. The root is open and its children closed; a container
lists at most `TREE_PAGE` 200 children, then a **Show 200 more (of 1,234)** node. A logfmt line is a
flat tree of its pairs. The tree shows at most `TREE_ROWS` 100 node rows and scrolls inside the row
beyond (as a wrapped line beyond 100 lines). Without wrap and prettify the row's height is exact,
`24 + 20 × min(visible, 100) + 4` px, and is not measured; otherwise it is measured as wrapped rows
are. At most `EXPAND_MAX` 50 rows are open per list: opening a 51st closes the least recently opened.
Open state (rows and their open containers, by JSON Pointer) belongs to the pager and is shared by
the unfiltered and filtered lists; an evicted row's state is dropped. New node rows fade in over
`motion.fast` (opacity only; none under reduced motion).

#### T26-008 — Tree keyboard and screen readers
**MUST** — Rows are focusable as today (Enter on the scroller, ↑ and ↓) whether or not an Inspector
host is present; Enter and Space inspect only with `onInspect`. On a focused structured row → opens
it, and → on an open row focuses its first tree node; ← closes an open row. The tree is a `tree`
named "Fields of the line at ‹time›" with `treeitem` nodes carrying `aria-level`, `aria-setsize`,
`aria-posinset` and, on containers, `aria-expanded`; ↑ ↓ move, → opens or enters, ← closes or goes
to the parent, Home and End go to the first and last node, Enter on a **Show more** node shows the
next page; ← on a closed top-level node and Esc return focus to the row (Esc there does not reach
the page's Esc ladder, T25-007). Keys inside the tree do not move the list's row focus.

#### T26-009 — Prettify
**MUST** — With **Prettify JSON** on, a JSON row's line shows `prettyJson(line)`: the same tokens in
the same order, with only the whitespace between them changed — a line break after `{`, `[` and `,`,
two spaces of indent per depth, `": "` after a key, and `{}` and `[]` for empty containers. Other
rows show their line unchanged. Prettified rows are measured (as wrapped rows), estimated from
`LogBuffer.prettyLinesAt(ord)`: `min(100, 1 + c + 2k)` for a JSON candidate, where `c` is the
structural commas and `k` the non-empty containers counted in the accept pass, which equals the
printed line count for valid JSON. A prettified line shows at most 100 lines and scrolls inside its
row beyond; with wrap on, each printed line wraps. Filter lines, the tree and the Inspector still use
the raw line.

#### T26-010 — The Display menu and saved options
**MUST** — The toolbar gains, after Wrap, a **Display** menu button (`sliders-horizontal`, 28 px)
whose menu holds checkbox items **Minimap** and **Prettify JSON**. Both are controlled props of
`LogStream` like `wrap`. Defaults: minimap on, prettify off. Query › LogQL keeps them in the URL as
`minimap=off` and `pretty=on` (defaults omitted). A board Logs panel starts from its saved
`vis.options.minimap` and `vis.options.prettify` (§5.3) and keeps a viewer's change for the session,
as for wrap (#298); the panel editor's log display gains **Show minimap** and **Prettify JSON**,
writing only values that differ from the defaults. On Query › LogQL narrower than 700 px the toolbar is two rows, Show and
Display over Filter lines, and the order and Wrap lines are the menu's first items. A row there is the level and the time (T26-012) over two
rows of its text, measured; a pattern has its numbers over two rows of its text. Patterns has one row of tools: Show, and Display with Baseline and Sort.

#### T26-011 — Budget
**MUST** — The error prefix array and the pretty-line count are made in the buffer's existing accept
pass: no second pass over a page. A minimap redraw is scheduled at most once per frame, only on a
buffer, shown-list, size or theme change, never on scroll. Tree and prettify work is limited to
mounted rows and the cache. A fling over 10⁶ held lines with the minimap and prettify on meets the
`bench:log-scroll` criteria.

#### T26-012 — A line's own time
**MUST** — A row whose line begins with its own time shows the line as written, without the stored timestamp before it; the text
starts in the timestamp's place. Any other row shows the stored timestamp. This holds for every log list, with and without wrap
and prettify, and on a phone. The own time stands first, or after brackets, a level, a thread, a process, terminal colours, a
syslog priority or the caller of an access log only, or in a time field among the first five of a JSON or logfmt line. It is
in sight where the row is drawn: it ends within the letters that fit, 60 at most, in one row less the labels and the count, in
the rows that a phone draws, or anywhere in these 60 with wrap. Until the width is known the stored timestamp shows; a resize
changes rows by steps. It is the stored time in some zone: to 30 s but for whole quarters of an hour, and with a day from 12
hours behind to 14 before. Digits alone count within a day. One without a day counts only in a list whose range is a day at
most. So another date, an id, a number or a duration leaves the stored timestamp in front, but for what fits by chance.
At most 240 characters of a line are read, and only of rows that are drawn. The Inspector, and the name of an open row's tree,
keep the stored timestamp.

#### T26-020 — The shown list is a pipeline
**MUST** — The shown list is: the held rows, then Filter lines' matches when it has text (#288),
then context around them (T26-023) when Context is not None, then dedupe (T26-021) when Dedupe is
not Off. With no stage active the unfiltered list shows; otherwise the derived list (#288's
`FilteredLogList`, now `DerivedLogList`) shows the result, with the bounds, footer, loading, focus
and fade of #288. Its row bound is `DERIVED_ROWS` 10⁶ shown rows (was `FILTER_ROWS`; 100 000 before L4); past it
the footer says "Showing the first 1,000,000 rows." and, without a filter, "Turn dedupe off to see
the rest." A stage change keeps the top row's ordinal when it is still shown, else starts at the top.

#### T26-021 — Dedupe modes
**MUST** — Two consecutive rows of the sequence the dedupe stage receives are **duplicates** when
they have the same level, the same role (both hits or both context, T26-023), no gap between them,
and their lines are equal under the mode:

| Mode | Lines are equal when |
|---|---|
| Exact | the UTF-16 texts are equal |
| Numbers | they are equal with each maximal run of ASCII digits read as one token `0` |
| Signature | they are equal with every letter and digit (`\p{L}`, `\p{N}`) removed and each run of white space read as one space |

A **group** is a maximal run of duplicates; it shows as its first row, with the count. Comparison
walks both strings and allocates nothing (`sameLine`). Duplicates are only ever adjacent: dedupe
never reorders rows or joins rows across a gap.

#### T26-022 — Dedupe scan
**MUST** — `DedupeIndex` holds the group starts and counts over its input. Over the held rows it
extends the last group with an appended page, joins a re-fetched head page to the first group, and
drops or trims the groups of an evicted page; over a filtered or context sequence it rebuilds when
that sequence changes. It steps as Filter lines does: in the layout effect, then in `setTimeout`
tasks of at most `SLICE_MS` 4 ms and `STEP_ROWS` 4 096 rows, publishing at most every 100 ms. While
it runs the footer says "Deduplicating…"; when done, it says "1,234 duplicate lines hidden" (none
when 0) and the polite announcer says "120 rows for 3,400 loaded lines".

#### T26-023 — Context lines around a hit
**MUST** — With Filter lines active and Context `N` ∈ {2, 5, 10} (default None), the shown sequence
is every held row within `N` rows of a hit in display order, clipped to the held range; overlapping
or touching ranges merge into one **run**. Hits are the matches; the rest are context rows. The
first row of a run after skipped rows carries the **gap**: a 1 px `hairline` rule above it with 4 px
space (the row is 29 px, exact) and the hidden text "1,234 lines skipped". The filter's count stays
"12 of 3,400" (hits), and `aria-setsize` counts shown rows. Context is the list's own state, like the
filter text, and is reset to None when the filter is cleared.

#### T26-024 — Row marks
**MUST** — A group of two or more shows a count badge after the timestamp, if the row has one: `×12` in `font.size.xs`
tabular figures, 16 px high (`size.log-tag`), 3 px corners (`radius.tag`), `segment-track` fill,
`aria-hidden`, with the hidden text "12 identical lines" (Exact) or "12 similar lines" (Numbers,
Signature). With Context on, a hit has a 2 px `accent` bar at its inline start and the hidden word
"match", and a context row shows its line in `text-muted` (the bar, not the tint, tells them apart;
a selected hit shows the selection's bar). In forced colours the badge has a `CanvasText` border and
the bar is `Highlight`. A group's Inspector target is its first row (T25-005).

#### T26-025 — Dedupe control and saved option
**MUST** — The Display menu (T26-010) gains a **Dedupe** section (single choice: Off, Exact,
Numbers, Signature) and a **Context lines** section (None, 2, 5, 10), disabled with the description
"Filter lines first" while the filter is empty. Dedupe is a controlled prop of `LogStream`. Query ›
LogQL keeps it in the URL as `dedupe=exact|numbers|signature` (Off omitted). A board Logs panel
starts from its saved `vis.options.dedupe` (§5.3) and keeps a viewer's change for the session; the
panel editor's log display gains a **Dedupe** select writing only a value other than Off.

#### T26-026 — Minimap and errors over derived rows
**MUST** — The minimap (T26-001) and the error buttons (T26-004) map the derived list's shown rows.
A row represents its group's lines: `linesIn` sums the counts, and `errorsIn` sums the counts of
error rows (a group is all errors or none, T26-021). A gap is not drawn. Turning a stage on or off
redraws once; the list's motion is #288's (opacity over `motion.fast`, none under reduced motion).

#### T26-027 — Budget
**MUST** — Dedupe over 10⁶ held lines in any mode finishes in slices with the longest frame gap
under 250 ms while it runs; a context sequence of 100 000 shown rows builds in one pass over the
hits; a minimap redraw over the derived list reads prefix sums of the counts, not every row.

#### T26-040 — Lines and Patterns
**MUST** — The toolbar gains, before Filter lines, a **Show** segmented control (**Lines**,
**Patterns**), the controlled prop `mode` (default `lines`; absent `onModeChange`, no control). In
Patterns the body shows `PatternList` in place of the lines; the lists of lines stay mounted with
`inert` and `visibility: hidden` (as under Filter lines), so Lines shows the same top row again.
Patterns hides Filter lines, the order control, Wrap and Display, and shows **Baseline** and
**Sort** (T26-048, T26-051). A metric result offers no Show control. The switch fades the list in
over `motion.fast` (opacity only; none under reduced motion).

#### T26-041 — The pattern source
**MUST** — Showing Patterns for a pager (and each new pager or baseline while shown) calls
`queryPatterns` with the pager's `query`, `vars`, `fromMs`, `toMs` and the baseline; the answer is
kept per pager and baseline, so leaving and returning sends nothing. `kind: 'patterns'` is the
**server source**: the list is its patterns. `kind: 'pipeline'` is the **loaded source**
(T26-044). A rejection shows "Could not load patterns." with Retry in the list body; an abort is not
an error. The answers live with the pager (`LogPager.patterns`, at most one call per baseline): an
unmount of the stream over the same pager (full screen opening or closing) keeps them and sends
nothing; a new pager disposes the old one, which aborts its calls and ignores later answers. A
`pipeline` answer starts the loaded source (T26-044) in the list body.

#### T26-042 — The patterns route
**MUST** — `POST /api/dash/v1/query/logql/patterns` (`query.read`) prepares the text as the range
route does (`logs.Prepare`, the virtual guard first, variables substituted) and classifies it. The
baseline window `B` has the length of `W = [from, to)`: `prev` ends at `from`, `1d` and `7d` are
`W` shifted back 86 400 000 or 604 800 000 ms. The step is
`max(10 s, ⌈(to − from) / SPARK_BINS / 10 s⌉ × 10 s)` for both calls.
- **Selector only** (one selector, nothing but white space around it): the two
  `/api/logs/v1/patterns` calls of T07 §4.12 over `W` and `B`, in parallel. Each pattern of `W`
  keeps PulsusDB's order; its `total` sums its samples and `bins` folds them onto `SPARK_BINS` 60
  equal bins of `W` (bin `⌊(t − from) × 60 / (to − from)⌋`). It is `new` when `B`'s list lacks it
  and `B` is not empty, else `seen`. The first `NEW_VERIFY` 10 `new` patterns with a fragment
  (T26-043) are checked by `sum(count_over_time(<text> |~ "<regex>" [<len B>]))` evaluated 1 ns
  before `B`'s end, so the range is exactly `[lo, hi)`; the regex is the fragment's literal runs
  quoted, each white-space run `[\s\v]+`, so every spacing the template normalises matches. A
  non-zero count makes them `seen`.
- **Otherwise**, without `templates`: `{kind: 'pipeline'}` and no upstream call. With `templates`
  (1 to 200, each at most 512 bytes; else `400 patterns.templates`): one `/patterns` call over the
  text of the query's first selector for `B`, a `status` per template as above, the verification
  over the **whole** text (the pipeline applies).

`baselineEmpty` is true when `B`'s list is empty; then every status is `seen`. `truncated` is true
when a list has 1 000 entries. PulsusDB errors map as on the volume route.

Totals and bins saturate at 2⁶³ − 1 (`pattern_coverage.saturated`). `new` is set only when a count
proved absence: every value finite and exactly 0 (or an empty vector) and the answer complete (not
truncated, no warnings, no skipped histograms); a value above 0 makes the pattern `seen`. A count
that fails, is over the sent-bytes limit (not sent), or answers NaN, ±Inf or anything not numeric,
and every candidate past the 10-check cap or without a fragment, is `unverified`, with the warning
"NEW not verified for n patterns"; a count failure never fails the request. At most 4 counts run at
a time. The statuses' `truncated` reads `B`'s list only. `templates` with no closed selector in the
text are `400 query.invalid`. Every body carries `planned`; a body that ran the diff names the
fallback in `completeness.approximation` (`pattern_diff`, T07-024) with `pattern_coverage`.

#### T26-043 — Templates in the browser
**MUST** — `templateOf(line)` follows PulsusDB's documented token classes: the line's first 1 024
UTF-8 bytes (cut at a code point) are split on runs of white space into at most 64 tokens; a token
keeps its leading run of `( [ { < " '` and trailing run of `) ] } > " ' , ; : .`; of the core, a
`key=value` or `key:value` (key non-empty) keeps the key and separator and classifies the value,
else the whole core is classified: it becomes `<_>` when it has an ASCII digit or is over 64 bytes.
Tokens are joined by one space and the result cut at 512 bytes. A template's **fragment** is its
longest literal run between `<_>` marks, trimmed, if at least 3 bytes. Cases are in the shared
fixture `wire/fixtures/json/log-templates.json`, read by the TS and Go tests.

#### T26-044 — The loaded source
**MUST** — With the loaded source, `PatternIndex` templates the held rows. It steps as dedupe does
(T26-022: layout effect, then `SLICE_MS` 4 ms and `STEP_ROWS` 4 096 rows, publishing at most every
100 ms), stores per held page a `Uint32Array` of template ids, adds appended and re-fetched pages,
and subtracts evicted ones. It keeps at most `PATTERN_MAX` 10 000 templates; a line of any later
template counts in **Other**, shown as the footer "1,234 lines in other patterns". Each template
has a total and `SPARK_BINS` counts over the pager's window. The index is built only once Patterns
is first shown for a pager, and dropped with it. When a scan settles (at most every 2 s), the first
200 templates in care order without a status are sent as `templates`; until a template's status
arrives it has no badge. Per held page the codes are `id × 64 + bin` (4 bytes a row), the pages keyed
by page index and fingerprint and pruned on every pager change (also while Lines is shown). A slot
is freed when its template's held rows reach 0 (its key, statuses and fade memory dropped) and may
then be reused; the pages with Other rows are then rescanned through the same slicer, promoting
Other templates in page order up to the cap. Status calls: the batch is the first 200 templates
without a status in Care order; one call in flight per pager; send times at least 2 s apart; only
for the shown baseline and only after the scan settles; `baselineEmpty` ends the calls (every
present and later template `seen`); an answer of another `kind` or length is a failed call.

#### T26-045 — Pattern rows
**MUST** — `PatternList` is virtualised over 24 px rows (`size.log-row`, exact, never measured):
the badge slot (40 px), the count (72 px, end-aligned, `font.size.sm` tabular figures, `en-GB`
grouping), the sparkline (96 × 16 px), then the template in `--font-mono` `font.size.sm` on one
line with an ellipsis, each `<_>` in `text-muted`. The full template is the row's tooltip. A row's
hover is `surface-hover` with 4 px corners. The template is a text node (T18-013).

#### T26-046 — Sparkline
**MUST** — An inline SVG (`aria-hidden`) of the row's 60 bins: a path through the bin centres at
`y = 15 − round(14 × c / cmax)` px, `cmax` the row's own largest bin, stroked 1 px in `accent`
and filled down to the base at `opacity.tag`; a row whose bins are all 0 draws a 1 px `hairline`
base. In forced colours the stroke is `CanvasText` and there is no fill. It never animates.

#### T26-047 — The NEW badge
**MUST** — A `new` row shows **NEW** in its badge slot: 11 px semibold, 16 px high
(`size.log-tag`), 4 px inline padding, 3 px corners (`radius.tag`), on the `accent` tint (the tint
pattern), with the hidden text "absent from the baseline". A badge that arrives after the row is
shown fades in over `motion.fast` (opacity only; none under reduced motion): "shown" means the row
was rendered without a status for the shown baseline before the status arrived; a row mounted with
its status known never fades, and the fade is kept across a re-sort. In forced colours it
has a `CanvasText` border. The word, not the colour, is the mark (VIZ-067). An `unverified` row
shows no badge.

#### T26-048 — Care order
**MUST** — **Sort** (a select, session state) is **Care** (default), **Count** or **A–Z**. Care:
`new` first, then total descending, then the template in code-unit order; Count: total
descending, then the template; A–Z: `Intl.Collator('en-GB')` over the template. Care sorts an
`unverified` row as `seen`. Statuses that arrive re-sort Care once per publish, keeping the
focused row in view.

#### T26-049 — Summary and announcements
**MUST** — A 24 px line above the list in `font.size.xs` `text-muted` says "142 patterns · 3 new ·
baseline 7 days earlier", then "· top 1,000 patterns" when `truncated` and, for the loaded source,
"· from 3,400 loaded lines", and "· n not checked" when `pattern_coverage.unverified` n is above 0.
With `baselineEmpty` it says "No lines in the baseline window; NEW is
not shown". While statuses are pending, "Checking the baseline…", the summary's last part; when the
status call fails, "Could not check the baseline." with Retry, and no badges for that baseline until
Retry succeeds. The loaded summary has no "top 1,000 patterns" (its list is not the route's), and
its "n not checked" counts the `unverified` statuses. No patterns: "No patterns in this time
range". The polite announcer (T08-018) says "142 patterns, 3 new" once the list is complete. While
Patterns is shown, Explore's completeness notice and the board panel's header badge (PRF-031) read
the shown answer's completeness (its `truncated` includes the 1 000 cap, its warnings "NEW not
verified for n patterns") with the note "NEW compares templates with the baseline window; n not
checked" when `approximation` is set; there is none while it loads, after a failure or for the
loaded source's `pipeline`, and Lines shows the pager's again.

#### T26-050 — Keyboard and screen readers
**MUST** — The list is a named `region` ("Log patterns") and a tab stop holding a `list`; rows are
`listitem`s with `tabIndex=-1`, `aria-posinset` and `aria-setsize`; Enter on the region focuses the
first visible row, ↑ and ↓ move by one row. A row reads "NEW, absent from the baseline. 1,832
lines. ‹template›" (the badge part only when `new`). A row has no press action in L3.

#### T26-051 — Baseline control and saved options
**MUST** — **Baseline** is a select: **Previous window**, **1 day earlier**, **7 days earlier**
(default). `mode` and the baseline are controlled props of `LogStream`. Query › LogQL keeps them in
the URL as `view=patterns` and `baseline=prev|1d` (defaults omitted). A board Logs panel starts from
its saved `vis.options.mode` and `vis.options.patternBaseline` (§5.3) and keeps a viewer's change
for the session; the panel editor's log display gains **Show** and **Baseline**, writing only values
other than the defaults.

#### T26-052 — Budget
**MUST** — Patterns cost nothing until shown. The server source is one route call per pager and
baseline (two upstream calls and at most 10 counts). The loaded source over 10⁶ held lines finishes
in slices with the longest frame gap under 250 ms (recorded with the scan time), holds at most
4 bytes per held row plus `PATTERN_MAX` × (60 × 4 bytes + the template), and sends at most one
status call per 2 s. Switching Lines and Patterns rebuilds neither list.

#### T26-060 — One position over the shown list
**MUST** — The unfiltered and the derived lists each hold a **position** `{index, offset}`: the
shown row at the viewport's top and the pixels of it above the top (`0 ≤ offset < height`). It is
the only scroll state: there is no slice, no `scrollTop` and no native vertical scrolling (the
viewport is `overflow-y: hidden`; horizontal overflow of unwrapped lines stays native). Every move
(T26-062 to T26-065, `scrollToOrd`, `scrollToIndex`) sets the position; where L1 and L2 say
re-slice, read a position change. `DERIVED_ROWS` becomes 10⁶, and `FILTER_PX` is removed.
`DEFAULT_VIEW`, `ViewLimits` and the `view`, `onReslice` and `onScrollWrite` props are removed.

#### T26-061 — Layout
**MUST** — From the position, `layoutRows` walks down from `index` until the rows cover the viewport
plus `OVERSCAN` 10 rows each side, using each row's height: 24 px exact, or for wrapped,
prettified or open rows the measured height, else the estimate (as today). A pool of row elements,
keyed by slot (`index mod pool`), shows those rows (`pool = ⌈viewport / 24⌉ + 2 × OVERSCAN + 2`); React renders only when
`[first, end)` changes. The row layer is placed by one `transform: translateY(−offset − above)` and
each row's `top` through CSSOM (T08-023). Measuring is by one shared `ResizeObserver` per list on
its mounted measured rows (`data-log-measure`; a slot showing another row is observed again); a
measured height goes into `measuredPx` by ordinal and replaces the estimate in every walk
(`layoutRows`, `endPos`, `fractionOf`). A change lays the list out again in the next loop frame:
rows from the changed one down get their new `top`, and for a change above the top row `above`
and the transform with it, so a height change of a row at or above the top changes no shown pixel
(the offset moves only if the top row shrinks below it); below it, the rows below move.

#### T26-062 — Wheel
**MUST** — A non-passive `wheel` listener on the viewport turns `deltaY` into pixels (mode 0 as is;
mode 1 × 24 px; mode 2 × the viewport height − 24 px) and moves the position once per animation
frame by the sum. A **nested scroller** under the pointer (a wrapped line, a printed line past
100 lines, an open tree: `data-log-nested`) that can scroll in the event's direction takes the
whole event natively; only once it is at that boundary does the list take the input, from the
next event; no event is split. The list calls `preventDefault` only when it can move that way, or
within the latch: it moved less than `LATCH_MS` 300 ms ago and the previous wheel is less than
300 ms old. Otherwise the event chains natively to the board or the page: nothing in the list has
`overscroll-behavior-y`. Events with `ctrlKey` or a dominant `deltaX` are not
handled. One event of more than 72 px (a mouse notch) glides over `motion.fast` with ease-out; the
sum of a run of glides is kept, so a new notch extends the run. Under reduced motion it jumps.

#### T26-063 — Touch and pen
**MUST** — The viewport has `touch-action: pan-x pinch-zoom`; a primary touch or pen pointer
drags the position 1:1; each move goes to the nested scroller under the press while it can scroll
that way (at the move's start), else to the list. On release, the velocity over the last 100 ms (from the last move before them), by the times at which the finger was there and not those at which a busy page hears of it, continues as momentum
`v(t) = v₀ · e^(−t / 325 ms)`, at the last move's target, and stops below 0.02 px/ms, at an end (the nested scroller's boundary
for its momentum), or on any press, wheel or key; a cancelled pointer has none.
Momentum is kept under reduced motion: it is the platform's response to the gesture, not added
motion. A text selection drag held above or below the viewport moves the list by up to 40 rows a
second, in proportion to the distance.

#### T26-064 — Keys
**MUST** — On the focused viewport or a focused row (not from an editable target or a nested
control using the key), ↑ and ↓ move by 24 px (rows keep their own ↑ ↓ focus moves, T25-005, with
`preventScroll`, then the row is brought into view), Page Up and Page Down and Space and
Shift+Space by the viewport height less 24 px, and Home and End go to the first and the last row:
more than two viewports away the position jumps to one viewport short, then glides. Page, Space,
Home and End glide over `motion.fast` (transform only; none under reduced motion). Space on a row
with an Inspector host inspects it (T25-005) and does not page. From a row, when the glide ends
(at once under reduced motion) focus goes, with `preventScroll`, to the first row (Home), the last
(End), else the first fully visible row. Focus moving to a row outside the view brings it fully
into view. A key stops momentum.

#### T26-065 — Scrollbar
**MUST** — With the minimap on, its strip and box (T26-001 to T26-005) are the scrollbar. With it
off, a 12 px column at the inline end holds a clear 9 px track and the thumb of every scroll bar
([VL-029](../product/08-visual-language.md): `border-field`, at least 24 px long, seen while the pointer or the focus is in the
list, always on touch and under increased contrast). Both map the **row
fraction** `(index + offset / height) / n`, as the minimap maps rows, so unknown heights never move
the thumb. A drag sets the position from the pointer at most once per frame, and at or past the
track's or the strip's ends it goes to the first or the last row; a press on the track moves one
viewport towards the pointer. The column is `aria-hidden` (the keys are the accessible
form). In forced colours the thumb is `CanvasText`.

#### T26-066 — Ends, loading and momentum
**MUST** — The position is clamped so the last row (the tail sentinel) ends at the viewport's
bottom, and the first starts at its top. A frame whose input is not 0 and whose move falls short
of it (`|moved| < |input|`, signed) has met an end: it ends the glide and the momentum and drops
the pending px, at the head and the tail alike, and nothing restarts the motion (a later head or
tail page only changes the length). Loading near the ends is as today, read from the
position's rows, and the reader's direction from the sign of each move. A page appended while a
fling or a glide runs extends the list under it: the motion continues and stops only at an end.
Eviction at the head lowers `index` by the evicted rows, so nothing on screen moves.

#### T26-067 — Anchoring
**MUST** — The anchor is the position itself, as an ordinal and offset: a wrap, prettify, tree or
stage change keeps the top row's ordinal and offset when it is still shown (else T26-020's rule),
with no re-apply loop. `scrollToOrd(ord)` and `scrollToIndex(i)` set `{i, 0}`, clamped.

#### T26-068 — Screen readers
**MUST** — The region, `list` and `listitem` roles, `aria-posinset` and `aria-setsize` stay as
today; only pooled rows are in the tree. The region's arrow, Page, Home and End keys are T26-064's,
so they scroll as natively before.

#### T26-069 — Budget
**MUST** — While moving, a frame runs the layout and the pool update in at most 4 ms of script on
(b), with no forced layout but the measuring of new wrapped rows; a fling at 250 rows a frame
keeps it. A sweep over 10⁶ held rows (wheel flings from 1 000 rows before ordinals 200 000,
400 000, 600 000 and 800 000, and a thumb drag from the first row to the last in 3 s) meets the
`bench:log-scroll` criteria, with no **stall** (a frame during input in which the position does
not move while the list could). The loop runs only while something moves.

## 5. Interfaces

### 5.1 Buffer and minimap (`logs/logBuffer.ts`, `logs/minimap.ts`)

```ts
// LogBuffer additions; per held page: errPrefix Uint16Array(count + 1), pretty Uint8Array(count).
errorsIn(from: number, to: number): number;        // errors in [from, to) ∩ held
nextError(from: number, dir: 1 | -1): number | null; // first error ord ≥ from (dir 1) or ≤ from (dir −1), skipping pages with none
prettyLinesAt(ord: number): number;                 // 0: not a JSON candidate, else 1…100

export interface MinimapSource {
  readonly length: number;                          // rows of the shown list
  errorsIn(i0: number, i1: number): number;         // errors among the lines rows [i0, i1) represent
  linesIn(i0: number, i1: number): number;          // lines rows [i0, i1) represent (i1 − i0 in L1)
  nextError(i: number, dir: 1 | -1): number | null; // a row index
}
export function heldSource(b: LogBuffer): MinimapSource;                    // i = ord − firstOrd
export function matchSource(b: LogBuffer, ords: ArrayLike<number>, n: number): MinimapSource;
export function minimapBins(src: MinimapSource, bins: number): Float32Array; // density per bin
export function barLength(d: number, dmax: number): number; // T26-002
export function rowAtY(y: number, heightPx: number, n: number): number;     // ⌊y / h × n⌋ clamped
export function boxOf(top: number, visible: number, n: number, heightPx: number): { y: number; h: number };
export const MINIMAP_MAX_BINS = 2048;
```

### 5.2 Structured lines (`logs/structured.ts`) and the stream

```ts
export type JsonNode =
  | { readonly kind: 'object'; readonly entries: readonly { key: string; value: JsonNode }[] }
  | { readonly kind: 'array'; readonly items: readonly JsonNode[] }
  | { readonly kind: 'string'; readonly text: string }              // decoded
  | { readonly kind: 'number' | 'literal'; readonly raw: string };  // as written
export type Structured =
  | { readonly kind: 'json'; readonly root: JsonNode }
  | { readonly kind: 'logfmt'; readonly pairs: readonly { key: string; value: string }[] }
  | { readonly kind: 'plain'; readonly reason: 'plain' | 'invalid' | 'tooDeep' | 'tooLong' };
export function structure(line: string): Structured;
export function prettyJson(line: string): string | null;  // null unless structure(line).kind === 'json'
export function prettyLineCount(line: string): number;    // the accept-pass count, 0 if not a candidate
export interface TreeRow { readonly path: string; readonly depth: number; readonly key: string;
  readonly value: string; readonly container: 'object' | 'array' | null; readonly open: boolean;
  readonly more: number /* > 0: a "Show more" row */ }
export function treeRows(s: Structured, open: ReadonlySet<string>, shown: ReadonlyMap<string, number>): TreeRow[];
export const JSON_MAX_UNITS = 65_536, JSON_MAX_DEPTH = 64, TREE_ROWS = 100, TREE_PAGE = 200,
  EXPAND_MAX = 50, STRUCT_CACHE = 1024;

// LogStreamProps additions (controlled, as wrap):
readonly minimap?: boolean;                        // default true
readonly onMinimapChange?: (on: boolean) => void;  // absent: no Minimap item
readonly prettify?: boolean;                       // default false
readonly onPrettifyChange?: (on: boolean) => void; // absent: no Prettify JSON item
// LogStreamHandle and the filtered list's handle gain: scrollToIndex(i: number): void
```

### 5.3 Saved and URL forms

| Where | Key | Values | Default | Rule |
|---|---|---|---|---|
| Board spec, Logs panel `vis.options` (the **log-view version**, the next free number, [T24](T24-geo-schematic-and-widget-panels.md) §5.0) | `minimap` | bool | `true` | a bool, no rule (as `wrap`); the upcaster from the preceding version is the identity |
| same | `prettify` | bool | `false` | same |
| Query › LogQL URL (`state/logsParams.ts`) | `minimap` | `off` | on | the first value; any other value is on |
| same | `pretty` | `on` | off | the first value; any other value is off |
| Board spec, Logs panel `vis.options` (the **log-dedupe version**, the next free number) | `dedupe` | `off`, `exact`, `numbers`, `signature` | `off` | another value is `board.options.dedupe.invalid`; identity upcaster |
| Query › LogQL URL | `dedupe` | `exact`, `numbers`, `signature` | off | the first value; any other value is off |
| Board spec, Logs panel `vis.options` (the **log-patterns version**, the next free number) | `mode` | `lines`, `patterns` | `lines` | another value is `board.options.mode.invalid`; identity upcaster |
| same | `patternBaseline` | `prev`, `1d`, `7d` | `7d` | another value is `board.options.patternBaseline.invalid` |
| Query › LogQL URL | `view` | `patterns` | lines | the first value; any other value is lines |
| same | `baseline` | `prev`, `1d` | 7d | the first value; any other value is 7d |

`LogDisplay` gains `minimap: boolean` and `prettify: boolean`. Go and TS validate the same fixture
`v‹N›-log-view.json` and agree on its canonical hash, as for the log-display version. L2 adds
`dedupe: DedupeMode` to `LogDisplay` and the fixture `v‹N›-log-dedupe.json`. L3 adds `mode: LogMode`
and `patternBaseline: PatternBaseline` and the fixture `v‹N›-log-patterns.json`.

### 5.4 Dedupe and context (`logs/dedupe.ts`, `logs/context.ts`)

```ts
export type DedupeMode = 'off' | 'exact' | 'numbers' | 'signature';
export function sameLine(mode: Exclude<DedupeMode, 'off'>, a: string, b: string): boolean;
export interface ShownSequence {            // what a stage hands to the next
  readonly length: number;
  ordAt(i: number): number;
  hitAt(i: number): boolean;                // true for every row without context
  gapBefore(i: number): number;             // held rows skipped before row i, 0 if none
  countAt(i: number): number;               // lines row i represents (1 before dedupe)
}
export function heldSequence(b: LogBuffer): ShownSequence;
export function matchSequence(ords: ArrayLike<number>, n: number): ShownSequence;
export function contextSequence(hits: ArrayLike<number>, n: number, held: OrdRange, ctx: 2 | 5 | 10): ShownSequence;
export class DedupeIndex {
  constructor(mode: Exclude<DedupeMode, 'off'>);
  step(buffer: LogBuffer, input: ShownSequence, rows: number): boolean;  // true when done
  view(): ShownSequence;                    // group starts, counts summed
  readonly hidden: number;                  // input lines folded away
  readonly version: number;
}
export const DERIVED_ROWS = 100_000 /* 1_000_000 from L4 */, CONTEXT_CHOICES = [0, 2, 5, 10] as const;
// LogStreamProps: readonly dedupe?: DedupeMode (default 'off'); readonly onDedupeChange?: (m: DedupeMode) => void;
// MinimapSource gains sequenceSource(b: LogBuffer, s: ShownSequence) with prefix sums of countAt.
```

### 5.5 Patterns (route, `api/`, `logs/templates.ts`, `logs/patterns.ts`, `logs/PatternList.tsx`)

```ts
// POST /api/dash/v1/query/logql/patterns — LogqlPatternsRequest / LogqlPatternsResponse (OpenAPI)
export type PatternBaseline = 'prev' | '1d' | '7d';
export interface PatternsRequest {
  query: string; fromMs: number; toMs: number; baseline: PatternBaseline;
  templates?: readonly string[];            // 1…200, each ≤ 512 bytes: the loaded source's statuses
  timeoutMs?: number; vars?: Readonly<Record<string, VarValue>>;
  filters?: readonly LabelFilter[];         // the board's f= (#193)
}
export type PatternStatus = 'new' | 'seen' | 'unverified';
export type PatternsResult =
  | { kind: 'patterns'; planned: LogPlanned; stepMs: number; baselineEmpty: boolean; truncated: boolean;
      patterns: readonly { template: string; total: number; bins: readonly number[] /* 60 */;
                           status: PatternStatus }[]; completeness: Completeness;
      approximation: 'pattern_diff' | null; coverage: PatternCoverage | null }
  | { kind: 'statuses'; planned: LogPlanned; baselineEmpty: boolean; truncated: boolean;
      statuses: readonly PatternStatus[] /* request order */; completeness: Completeness;
      approximation: 'pattern_diff' | null; coverage: PatternCoverage | null }
  | { kind: 'pipeline'; planned: LogPlanned };
// PatternCoverage: completeness.pattern_coverage camelCased (listCap, verifyCap, candidates,
// verifiedNew, verifiedSeen, unverified, saturated); approximation: completeness.approximation.
// Api gains: queryPatterns(tenant: string, req: PatternsRequest, signal?: AbortSignal): Promise<PatternsResult>;

export function templateOf(line: string): string;          // T26-043
export function fragmentOf(template: string): string | null;
export class PatternIndex {
  step(buffer: LogBuffer, window: { fromMs: number; toMs: number }, rows: number): boolean; // true when done
  prune(buffer: LogBuffer): void;           // subtract the pages no longer held (#377)
  patterns(): readonly { id: number; template: string; total: number; bins: Uint32Array }[];
  takeFreed(): string[];                    // templates whose slot was freed since the last call
  readonly other: number;                   // lines in templates past PATTERN_MAX
  readonly version: number;
}
// LogBuffer (#377): heldPageCount; heldPage(i): { k, firstOrd, count, fingerprint, frame } | null
// (the held page itself, no copy). sparkPath(bins: ArrayLike<number>) (live Uint32Array bins).
// LoadedPatterns (#377, the lazy chunk): one per pager, kept by PatternCache.loaded(make) and
// disposed with it; index: PatternIndex; statuses(baseline); show(api, baseline); hide(); pump();
// retry(baseline); dispose() aborts the call in flight. STATUS_GAP_MS = 2000.
export type LogMode = 'lines' | 'patterns';
export type PatternSort = 'care' | 'count' | 'az';
export function sortPatterns<T extends { template: string; total: number; status?: PatternStatus }>(
  rows: readonly T[], sort: PatternSort): T[];
export const SPARK_BINS = 60, PATTERN_MAX = 10_000, STATUS_BATCH = 200, NEW_VERIFY = 10;
// LogStreamProps: mode?: LogMode (default 'lines'); onModeChange?; patternBaseline?: PatternBaseline
// (default '7d'); onPatternBaselineChange?; patternsApi?: Pick<Api, 'queryPatterns'> (Show needs
// both onModeChange and patternsApi, else the stream is Lines)
```

The wire is snake_case (`from`, `to`, `timeout_ms`, `step_ms`, `baseline_empty`); these camelCase
names are the client's, mapped in #376. A body that ran the diff carries
`completeness.approximation: 'pattern_diff'` and `completeness.pattern_coverage` (`list_cap`,
`verify_cap`, `candidates`, `verified_new`, `verified_seen`, `unverified`, `saturated`).

The JSON answer is the `log_patterns/1` columns ([T04](T04-wire-format-and-data-plane.md)) that L3
uses: `level`, `baseline_total` and the GONE and ↑↓ statuses stay out until a design shows them.

### 5.6 Position and input (`logs/viewport.ts`, `logs/useLogScroll.ts`, `logs/useLogWindow.ts`, `logs/LogScrollbar.tsx`)

```ts
export interface ScrollPos { readonly index: number; readonly offset: number }
export interface RowHeights {                                            // rows; i = length: the sentinel
  readonly length: number; heightAt(i: number): number;
  readonly uniformPx?: number | undefined;                               // every row that high: O(1) moves
}
export function endPos(h: RowHeights, viewportPx: number): ScrollPos;    // the sentinel's bottom on the viewport's
export function movePos(p: ScrollPos, dy: number, h: RowHeights, viewportPx: number):
  { pos: ScrollPos; moved: number };                                     // clamped (T26-066)
export function layoutRows(p: ScrollPos, viewportPx: number, h: RowHeights):
  { first: number; end: number; tops: Float64Array; above: number };     // with OVERSCAN
export function fractionOf(p: ScrollPos, h: RowHeights): number;          // row fraction
export function posAtFraction(f: number, h: RowHeights, viewportPx: number): ScrollPos;
export function shiftForEviction(p: ScrollPos, removedBefore: number): ScrollPos;
export class Momentum {                                                    // T26-063
  constructor(v0PxPerMs: number);
  step(dtMs: number): number;                                              // px this step; 0 when done
  readonly done: boolean;
}
export function wheelPixels(e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>, viewportPx: number): number;
export function canScroll(el: HTMLElement, sign: 1 | -1): boolean;       // a nested scroller's room
export const OVERSCAN = 10, LATCH_MS = 300, MOMENTUM_TAU_MS = 325, MOMENTUM_MIN = 0.02,
  WHEEL_GLIDE_PX = 72, SCROLLBAR_PX = 12, THUMB_MIN_PX = 24, MOMENTUM_WINDOW_MS = 100;

// useLogScroll(viewport, host, {enabled, onFrame}): the wheel, pointer and key wiring, one rAF loop
// while something is pending; each frame reports a FrameSample.
export interface FrameSample { readonly t: number; readonly input: number; readonly moved: number;
  readonly clamped: boolean; readonly wheelTs: readonly number[] }       // #380's stalls, input to rAF
// useLogWindow({heights, ordAt, measured, measureKey, enabled, shift, onView, onFrame}): the position,
// the window [first, end) and its pool, the shared ResizeObserver, the keys; LogView per move.
// LogStreamHandle: scrollToOrd, scrollToIndex, scrollBy(dy), position() {index, offset, ord};
// DerivedLogListHandle: scrollToIndex, scrollBy, scrollToFraction, pageBy, stop, position.
```

## 6. Data & storage

No Postgres change: the options live in the board spec document. The client holds per held page
3 bytes per row more (2 MiB and 1 MiB at 10⁶ rows), released with the page. L3's loaded source adds
4 bytes per held row while Patterns has been shown, and at most about 5 MiB of templates and bins.

## 7. Performance budget

| Item | Budget | Gate |
|---|---|---|
| Accept pass with the prefix and pretty count | no second pass; `bench:log-page-load` lab threshold unchanged | `bench:log-page-load` |
| Minimap redraw at 10⁶ held, 2 048 bins | ≤ 2 ms on (b); ≤ 1 per frame; none on scroll | `e2e:log-minimap` (annotation), `unit:log-minimap` (no redraw on scroll) |
| Drag over 10⁶ held rows for 2 s | ≤ 1 jump per frame; longest frame gap < 250 ms (recorded), lab: median ≤ 1 vsync | `e2e:log-minimap`; `bench:log-scroll` |
| `structure` of a 65 536-unit line | ≤ 2 ms on (b) | `unit:log-json` (reported) |
| Fling, minimap and prettify on | `bench:log-scroll` criteria | `bench:log-scroll` |
| Dedupe of 10⁶ held lines, any mode | longest frame gap < 250 ms while scanning (recorded with the scan time) | `e2e:log-dedupe` |
| Context sequence of 100 000 rows | one pass over the hits, ≤ 10 ms on (b) | `unit:log-context` (reported) |
| Patterns route, server source | 2 upstream calls in parallel + ≤ 10 counts; the fold O(samples) | `unit:logql-patterns-route` |
| Loaded source over 10⁶ held lines | longest frame gap < 250 ms while scanning (recorded with the scan time); ≤ 1 status call per 2 s | `e2e:log-patterns` |
| `templateOf` | ≤ 2 µs per 200-byte line on (b) | `unit:log-templates` (reported) |
| A frame while moving (L4) | ≤ 4 ms script on (b) at 250 rows a frame; no forced layout but new wrapped rows | `bench:log-scroll` (annotation) |
| Sweep over 10⁶ held rows | `bench:log-scroll` lab criteria; 0 stalls (always) | `bench:log-scroll`; `e2e:log-fling` |

## 8. Security, tenancy & RBAC

No new request or route; the tree and pretty text are text nodes of the held line (T18-013, no
`innerHTML`). Lines stay per tenant in the pager; the cache is the pager's and is dropped with it.
L3's route is tenant-scoped and `query.read`, as the range route: the virtual guard runs first, the
templates sent are only compared and quoted as a `"…"` string (`FuzzEncodeDQ`), never spliced raw,
and its upstream calls take the tenant's slots and deadline (T06-010).

## 9. Failure modes & degradation

| Case | Behaviour |
|---|---|
| `getContext('2d')` is null | no strip; the two error buttons stay |
| Invalid, too deep or too long JSON | plain row: no disclosure, prettify leaves it raw |
| A candidate whose count misses (invalid) | measured height corrects the estimate (wrap's anchor rule) |
| All bins zero | no bars; the buttons are disabled |
| An open row evicted | its state is dropped; re-fetched it shows closed |
| A group's rows partly evicted | the group keeps its held rows and count; its first held row shows |
| Context range at the held edge | clipped; it grows when the next page arrives and is scanned |
| Over `DERIVED_ROWS` | the cap note; Load more lines still appends and scans |
| Baseline before retention, or empty | `baselineEmpty`: no NEW, the summary says why |
| Baseline list truncated at 1 000 | a NEW may only have left the top 1 000; the first 10 are verified, the summary says "top 1,000 patterns" |
| A browser template differs from PulsusDB's | it reads as absent; verification turns the first 10 back to seen; the rest are unverified |
| Count fails | `unverified`, no badge, warning |
| Status call fails | no badges; "Could not check the baseline." + Retry |
| Status answer of another kind or length | as a failed call |
| Over `PATTERN_MAX` templates | later templates count in Other |
| A wheel at the list's end | passes on to the page, unless the list moved in the last 300 ms |
| Rows above the top measure taller | nothing on screen moves (T26-061) |
| Momentum reaches the tail while a page loads | stops at the sentinel; a page that lands first carries it on |
| `ResizeObserver` absent | rows keep their estimates; the anchor holds |

## 10. Testing

Written first in each issue (§11); all fail today: nothing is built. **Fixture J**: 10 rows,
`levels` `[info, error, info, info, critical, info, warn, info, info, error]`; rows 0–2 are
`{"a":1,"b":{"c":[1,2.50,{}]},"d":"x\u00e9","e":12345678901234567890}`,
`[]`, `level=info msg="a b" n=3`, the rest plain.

| Test | Setup | Expected | Gate |
|---|---|---|---|
| prefix counts | buffer of fixture J in two pages (4 + 6) | `errorsIn(0,10)` 3, `errorsIn(2,5)` 1, `nextError(2,1)` 4, `nextError(3,-1)` 1, `nextError(5,1)` 9 | `unit:log-minimap` |
| bins and bars | fixture J, `B = 5` | densities `[0.5, 0, 0.5, 0, 0.5]`; bars 4, 0, 4, 0, 4 px; `B = 20`: each row is a bin | `unit:log-minimap` |
| one error survives | 10⁶ rows, `B` 1 000, one error at 500 000, ten at 0–9 | the error's bin bar is 2 px, rows 0–9's bin 4 px | `unit:log-minimap` |
| match source | Filter lines matches `[1, 4, 7]` of fixture J | `length` 3, `errorsIn(0,3)` 2, `nextError(1,1)` 1 | `unit:log-minimap` |
| box and pointer | n 1 000, visible 20, h 500 | `boxOf(100,20,…)` y 50, h 10; n 10⁶: h 4; `rowAtY(250,500,1000)` 500 | `unit:log-minimap` |
| press, drag, buttons | `LogStream` jsdom, 10 000 rows, errors every 1 000 | press at 50 % → `scrollToOrd(5000 − visible/2)`; 3 moves in one frame → 1 jump; Next error from top 0 → row 1000 at viewport row 2, announcement "Error 2 of 10 loaded lines, …"; Previous at the first → "No earlier error"; no redraw on scroll | `unit:log-minimap` |
| structure | fixture J rows 0–3; a 65 537-unit JSON; depth 65 | json, json, logfmt (3 pairs), plain `plain`; `tooLong`; `tooDeep`; row 0's `e` raw `12345678901234567890`, `d` text `xé` | `unit:log-json` |
| prettify keeps tokens | row 0 | `{\n  "a": 1,\n  "b": {\n    "c": [\n      1,\n      2.50,\n      {}\n    ]\n  },\n  "d": "x\u00e9",\n  "e": 12345678901234567890\n}`; `prettyLineCount` 12 = printed lines | `unit:log-json` |
| count property | 500 generated valid JSON values (seeded) | `prettyLineCount` = printed lines; output without number or escape spellings equals `JSON.stringify(JSON.parse(l), null, 2)` | `unit:log-json` |
| tree rows | row 0, open `{'', '/b'}` | rows `a: 1`, `b` open, `c: […] 3 items`, `d: "xé"`, `e: 12345678901234567890` at depths 1, 1, 2, 1, 1; 450 children → 200 + "Show 200 more (of 450)" | `unit:log-json` |
| tree in the stream | jsdom, fixture J | disclosure on rows 0 and 2 only (`[]` has no node); press opens without inspect; row 0 open is 24 + 20 × 4 + 4 = 108 px, unmeasured; → / ← / Esc as T26-008; the 51st open closes the first; Minimap and Prettify JSON items toggle props | `unit:log-stream-json` |
| saved and URL forms | `v‹N›-log-view.json`; `?minimap=off&pretty=on` | Go and TS accept, same canonical hash; params read `{minimap:false, prettify:true}`, defaults omitted on write | `unit:board-spec-log-view`; `unit:logs-params` |
| 10⁶ minimap | harness, 10⁶ held, errors dense at 70 %–72 % | drag to the longest band → top row's ordinal in 700 000–720 000; frame gap < 250 ms; Next error reaches the band; minimap off removes the column | `e2e:log-minimap` |
| JSON on a board | board Logs panel on the fake, JSON lines | expand shows the tree; Prettify JSON shows 12-line rows; saved `prettify: true` starts prettified | `e2e:log-json` |
| look | harness pages `log-minimap`, `log-json` | dark, light, forced colours | `golden:log-stream` |
| look | harness page `log-own-time` (lines with and without their own time; also wrapped and narrow, and as on a phone) | dark, light | `golden:log-stream` |

**Fixture K** (L2): 10 rows in display order; rows 4 and 5 `error`, the rest `info`; lines
`GET /a 200 12ms`, `GET /a 200 12ms`, `GET /a 200 15ms`, `GET /b 404 3ms`, `GET /b 404 3ms`,
`GET /b 404 3ms`, `user=alice logged in`, `user=bob logged in`, `GET /a 200 12ms`, `GET /a 200 12ms`.

| Test | Setup | Expected | Gate |
|---|---|---|---|
| exact | fixture K, Exact | groups (start×count) 0×2, 2, 3, 4×2, 6, 7, 8×2: 7 rows, `hidden` 3 (row 3 is `info`, so it does not join 4–5) | `unit:log-dedupe` |
| numbers | fixture K, Numbers | 0×3, 3, 4×2, 6, 7, 8×2: 6 rows, `hidden` 4 | `unit:log-dedupe` |
| signature | fixture K, Signature | 0×4, 4×2, 6×2, 8×2: 4 rows, `hidden` 6 | `unit:log-dedupe` |
| incremental | fixture K as pages 0–4 and 5–9 (Exact), then evict 0–4 | after page 2 the same groups as one pass; after eviction 4 rows from 5×1, 6, 7, 8×2 | `unit:log-dedupe` |
| no allocation | `sameLine` on 10⁵ pairs | equal to the regex reference on a seeded 2 000-pair corpus; no string created per call (heap snapshot delta) | `unit:log-dedupe` |
| context | fixture K, filter `12ms` (hits 0, 1, 8, 9), Context 2 | runs 0–3 and 6–9: 8 rows; row 6 `gapBefore` 2, 29 px; hits 0, 1, 8, 9; count "4 of 10" | `unit:log-context` |
| context and dedupe | as above, Exact | rows 0×2 (hit), 2, 3, 6, 7, 8×2 (hit): 6 rows | `unit:log-context` |
| context clears | clear the filter | Context back to None, the unfiltered list, the same top row | `unit:log-stream-dedupe` |
| minimap counts | fixture K, Exact | `linesIn(0,7)` 10, `errorsIn(0,7)` 2; Next error from 0 → row 3 | `unit:log-stream-dedupe` |
| badge and marks | jsdom, fixture K, Exact, then filter `404` with Context 2 | `×2` badges on the groups at ordinals 0, 4 and 8, with "2 identical lines"; hits carry the bar and "match", context rows `text-muted`; Context items disabled while the filter is empty | `unit:log-stream-dedupe` |
| saved and URL forms | `v‹N›-log-dedupe.json`; `dedupe: 'loud'`; `?dedupe=numbers` | Go and TS accept, same hash; `board.options.dedupe.invalid`; params `{dedupe:'numbers'}` | `unit:board-spec-log-dedupe`; `unit:logs-params` |
| 10⁶ dedupe | harness, 10⁶ held, every line repeated 4 times | Signature: "Deduplicating…" then "750,000 duplicate lines hidden"; frame gap < 250 ms; no cap note (all 250 000 rows listed, `DERIVED_ROWS` 10⁶ from L4) | `e2e:log-dedupe` |
| context on a board | board Logs panel on the fake | filter `timeout`, Context 5: the hits with 5 rows each side and gaps; Esc in the field clears filter and context | `e2e:log-context` |
| look | harness page `log-dedupe` (badges, a context run, a gap) | dark, light, forced colours | `golden:log-stream` |

**Fixture P** (L3, `wire/fixtures/json/log-templates.json`): `timeout calling payments after 1500ms`
→ `timeout calling payments after <_>`; `GET /api/v1/users 200 12ms` → `GET <_> <_> <_>`;
`user=alice logged in` unchanged; `status=500 path="/a"` → `status=<_> path="/a"`; `(retry 3)` →
`(retry <_>)`; `a:b:c1` → `a:<_>`; a 70-letter word → `<_>`.

| Test | Setup | Expected | Gate |
|---|---|---|---|
| templates | fixture P; a 2 000-byte line of 200 tokens | the outputs above, in TS and Go; fragments `timeout calling payments after`, `GET`, none for `<_>`; the long line uses its first 1 024 bytes and 64 tokens, the result ≤ 512 bytes | `unit:log-templates` |
| selector only | Go, fake upstream: `W` 12:00–13:00 lists A (1 832 lines, all after 12:22) and B (900), `B` (7d) lists B | A `new`, B `seen`; step 60 s; A's 60 bins sum to 1 832, bins 0–21 zero; A's count call (`\|= "timeout calling payments after"`, `[1h]` at 13:00 − 7 d) answering 0 keeps `new`, 5 makes it `seen` | `unit:logql-patterns-route` |
| baselines | the same window | `prev` reads 11:00–12:00, `1d` and `7d` the shifted windows; an empty `B` gives `baselineEmpty` and all `seen`; 1 000 entries give `truncated` | `unit:logql-patterns-route` |
| pipeline | `{app="x"} \|= "err"` | no templates: `pipeline`, no upstream call; templates `[T1, T2]`: one call over `{app="x"}` for `B`, statuses in order, the check over the whole text; 201 templates or one of 513 bytes: `400 patterns.templates`; a reserved selector refused before any call | `unit:logql-patterns-route` |
| index | fixture P lines repeated in two pages, a 1 h window | totals and bins per template; evicting page 0 subtracts it, its re-fetch adds it back; with `PATTERN_MAX` 3, later templates count in `other` | `unit:log-pattern-index` |
| care order | A (`new`, 10), B (`seen`, 900), C (`new`, 50) | Care C, A, B; Count B, C, A; A–Z A, B, C | `unit:log-patterns-view` |
| the view | `LogStream` jsdom on StubApi patterns | the Show switch; Patterns hides Filter lines, order, Wrap, Display; 24 px rows; NEW with "absent from the baseline"; the sparkline path of bins `[0, 5, 10]`; the summaries of T26-049; "3 patterns, 2 new" announced; ↑ ↓; Lines shows the same top row; the loaded source sends the first 200 templates in care order; reduced motion: no transition | `unit:log-patterns-view` |
| saved and URL forms | `v‹N›-log-patterns.json`; `mode: 'grid'`; `?view=patterns&baseline=1d` | Go and TS accept, same hash; `board.options.mode.invalid`; params `{mode:'patterns', patternBaseline:'1d'}`, defaults omitted | `unit:board-spec-log-patterns`; `unit:logs-params` |
| VIZ-035 | board Logs panel on the fake, `{app="checkout"}`, 12:00–13:00: "timeout calling payments after <_>" first at 12:22, the others also 7 days earlier | Patterns: that row carries NEW, the others none; its count and a sparkline flat before 12:22; Previous window keeps NEW | `e2e:log-patterns` |
| 10⁶ loaded | harness, 10⁶ held, a query with a pipeline | the scan's longest frame gap < 250 ms (recorded); status calls ≥ 2 s apart; NEW on templates the fake's baseline lacks | `e2e:log-patterns` |
| look | harness page `log-patterns` (NEW rows, sparklines, the summary) | dark, light, forced colours | `golden:log-stream` |

L4, over fixed 24 px rows unless said, viewport 240 px:

| Test | Setup | Expected | Gate |
|---|---|---|---|
| move | n 1 000, `{0, 0}` | `+100` → `{4, 4}`; then `−10` → `{3, 18}`; `−1 000` → `{0, 0}`, `moved` −90; n 10 + sentinel 40 px: the end is `{1, 16}` | `unit:log-viewport` |
| variable rows | heights 24, 100, 24 … | `+50` from `{0, 0}` → `{1, 26}`; row 0 measured 48 keeps `{1, 26}` | `unit:log-viewport` |
| fraction | n 10⁶ | `posAtFraction(fractionOf(p))` = p for 1 000 seeded p; `fractionOf({500 000, 12})` 0.5000005 | `unit:log-viewport` |
| eviction | `{250 000, 7}`, 1 000 rows evicted before | `{249 000, 7}` | `unit:log-viewport` |
| momentum | `v₀` 1 px/ms | 310 ± 1 px after 1 s; done below 0.02 px/ms, total 318 ± 1 px | `unit:log-viewport` |
| wheel | jsdom `LogStream`, 10⁶ rows | `deltaY` 30, 3, 1 in modes 0, 1, 2 → 30, 72, 216 px; three events in a frame → one move; at the top `−30` not prevented; after a move within 300 ms prevented; `ctrlKey` and dominant `deltaX` not prevented; a 100 px event glides, instant under reduced motion; a nested line that can scroll takes the wheel, the list the next event at its bottom | `unit:log-scroll-input` |
| touch and keys | pointer sequence 300 px in 100 ms, release | momentum carries on, a press or a key stops it; Page Down moves 216 px (glide, instant under reduced motion), End shows the last row, ↓ on a row keeps row focus; from a row the same moves leave focus on a row in view; Space on a row with an Inspector host inspects | `unit:log-scroll-input` |
| no slice | jsdom, 10⁶ rows | no `scrollTop` write ever; a filter of 300 000 matches shows all of them (`DERIVED_ROWS` 10⁶) | `unit:log-stream` |
| fling across | harness, 10⁶ held, Chromium (owner policy; Firefox and WebKit are #462) | wheel flings from ordinals 199 000, 399 000, 599 000, 799 000 travel the gesture's distance ± 2 % with 0 stalls; a thumb drag first → last row in 3 s ends on the last row; the top row's ordinal and offset survive head eviction (fixed and wrapped) | `e2e:log-fling` |
| chaining | board with a Logs panel at its last row; the harness's `chain` page | a wheel down scrolls the board; over a nested line at its bottom it scrolls the page | `e2e:log-fling` |
| touch fling | Chromium, CDP touch gesture at 20 000 px/s | the list moves for ≥ 500 ms after the last touch | `e2e:log-fling` |
| sweep | `bench:log-scroll` phase sweep | lab: fling median ≤ 1 vsync, `EventLatency` median ≤ 1 and p99 ≤ 2 vsyncs, no task over 16 ms; always: 0 stalls | `bench:log-scroll` |
| look | harness page `log-scrollbar` (minimap off, thumb mid-way) | dark, light, forced colours | `golden:log-stream` |

## 11. Rollout

Part L1 implementation issues, filed with this design (labels `area:signals`):

| Issue | Scope | Depends on | Covers |
|---|---|---|---|
| #368 (L1-I1) — Minimap of error density and previous/next error | §5.1, the Display menu with Minimap, `minimap=off`; harness `log-minimap`; `docs/client/logs.md` | — | T26-001–005, T26-010 (minimap), T26-011 |
| #369 (L1-I2) — JSON and logfmt tree expand | §5.2 `structure`, `treeRows`, the disclosure slot and keys; `docs/client/logs.md`, `docs/user/explore-logs.md` | — | T26-006–008 |
| #370 (L1-I3) — Prettify JSON and the log-view board spec version | `prettyJson`, the accept-pass count, Prettify JSON, `pretty=on`, §5.3 options, the editor fields; `docs/client/logs.md`, `docs/user/boards.md` | #368, #369 | T26-009, T26-010, T26-011 |

Part L2 implementation issues, filed with this design (labels `area:signals`):

| Issue | Scope | Depends on | Covers |
|---|---|---|---|
| #372 (L2-I1) — Dedupe (exact, numbers, signature) and the log-dedupe board spec version | §5.4 `sameLine`, `DedupeIndex`, the pipeline and `DerivedLogList`, the badge, the Dedupe section, `dedupe=`, §5.3, the editor select; harness `log-dedupe`; `docs/client/logs.md`, `docs/user/boards.md`, `docs/user/explore-logs.md` | #368 | T26-020–022, T26-024–027 |
| #373 (L2-I2) — Context lines around Filter lines hits | `contextSequence`, gaps, hit and context marks, the Context lines section; `docs/client/logs.md`, `docs/user/explore-logs.md` | #372 | T26-020, T26-023, T26-024, T26-026 |

Part L3 implementation issues, filed with this design (labels `area:signals`):

| Issue | Scope | Depends on | Covers |
|---|---|---|---|
| #375 (L3-I1) — The LogQL patterns route | §5.5 route and OpenAPI, the T07 §4.12 diff and verification, statuses, the fake's `/patterns`, `templates.go` and the shared fixture; `docs/server/pulsusdb.md` | — | T26-042, T26-043 |
| #376 (L3-I2) — Patterns view with sparklines and the NEW badge | `queryPatterns`, `PatternList`, the Show, Baseline and Sort controls, `view=`/`baseline=`, the log-patterns board spec version, the editor fields; harness `log-patterns`; `docs/client/logs.md`, `docs/user/explore-logs.md`, `docs/user/boards.md` | #375 | T26-040, T26-041, T26-045–T26-051 |
| #377 (L3-I3) — Patterns of loaded lines for queries with a pipeline (landed) | `templateOf`, `PatternIndex`, status calls, the late badge fade; harness `log-patterns-loaded`; `docs/client/logs.md`, `docs/user/explore-logs.md` | #376 | T26-043, T26-044, T26-047 (late fade), T26-049, T26-052 |

Part L4 implementation issues, filed with this design (labels `area:signals`). #136's lab run reads
the sweep; if DOM rows still miss PRF-001 there, #69 replaces the row painter and keeps §5.6.

| Issue | Scope | Depends on | Covers |
|---|---|---|---|
| #379 (L4-I1) — The log list owns its scroll position | §5.6, the pool and layout, wheel, touch, keys, the scrollbar, `LogStream` and `DerivedLogList` on it, slices and `DEFAULT_VIEW` removed, `DERIVED_ROWS` 10⁶; harness page `log-scrollbar`; `e2e:log-stream` moved to positions; `docs/client/logs.md` (Q-B1 removed) | — | T26-060–068 |
| #380 (L4-I2) — `bench:log-scroll` sweep across the old slice ends | the sweep phase, stall count and frame-script annotation; `docs/development/build-and-ci.md` | #379 | T26-069 |

## 12. Alternatives considered

| Alternative | Why not |
|---|---|
| A minimap over the slice | it would repeat the slice scrollbar's jump (Q-B1) and miss the held lines |
| Density from the volume route | another time axis than the rows a press jumps to |
| Opacity for density | length does not rest on colour |
| `JSON.parse` + `JSON.stringify` | loses integers above 2⁵³, rewrites `2.50` and escapes |
| An always-measured row for the disclosure | breaks the exact unwrapped extent; the slot is fixed |
| Dedupe of all equal lines wherever they are | reorders the stream and hides when repeats happened |
| Hashing lines for dedupe | adjacent comparison needs no hash, no collisions and no memory |
| Server-side context per row | another request per row; a query's own line filter would still hide the context |
| Selector patterns beside a pipelined stream | counts that disagree with the lines shown |
| Baseline lines fetched to the browser | up to 10⁶ lines read to prove an absence |
| An online clusterer in the browser | its templates could never match PulsusDB's, so NEW would be a guess |
| A scaled native extent (thumb px × k) | wheel steps grow with n and the thumb drifts from the rows |
| Re-slicing during a fling | the `scrollTop` write ends the platform's fling in every engine |
| Waiting for GPU text (#69) | the stop is the extent, not the paint |

## 13. Open questions

None. Product choices taken as conventional (#226): the minimap is on by default and counts error and
critical; it maps the held lines (not the query range); only whole-line JSON is structured; prettify
never changes a token; the tree opens at depth 1. And (#227): dedupe folds only consecutive rows of
the same level; Numbers folds ASCII digit runs; Signature drops letters and digits; a hit is a Filter
lines match; context is counted in rows, not time, and offered as 2, 5 or 10. And (#225): the
baseline is the same-length window 7 days earlier by default, with the previous window and 1 day
earlier offered; NEW is the only change mark; patterns are keyed by template alone; the care order is
NEW first, then count; a row has no action until SRF-034's filter and exclude. And (#228): the
list's own position replaces native vertical scrolling for every log list; touch momentum stays
under reduced motion while glides do not; a wheel at an end chains to the page; the minimap is the
scrollbar when on.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-29 | #226: part L1, the minimap, JSON and logfmt tree, prettify (T26-001 to T26-011) |
| 1.1-rc | 2026-11-29 | #227: part L2, the shown-list pipeline, dedupe, context lines (T26-020 to T26-027); the minimap over derived rows |
| 1.2-rc | 2026-11-29 | #225: part L3, log patterns with sparklines, counts and the NEW badge, the patterns route and the loaded source (T26-040 to T26-052) |
| 1.3-rc | 2026-11-29 | #228: part L4, the list's own scroll position, wheel, touch, keys and scrollbar input, no slices, `DERIVED_ROWS` 10⁶ (T26-060 to T26-069) |
| 1.4-rc | 2026-12-16 | #375: the patterns route as built: `unverified` status, `filters`, `planned` in every body, saturation, proof-only `new` (a white-space tolerant regex count over exactly `[lo, hi)`), at most 4 counts at a time, `approximation` and `pattern_coverage` (T26-042, T26-047 to T26-049, §5.5, §9) |
| 1.5-rc | 2026-12-16 | #376: the patterns view as built: §5.5's `patterns` and `statuses` carry `approximation` and `coverage`, `LogStreamProps` adds `patternsApi` (Show needs it); T26-041 the answers live with the pager and a `pipeline` answer shows an interim note until #377; T26-049 in Patterns the notice and the badge read the patterns answer's completeness (PRF-031) |
| 1.7-rc | 2026-12-16 | #379: L4's list as built: §5.6 adds `uniformPx`, `endPos`, `canScroll`, `FrameSample`, `useLogWindow.ts` and the handles' `scrollBy` and `position`; T26-061 one shared `ResizeObserver` per list into `measuredPx`, the next frame's layout; T26-062 and T26-063 the nested scroller first (the list from the next event) and native chaining (no `overscroll-behavior-y`); T26-064 keys from a row, Space inspecting with an Inspector host, focus to a visible row, Home and End jumping then gliding; T26-066 the signed clamp; the release velocity measured from the last move before the 100 ms window; a minimap drag at or past the strip's ends goes to the first or the last row (the strip as the scrollbar, T26-065); T26-020 `DERIVED_ROWS` 10⁶ in its text; §10 the L4 e2e rows Chromium only (#462) and the dedupe row without a cap note. No ADR, Postgres or wire change |
| 1.8-rc | 2026-12-29 | T26-002 a bar takes a third of the track at most; T26-010 two rows of tools on a phone |
| 1.9-rc | 2027-01-02 | T26-012 a line that begins with its own time shows no stored timestamp |
| 1.10-rc | 2027-01-02 | T26-063: a fling has the finger's own times |
| 1.6-rc | 2026-12-16 | #377: the loaded source as built: T26-041 a `pipeline` answer starts it (no interim note); T26-044 per-page codes `id × 64 + bin`, pruning on every pager change, slot reuse with the Other rescan, the status-call rules; T26-047 what "shown" means for the late fade; T26-049 the loaded summary; §5.5 `PatternIndex.prune`, `LogBuffer.heldPage`, `sparkPath(ArrayLike<number>)`, `LoadedPatterns`; §9 a status answer of another kind or length. No ADR, Postgres or wire change |
