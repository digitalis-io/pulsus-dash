# T26 — Log panel

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.0-rc · 2026-11-29 |
| **Milestone** | M-UI2 |
| **Related ADRs** | [ADR-0007](../adr/0007-in-house-vis-engine.md), [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0021](../adr/0021-query-planning-is-server-side.md) |
| **Source draft** | plans/226 (not tracked) |

This document is the log stream's reading tools beyond the M-UI1 list: what the board Logs panel and
Explore › Logs show on top of the buffer, pager and virtualised `LogStream` of #66 (as built in
`docs/client/logs.md`; the gap record is [T24](T24-geo-schematic-and-widget-panels.md) §4.9). It is
written in parts, each with its own rule block:

| Part | Scope | Issue | Rules |
|---|---|---|---|
| L1 | Minimap of error density, JSON and logfmt tree expand, JSON prettify (this revision) | #226 | T26-001–019 |
| L2 | Dedupe (exact, numbers, signature) and context lines around a hit | #227 | T26-020–039 |
| L3 | Log patterns with the NEW badge (VIZ-035) | — | T26-040–059 |
| L4 | A fling across slices at frame rate (#136) | — | T26-060–079 |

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

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [VIZ-034](../product/05-visualisation-catalogue.md#viz-034--log-stream) (staged: minimap, JSON tree expand, prettify; part L1) | §4 (T26-001 to T26-010), §5 | `unit:log-minimap`; `unit:log-json`; `unit:log-stream-json`; `e2e:log-minimap`; `e2e:log-json`; `bench:log-scroll` |
| [SRF-036](../product/04-surfaces.md#srf-036--log-stream) | §4 (T26-001 to T26-004) | `unit:log-minimap`; `e2e:log-minimap` |
| [SRF-037](../product/04-surfaces.md#srf-037--line-expand-and-links) (staged: the JSON and logfmt tree; links later) | §4 (T26-006 to T26-008) | `unit:log-json`; `unit:log-stream-json`; `e2e:log-json` |
| [PRF-020](../product/09-performance-contract.md#prf-020--10⁶-log-lines-scrollable) (with the minimap and prettify on) | §4 (T26-011), §7 | `bench:log-scroll`; `e2e:log-minimap` |
| [VIZ-057](../product/05-visualisation-catalogue.md#viz-057--field-configuration-parity) (the log-view version) | §4 (T26-010), §5.3 | `unit:board-spec-log-view` |
| [IA-022](../product/02-information-architecture.md#ia-022--deep-links-reproduce-the-view) (Explore › Logs `minimap`, `pretty`) | §4 (T26-010), §5.3 | `unit:logs-params` |
| [VIZ-067](../product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel), [VL-016](../product/08-visual-language.md#vl-016--reduced-motion) | §4 (T26-005, T26-007) | `golden:log-stream`; `e2e:log-minimap` |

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
at the track's inline start with length `0` for `d = 0`, else `max(2 px, round(12 px × d / dmax))`,
where `dmax` is the largest density of the strip, so one error never vanishes and the densest band is
the longest. Counts come from `LogBuffer.errorsIn` (held rows) or the match list (filtered); a redraw
does no per-row work for held rows.

#### T26-003 — Press and drag jump
**MUST** — A primary press on the strip outside the viewport box jumps so the row under the pointer
(`rowAtY`) is centred; a press on the box keeps the pointer's offset within it. While the pointer is
held, the list follows it, at most one jump per animation frame; release ends the drag. A jump on the
unfiltered list is `scrollToOrd` (a re-slice, counted as a move towards the row for loading, as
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
`LogStream` like `wrap`. Defaults: minimap on, prettify off. Explore › Logs keeps them in the URL as
`minimap=off` and `pretty=on` (defaults omitted). A board Logs panel starts from its saved
`vis.options.minimap` and `vis.options.prettify` (§5.3) and keeps a viewer's change for the session,
as for wrap (#298); the panel editor's log display gains **Show minimap** and **Prettify JSON**,
writing only values that differ from the defaults.

#### T26-011 — Budget
**MUST** — The error prefix array and the pretty-line count are made in the buffer's existing accept
pass: no second pass over a page. A minimap redraw is scheduled at most once per frame, only on a
buffer, shown-list, size or theme change, never on scroll. Tree and prettify work is limited to
mounted rows and the cache. A fling over 10⁶ held lines with the minimap and prettify on meets the
`bench:log-scroll` criteria.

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
export function barLength(d: number, dmax: number, trackPx: number): number; // T26-002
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
| Explore › Logs URL (`state/logsParams.ts`) | `minimap` | `off` | on | the first value; any other value is on |
| same | `pretty` | `on` | off | the first value; any other value is off |

`LogDisplay` gains `minimap: boolean` and `prettify: boolean`. Go and TS validate the same fixture
`v‹N›-log-view.json` and agree on its canonical hash, as for the log-display version.

## 6. Data & storage

No Postgres change: the options live in the board spec document. The client holds per held page
3 bytes per row more (2 MiB and 1 MiB at 10⁶ rows), released with the page.

## 7. Performance budget

| Item | Budget | Gate |
|---|---|---|
| Accept pass with the prefix and pretty count | no second pass; `bench:log-page-load` lab threshold unchanged | `bench:log-page-load` |
| Minimap redraw at 10⁶ held, 2 048 bins | ≤ 2 ms on (b); ≤ 1 per frame; none on scroll | `e2e:log-minimap` (annotation), `unit:log-minimap` (no redraw on scroll) |
| Drag over 10⁶ held rows for 2 s | ≤ 1 jump per frame; longest frame gap < 250 ms (recorded), lab: median ≤ 1 vsync | `e2e:log-minimap`; `bench:log-scroll` |
| `structure` of a 65 536-unit line | ≤ 2 ms on (b) | `unit:log-json` (reported) |
| Fling, minimap and prettify on | `bench:log-scroll` criteria | `bench:log-scroll` |

## 8. Security, tenancy & RBAC

No new request or route; the tree and pretty text are text nodes of the held line (T18-013, no
`innerHTML`). Lines stay per tenant in the pager; the cache is the pager's and is dropped with it.

## 9. Failure modes & degradation

| Case | Behaviour |
|---|---|
| `getContext('2d')` is null | no strip; the two error buttons stay |
| Invalid, too deep or too long JSON | plain row: no disclosure, prettify leaves it raw |
| A candidate whose count misses (invalid) | measured height corrects the estimate (wrap's anchor rule) |
| All bins zero | no bars; the buttons are disabled |
| An open row evicted | its state is dropped; re-fetched it shows closed |

## 10. Testing

Written first in each issue (§11); all fail today: nothing is built. **Fixture J**: 10 rows,
`levels` `[info, error, info, info, critical, info, warn, info, info, error]`; rows 0–2 are
`{"a":1,"b":{"c":[1,2.50,{}]},"d":"x\u00e9","e":12345678901234567890}`,
`[]`, `level=info msg="a b" n=3`, the rest plain.

| Test | Setup | Expected | Gate |
|---|---|---|---|
| prefix counts | buffer of fixture J in two pages (4 + 6) | `errorsIn(0,10)` 3, `errorsIn(2,5)` 1, `nextError(2,1)` 4, `nextError(3,-1)` 1, `nextError(5,1)` 9 | `unit:log-minimap` |
| bins and bars | fixture J, `B = 5` | densities `[0.5, 0, 0.5, 0, 0.5]`; bars 12, 0, 12, 0, 12 px; `B = 20`: each row is a bin | `unit:log-minimap` |
| one error survives | 10⁶ rows, `B` 1 000, one error at 500 000, ten at 0–9 | the error's bin bar is 2 px, rows 0–9's bin 12 px | `unit:log-minimap` |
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

## 11. Rollout

Part L1 implementation issues, filed with this design (labels `area:signals`):

| Issue | Scope | Depends on | Covers |
|---|---|---|---|
| #368 (L1-I1) — Minimap of error density and previous/next error | §5.1, the Display menu with Minimap, `minimap=off`; harness `log-minimap`; `docs/client/logs.md` | — | T26-001–005, T26-010 (minimap), T26-011 |
| #369 (L1-I2) — JSON and logfmt tree expand | §5.2 `structure`, `treeRows`, the disclosure slot and keys; `docs/client/logs.md`, `docs/user/explore-logs.md` | — | T26-006–008 |
| #370 (L1-I3) — Prettify JSON and the log-view board spec version | `prettyJson`, the accept-pass count, Prettify JSON, `pretty=on`, §5.3 options, the editor fields; `docs/client/logs.md`, `docs/user/boards.md` | #368, #369 | T26-009, T26-010, T26-011 |

## 12. Alternatives considered

| Alternative | Why not |
|---|---|
| A minimap over the slice | it would repeat the slice scrollbar's jump (Q-B1) and miss the held lines |
| Density from the volume route | another time axis than the rows a press jumps to |
| Opacity for density | length reads better at 12 px and does not rest on colour |
| `JSON.parse` + `JSON.stringify` | loses integers above 2⁵³, rewrites `2.50` and escapes |
| An always-measured row for the disclosure | breaks the exact unwrapped extent; the slot is fixed |

## 13. Open questions

None. Product choices taken as conventional (#226): the minimap is on by default and counts error and
critical; it maps the held lines (not the query range); only whole-line JSON is structured; prettify
never changes a token; the tree opens at depth 1.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-29 | #226: part L1, the minimap, JSON and logfmt tree, prettify (T26-001 to T26-011) |
