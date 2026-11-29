# Log stream: buffer, pager and `LogStream`

The client side of a LogQL log query's lines (issue #66 Part B): `src/logs/` holds the in-memory
log buffer, the cursor pager over `Api.queryLogs`, the virtualised list `LogStream` with its
severity gutter, wrap and order controls, the Filter lines field (#288), the minimap of error
density with Previous error and Next error and the Display menu (#368, T26 part L1), and the hooks a
page mounts it with. Explore › Logs
(#66 Part C, [Explore: the Logs page](explore.md#logs-page)) mounts it in its **Log lines** card;
the dev-only harness `/t/:tenant/dev/log-stream` drives it for the gates.

The BFF side (the pager, the `(ts, skip)` cursor and its binding) is in
[PulsusDB client: Cursor](../server/pulsusdb.md); the decoder `decodeLogs` and `LogFrame` are in
[Client application: Decoding frames](README.md#decoding-frames-datadecodets).

## Using it from a page

On Explore › Logs (`src/pages/explore/LogsPage.tsx`) the input is `pagerInput({tenant, q, window,
step, dir})` (the URL text, the Context window, the width held per grid step and the URL
direction), the generation is `${refreshEpoch}.${runSeq}`, and `LogsStreamCard` renders `LogStream`
in a 560 px box (`size.log-stream`) with `wrap` and the order from the URL. A minimal page:

```tsx
import { LogStream, useLogPager, type LogPagerInput } from "../logs";

const input: LogPagerInput | null = ran
  ? {
      tenant,
      query: rawText,
      vars,
      fromMs,
      toMs,
      widthPx,
      direction: "backward",
    }
  : null;
const pager = useLogPager(input); // a started pager per input key; null → null
return pager === null ? null : (
  <LogStream
    pager={pager}
    label={t("…")} // the list's accessible name
    wrap={wrap}
    onWrapChange={setWrap}
    minimap={minimap}
    onMinimapChange={setMinimap} // optional: default on, no Display item
    onDirectionChange={setDirection} // a new direction is a new run (a new input)
    onRerun={rerun} // "Run again" after drift: make a new input
  />
);
```

- `useLogPager(input, api?, generation = '')` keeps one live pager per `generation` and
  `logPagerKey(input)` (every member; `vars` sorted by name). An equal input object with the same
  generation keeps the pager; another key, another generation, or unmount, disposes it (its
  requests abort) and starts a new one. It is created in an effect, so StrictMode's second mount
  leaves one live pager. `api` defaults to `useApi()`.
- **The generation** is how a caller reruns the same input: change it to start again from the first
  page. Explore › Logs passes `${refreshEpoch}.${runSeq}`: `runSeq` counts its Runs with unchanged
  text and drift's **Run again**, and the clock's refresh epoch moves on Refresh now and
  auto-refresh when the window did not move (a moved window is a new input already). Do not change
  it for anything else: a new generation discards every loaded page.
- `useLogPagerState(pager)` is `useSyncExternalStore(pager.subscribe, pager.getState)`.
- `LogStream` renders nothing for a metric result (`phase: 'series'`); the caller draws
  `state.series`. The caller sizes the root (`height: 100%` inside a sized box).
- The handle (`ref`) has `scrollToOrd(ord)`: clamped to the held range, re-slices around `ord` and
  aligns it to the top; and `scrollToIndex(i)`: row `i` of the **shown list** to the top, which is
  `scrollToOrd(firstOrd + i)` on the unfiltered list and the filtered list's own `scrollToIndex`
  while Filter lines narrows it.
- `minimap` (default `true`) shows the minimap column; `onMinimapChange` adds the **Minimap** item
  to the Display menu (absent: no item, and with no item no Display button). Explore › Logs keeps it
  in the URL as `minimap=off`; a board Logs panel keeps a viewer's change for the session
  (`PanelStream.minimap`, on when the board opens; the saved option is #370).

## `LogBuffer` (`logs/logBuffer.ts`)

A run's lines are held as **whole pages**, as the decoder hands them over: per page the frame's
`tsNs` (`BigInt64Array`), `levels` (`Uint8Array`), `streamIndex` (`Uint32Array`), `lines` and
`streams`, by reference, plus per row the wrap measures. `metadata` and `parsed` are not kept.

| Topic                  | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ordinals               | every entry has an ordinal, its position in the run's page order; it never changes. `firstOrd`/`endOrd` are the held range; `rowAt(ord)` is O(log pages)                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Caps                   | `MAX_ENTRIES` 10⁶ entries **and** `MAX_TEXT_UNITS` 2²⁷ UTF-16 code units of line text (about 256 MiB); both can be narrowed with `caps`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Eviction               | while over a cap and more than one page is held, the page at the **far end** (the head after an append, the tail after a prepend) is dropped, unless its ordinals intersect the range the view protects (`protect`): then eviction stops and the buffer stays over the cap until the view moves. The page just added is never dropped                                                                                                                                                                                                                                                                                       |
| Cursor chain           | for every page ever accepted: its first ordinal, count, content fingerprint and the cursor it returned (the request cursor of the next page). Kept after eviction (about 100 bytes per page: 10⁸ lines paged cost about 10 MB)                                                                                                                                                                                                                                                                                                                                                                                              |
| Re-fetch               | an evicted page is requested again with its chain cursor; the answer must have the recorded count, the recorded returned cursor **and** the recorded fingerprint, else it is **drift**: nothing changes                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Fingerprint            | `pageFingerprint(frame)`: 16 hex digits, two 32-bit lanes over the UTF-16 units of `${tsNs}\0${stream key}\0${level}\0${line}\1` of every row in order. A change in `metadata` or `parsed` alone is not shown, so it is not drift                                                                                                                                                                                                                                                                                                                                                                                           |
| Wrap measures          | per row `wrapUnits` (tab 8, code point ≥ U+1100 2, LF 0, else 1) and `breaks` (LF count), in the fingerprint's pass. `wrapLines(row, perLine)` = min(100, ⌈2 × units / perLine⌉ + 1 + breaks), an upper bound of a wrapped row's lines                                                                                                                                                                                                                                                                                                                                                                                      |
| Error prefix (T26-011) | per held page `errPrefix` (`Uint16Array(count + 1)`, `Uint32Array` for a page of 65 535 rows or more): `errPrefix[r]` is the errors (level `error` or `critical`) among rows `[0, r)`, made in the same accept pass (no second pass over a page; 2 bytes per row, released with the page). `errorsIn(from, to)` sums the pages it spans (a binary search for the first, O(log pages + pages spanned)); `nextError(from, dir)` is the first error ordinal ≥ `from` (dir 1) or the last ≤ `from` (dir −1), skipping pages without one and binary-searching inside the page; `levelAt(ord)` reads a level without a row object |

`accept(k, page, protect)` returns `first` (page 0 into an empty buffer), `appended` (the next new
page, or a matching re-fetch at the tail), `prepended` (a matching re-fetch before the head),
`drift`, or `stale` (any other page index: an answer the buffer has moved past).

## `LogPager` (`logs/logPager.ts`)

| Topic         | Rule                                                                                                                                                                                                                                                                                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request       | `queryLogs(tenant, {query, fromMs, toMs, widthPx, limit, direction, cursor?, timeoutMs?, vars?})`: the raw text and `vars` (ADR-0021 §2: nothing is planned in the browser), the same members on every page of the run; `limit` is `PAGE_LIMIT` 1 000 unless the input sets 1…5 000; `cursor` is absent on page 0 |
| Fixed per run | window `(fromMs, toMs]`, width, direction and limit. The BFF binds the cursor to the planned query, direction, `from` and `to`; a `$__interval` in the text makes another width another query, so the width is fixed too. Another value is another pager                                                          |
| Ends          | at most one request in flight per end: the tail loads page `tailPage` with `cursorOf(tailPage)`, the head loads page `headPage − 1`. Both ends may load at once; a repeated call joins the pending promise                                                                                                        |
| Phases        | `pending` → page 0 answers `streams` → `streams`, or a metric result → `series` (no further requests), or an error → `failed` (`retry('tail')` requests page 0 again)                                                                                                                                             |
| End states    | `idle`, `loading`, `error` (the rejection is kept; `retry(end)`), `drift` (no further loads at that end; the caller offers Run again). An `AbortError` is never an error. A later page that answers a metric result is `ApiError('badResponse')` at that end                                                      |
| Completeness  | page 0's, then for each new page `truncated` is OR-ed and `warnings`/`infos` are unioned in first-seen order; `queryId`, `dataAgeMs` and the read-cache fields stay page 0's. Re-fetched pages do not merge. `planned` is page 0's                                                                                |
| Cancellation  | `dispose()` aborts both ends; later answers change nothing and notify no one                                                                                                                                                                                                                                      |
| Errors        | no automatic retry; every rejection other than an abort is kept on its end and shown with Retry (`cursor.mismatch` and `cursor.invalid` too, which cannot happen while the input is fixed)                                                                                                                        |

**Ties are the server's.** The BFF delivers whole timestamp groups and a `(ts, skip)` cursor inside a
group, so the client concatenates pages in arrival order and never sorts, merges or deduplicates
across them. Every entry is delivered exactly once while fewer than 5 000 entries share one
nanosecond and the data does not change (the documented limit of #65).

## `LogStream` (`logs/LogStream.tsx`)

A DOM list (ADR-0007: no charting library; ADR-0014 §2: main thread) virtualised by
`@tanstack/react-virtual` over a **slice** of the buffer.

### Slice and anchoring (`logs/slice.ts`)

| Topic                                 | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bounds                                | `DEFAULT_VIEW`: at most `cap` 200 000 rows (plus `margin` 20 000 while scrolling) and `maxPx` 8 × 10⁶ px at rest, `hardPx` 12 × 10⁶ px always, so the virtualiser holds at most ~220 000 offsets and the list stays below Firefox's element height limit (about 17.9 × 10⁶ px)                                                                                                                                                                                                                                             |
| Growth                                | after each change, the slice end grows towards the buffer end (`growSlice`): to `start + cap + margin` while scrolling, to `start + cap` at rest                                                                                                                                                                                                                                                                                                                                                                           |
| At rest                               | no wheel or touch scrolling (the virtualiser's `isScrolling`, 150 ms after the last scroll) and no touch down (listened for on whichever scroller is mounted, also one mounted after a metric result; a scroller removed during a touch ends it). Only then the slice moves, when the viewport comes within `marginOf` (at most a quarter of the slice) of a slice edge, the slice holds ordinals no longer held, is over `cap`, or its measured extent is over `maxPx`                                                    |
| Re-slice                              | the anchor (the first row at the top and `scrollTop` minus its start: `anchorOf`), the slice around it (`sliceAround`: rows added below and above alternately within `cap` and `maxPx`), and after the commit `scrollTop` = the anchor row's start + its offset (`restoreOffset`). A re-slice that would change nothing writes nothing, so a still viewport never re-slices twice. With wrap, the anchor is re-applied while rows measure, for at most 10 frames, stopping at once on a wheel, touch, key or pointer press |
| While scrolling                       | nothing writes `scrollTop`, so no write lands in a wheel or touch fling; rows evicted meanwhile show as empty placeholders of their last known height (measured, or the estimate made while the row was held) until the next re-slice, so nothing below them moves. The one exception is a measured extent over `hardPx` (rows measured taller than estimated), re-sliced at once                                                                                                                                          |
| After a write                         | a `scrollTop` write is seen by the virtualiser only with its scroll event; until then no re-slice, load or protection is decided from its rows, and the anchor's rows (one viewport from the anchor ± `OVERSCAN`) are what the buffer protects                                                                                                                                                                                                                                                                             |
| New pager, wrap change, `scrollToOrd` | a new pager starts at its first row (`scrollTop` 0); a wrap change and `scrollToOrd` re-slice with the anchor of what is shown, or of the ordinal asked for                                                                                                                                                                                                                                                                                                                                                                |

### Loading near the ends

After each change the view protects the shown rows (± `OVERSCAN` 10) from eviction, and requests
the next page when the tail sentinel is in the slice and the last visible row is within
`prefetchRows` of the buffer end, or the page before the head when the head sentinel is in the
slice and the first visible row is within `prefetchRows` of the buffer start. `prefetchRows` is a
prop, `PREFETCH_ROWS` 2 000 by default (Explore › Logs); a board log panel passes
`PANEL_PREFETCH_ROWS` 50 (plan #67), so a board of log panels loads one page each and the next only
for the panel a reader scrolls (`unit:log-stream-prefetch`). The reader's last scroll
direction gates the two ends. It comes from the change of `scrollTop` in each scroll event that no
programmatic write made (LogStream's restore writes and the virtualiser's measurement corrections
are recorded and skipped), so a scrollbar drag counts; and from wheel, key (arrow, Page, Home, End,
Space) and touch input, which also count at an edge, where nothing scrolls. `scrollToOrd` counts as
a move towards the ordinal. The direction is state, so a change runs the load decision even
without a scroll event. The tail loads unless the reader last moved up; the head (an evicted page)
loads only after the reader moved up. Without this, a buffer narrower than both prefetch zones (a
small cap, or very long lines filling the text cap) would load a page at one end, evict the other end's page, and load it back, without end.

### Rows

| Topic               | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Height              | without wrap every row is `size.log-row` (24 px since #282 Part 2a) and never measured, so the extent is exact (an open row's tree adds an exact height, [Line tree](#line-tree-369)); with wrap rows are measured (border box, at least one line), estimated by `wrapLines` at `perLine` = ⌊line width / (`font.size.sm` × `font.advance.mono`)⌋ columns (line width: the first mounted line, before any the scroller − 240 px). An estimate is kept (`logs/estimates.ts`) while its row is held or in the slice, so an evicted row in the slice keeps its height as a placeholder, and dropped after, so the cache is bounded by the buffer and the slice however far the reader pages. A wrapped line shows at most 100 lines (2 400 px) and scrolls inside its row beyond that |
| Gutter              | the level tag (#282 Part 2a; `[data-log-glyph]`, `aria-hidden`): the three-letter glyph (`CRT ERR WRN INF DBG TRC UNK`) in 11 px semibold mono `text`, 16 px high (`size.log-tag`, 4 px above and below in the 24 px row), three glyphs plus 8 px wide, 3 px corners, on a tint of the level's colour (`--level-<level>`, default `--level-unknown`) at `opacity.tag` through the [tint pattern](visual-design.md#the-tint-pattern-part-2a); then the level name for screen readers (VIZ-067: never colour alone). In forced colours the tag has a `CanvasText` border and no tint; the glyph still names the level (T08-019). After the gutter every row has the 24 px disclosure slot of the [line tree](#line-tree-369)                                                         |
| Row                 | 4 px inline padding; an inspectable row's hover is `surface-hover` with 4 px corners; the selected row is unchanged. The scroller has no border, corners or fill of its own: the card or the panel is the surface (its focus ring is kept)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Timestamp           | `formatLogTime(ms, tz)`: `2026-01-01 00:58:20.000` in the browser's zone (`useTimeZone()`), milliseconds truncated from the nanosecond timestamp                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Line                | a text node in JetBrains Mono (`--font-mono`); never parsed as HTML                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Placement           | each row's `translateY` and the list's height are set through CSSOM in layout effects (T08-023)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Selection (T25-006) | `logRowMatch(row, selection, loaded)`: a row whose stream is among the page selection's keys (if any) and whose time is in its `[fromMs, toMs)` (if any) is `data-selected`, with the `selection` background, a 2 px `focus` bar and the hidden word "selected"; when the selection is relevant to this stream (a key among the buffer's streams, `LogBuffer.hasStream`, or an interval with no keys) the other rows are `data-muted` and show their line in `text-muted`. A selection whose keys are all foreign changes nothing                                                                                                                                                                                                                                                  |
| Inspect (T25-005)   | rows are `tabIndex=-1` with or without an Inspector host (T26-008): Enter on the scroller focuses the first visible row, ↑ and ↓ move by one mounted row, → and ← open and close a structured row's tree; when the focused row unmounts, focus goes to the scroller. With `onInspect` (from `useChartInspect`): a row click inspects it (not while a text selection is anchored in the row, and never from the disclosure or the tree), and Enter or Space on a focused row inspects. The target carries the row's stream labels, level, exact `tsNs`, line, structured metadata and parsed fields (`LogRow.metadata`, `LogRow.parsed`)                                                                                                                                            |
| Screen readers      | the scroller is a named `region` and a tab stop; the list is a named `list`; each row is a `listitem` with `aria-posinset` (ordinal + 1) and `aria-setsize` (the total once known, else −1). The arrow, Page, Home and End keys scroll natively                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### Sentinels

| Where                  | State                             | Shows                                                                                                          |
| ---------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| tail                   | page 0 pending                    | Loading log lines…                                                                                             |
| tail                   | page 0 failed, or the tail failed | Could not load log lines. + Retry                                                                              |
| tail                   | loading                           | Loading more lines…                                                                                            |
| tail                   | drift                             | These lines changed since they were loaded. + Run again (`onRerun`)                                            |
| tail                   | at the end                        | No log lines in this time range (0 entries), else End of results                                               |
| tail                   | otherwise                         | Load more lines                                                                                                |
| head (an evicted head) | loading / failed / drift / idle   | Loading earlier lines… / Could not load log lines. + Retry / the drift notice + Run again / Load earlier lines |

### Filter lines (#288)

The toolbar's first control is **Filter lines** (`logs/LogFilterField.tsx`): a react-aria
`SearchField` (native `<input type="search">`, T08-008) with the `filter` glyph, the count and a
clear button. It narrows the **held** lines in the browser only: the query, the pager and the
request shapes are unchanged, so a board panel's filter never edits the panel's query.

| Topic  | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Match  | `lineMatcher(text)` (`logs/lineFilter.ts`): a literal substring that ignores case (a `RegExp` with `i` over the escaped text; `includes` when the text has no cased character). The empty text is no filter. At most `FILTER_MAX_LENGTH` 200 characters                                                                                                                                                                                                                                      |
| Index  | `LineFilterIndex`: the matching ordinals, ascending (page order, so the order control applies), over a scanned range it keeps inside the held range. `step(buffer, rows)` drops the matches of evicted pages, scans an appended page (tail) and a re-fetched page (head), at most `rows` rows a step, through `LogBuffer.forEachLine` (no row objects). A text that contains the previous one (ignoring case) refines at most `REFINE_MAX` 50 000 previous matches instead of scanning again |
| Scan   | `useLineFilter(pager, state, text)` steps the index in a layout effect (the first slice is painted with the keystroke), then in `setTimeout` tasks of at most `SLICE_MS` 4 ms, `STEP_ROWS` 4 096 rows a step, and renders progress at most every `PUBLISH_MS` 100 ms. Every pager change steps it again. Over 10⁶ held lines the longest frame gap measured while it scans is one frame (`e2e:log-filter`, Chromium)                                                                         |
| List   | `FilteredLogList` is a second virtualised list over the matches, laid over the unfiltered one (`position: absolute`), which stays mounted with `inert` and `visibility: hidden`, so its slice and `scrollTop` survive and clearing shows the same top row. While hidden it neither loads, protects nor re-slices. The filtered list fades in over `motion.fast` (opacity only, none under reduced motion) and starts at the top for each new text                                            |
| Bounds | at most `FILTER_ROWS` 100 000 matches, and with wrap at most `FILTER_PX` 8 × 10⁶ px of `wrapLines` estimates (`LogBuffer.wrapLinesAt`, no row objects); the footer then says "Showing the first N matches. Narrow the filter to see the rest."                                                                                                                                                                                                                                               |
| Footer | the last row: "Filtering…" while the scan runs, the cap note, or "No loaded lines match “…”", then the tail sentinel (Load more lines, Loading more lines…, Retry, Run again, End of results). The filtered list loads only when asked: Load more lines appends the next page, which is scanned in turn and may evict head pages as in the unfiltered list                                                                                                                                   |
| Rows   | the same content as the unfiltered list (`logs/logRow.tsx`: tag or hidden level, timestamp, saved row labels (#298), line, selection match and mute, Inspector target); `aria-posinset` is the position among the matches, `aria-setsize` the match count once the scan is done and not capped, else −1. ↑/↓ move between mounted matches; Enter or Space inspects; Enter on the region focuses the first visible match                                                                      |
| Count  | `12 of 3,400` (matches of held lines, `en-GB` grouping) at the field's end in `font.size.xs` tabular figures, italic while scanning; `aria-hidden`, since a polite live region (`useListAnnouncer`, T08-018: one write per 2 s, latest wins) announces "12 of 3,400 loaded lines match" or "No loaded lines match" once the scan is done                                                                                                                                                     |
| Keys   | Esc in a non-empty field clears it and keeps focus; in an empty field it does nothing (the field is not marked `data-escape-ladder`, so the page's Esc ladder skips it, T25-007). The clear button (×, 20 px, fades in with text) is a tab stop while there is text (react-aria leaves it out of the order; every control is keyboard-operable, IA-015); Enter or Space on it clears and returns focus to the input. The keyboard script (L33) types, clears with the button and with Esc    |
| State  | the text is the list's own state: kept across runs of the same list (order change, Run again), not in the URL and not saved; a board panel's full screen is another list with its own filter                                                                                                                                                                                                                                                                                                 |
| Look   | one 28 px control (`size.control`), 6 px corners (`radius`), the field fill inside the `border-field` boundary, the focus ring on the whole control; `CanvasText` border in forced colours                                                                                                                                                                                                                                                                                                   |

### Minimap and error navigation (#368)

With `minimap` on, the body is the lists (the unfiltered list and the filtered list laid over it),
then a 24 px column (`size.log-minimap`) at the inline end: **Previous error** and **Next error**
(24 × 24 ghost icon buttons, `chevron-up` and `chevron-down`) over the **strip**
(`logs/LogMinimap.tsx`, model in `logs/minimap.ts`).

| Topic                  | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shown list             | the strip maps the rows of the list on screen, top to bottom: every held row `[firstOrd, endOrd)` (`heldSource`, row `i` = ordinal `firstOrd + i`), or the matches the filtered list lists while Filter lines narrows it (`matchSource(buffer, ords, n)`: one pass over the `n` listed matches makes a prefix of their errors). Row `i` of `n` occupies `[i / n, (i + 1) / n)` of the strip; `n = 0` is an empty track. A metric result draws nothing                                                                                                                                                                      |
| Bins                   | `B` = the strip's height in device pixels, at most `MINIMAP_MAX_BINS` 2 048; with `n ≤ B` each row is its own bin. `minimapBins(src, B)` gives `min(B, n)` densities, bin `b` over rows `[⌊b·n/B⌋, ⌊(b+1)·n/B⌋)`, `d = errors / lines`; a held redraw reads only the prefix arrays (no per-row work)                                                                                                                                                                                                                                                                                                                       |
| Bars                   | `barLength(d, dmax, 12)`: 0 for `d = 0`, else `max(2, round(12 × d / dmax))` px from the track's inline start, `dmax` the strip's densest bin: one error never vanishes, the densest band is the longest bar. Length, not colour, carries density (VIZ-067)                                                                                                                                                                                                                                                                                                                                                                |
| Look                   | the track is 12 px (`size.log-minimap-track`), centred, `segment-track` fill, 3 px corners (`radius.tag`), clipping the canvas; the viewport box under the bars is `segment-thumb` with a 1 px `border-control` edge and 3 px corners, at least 4 px high (`size.log-minimap-box-min`, `boxOf`); bars are the canvas's CSS colour, `level-error` in the current theme. Forced colours: bars `CanvasText`, the box edge `Highlight`, the track outlined in `CanvasText`                                                                                                                                                     |
| Redraw (T26-011)       | one `requestAnimationFrame` per change of the shown list (a page in or out, a published filter step, the listed match count), the strip's size (a `ResizeObserver`), the theme (`data-theme`) or forced colours, never on scroll. The canvas records `data-draw-ms` and `data-draws` (the gates read them). No 2D context: no strip, the buttons stay                                                                                                                                                                                                                                                                      |
| Box                    | placed through CSSOM (`translateY` and height, T08-023) by the handle's `place(top, visible)`, which each list calls from its own commit with its first visible row and visible count: scrolling moves only the box. The column is memoised and re-renders only when the shown list changes                                                                                                                                                                                                                                                                                                                                |
| Press                  | a primary press on the strip outside the box jumps so the row under the pointer (`rowAtY`) is centred (`top = row − ⌊visible / 2⌋`); a press on the box keeps the pointer's row offset in it. While the pointer is held (pointer capture), moves are coalesced to one jump per animation frame; release (or a move without buttons) ends the drag. A jump is `scrollToIndex` (on the unfiltered list a re-slice that counts as a move towards the row for loading). The press stops the wrap re-anchor. Wheel and touch over the strip are not handled                                                                     |
| Buttons (T26-004)      | from the first visible row `t`, Next error goes to the first error below `t`, Previous error to the last error above it, brought to the second row (`scrollToIndex(max(0, e − 1))`); focus stays on the button. The polite announcer (T08-018, the list's live region, one write per 2 s) says "Error 3 of 41 loaded lines, 12:00:01.123" (rank among the shown list's errors, `en-GB` grouping, the row's time of day in the page's zone); with none that way "No later error" / "No earlier error" and nothing moves. Both are disabled while the shown list has no error. The strip is `aria-hidden` and not a tab stop |
| Motion (VL-016)        | a press outside the box or a button glides the box over `motion.fast` (a transform transition, set for that jump only); turning the minimap on fades the column in over `motion.fast` (opacity; not when it mounts with the list); neither under reduced motion                                                                                                                                                                                                                                                                                                                                                            |
| Display menu (T26-010) | after Wrap lines, a 28 px `sliders-horizontal` icon button **Display** (`logs/LogDisplayMenu.tsx`) opens a multiple-selection menu with the checkbox item **Minimap**; a pointer or Space toggles and keeps it open, Enter toggles and closes it                                                                                                                                                                                                                                                                                                                                                                           |

### Line tree (#369)

A JSON or logfmt line opens, under the line, as a tree of its fields (T26-006 to T26-008, SRF-037
staged: the tree; links from values come later). On board Logs panels and Explore › Logs alike.

| Topic             | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading           | `structure(line)` (`logs/structured.ts`): **JSON** when the line, ASCII white space trimmed, starts with `{` or `[` and is one RFC 8259 value of depth ≤ `JSON_MAX_DEPTH` 64 and length ≤ `JSON_MAX_UNITS` 65 536 UTF-16 units; else **logfmt** when the whole line is two or more `key=value` pairs separated by spaces (a key has no space, `=` or `"`; a value is empty, bare up to the next space, or double-quoted with `\"` and `\\`); else **plain** with the reason `plain`, `invalid`, `tooDeep` or `tooLong`. Only whole-line JSON is structured (`level=info {"a":1}` is not)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Tokens as written | an in-house recursive-descent reader, not `JSON.parse`: numbers and `true`/`false`/`null` keep their text (`12345678901234567890`, `2.50`, `-0.0e+5`), strings are decoded for display only, object members keep their order and their duplicates. Nothing is evaluated; every node is a text node (T18-013)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Cache             | `structOf(pager, ord, line)`: per pager, `STRUCT_CACHE` 1 024 results, least recently used out; another line at the same ordinal is read again. Only mounted rows are read; a line with no `{`, `[` or `=` is plain at once. `structure` of a 65 536-unit line takes about 1.7 ms in Node on the development host (`unit:log-json` reports it; the budget is ≤ 2 ms on (b))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Tree rows         | `treeRows(s, open, shown)`: depth first, the root open (its children are depth 1), a container open when its JSON Pointer (RFC 6901, `~0` and `~1`) is in `open`. A row is `key: value`: strings in quotes (C0 controls escaped as `\n`, `\t`, `\u0001` to stay on one line), numbers and literals as written, a closed container `{…} 3 keys` or `[…] 12 items`, an open one its key only. A container lists `TREE_PAGE` 200 children, then **Show 200 more (of 1,234)**; array items are keyed by index. A logfmt line is a flat tree of its pairs (values unquoted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Disclosure        | every row has a 24 px slot after the level tag (`[data-log-disclosure-slot]`); a row whose tree has a node shows a 24 × 24 button there (`[data-log-disclosure]`, `chevron-right`, turned 90° when open over `motion.fast`, none under reduced motion; "Expand line" / "Collapse line", `aria-expanded`). It is not a tab stop (the row is; → and ← are its keys). A press toggles the row and never inspects it; a press in the tree does not either. `[]` and `{}` have no node, so no button                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Tree              | under the line, in 12 px mono: 20 px node rows (`size.log-tree-row`), indented 16 px per depth (`size.log-tree-indent`, set as `--depth` through CSSOM); depth 1 lines up with the timestamp. A 24 px column holds a container's chevron. The key is `text-muted`; values are cut with an ellipsis, strings in `syn-string`, numbers in `syn-number`, literals in `syn-keyword`, summaries in `text-muted` (the quotes, not the colour, mark a string); **Show more** is `accent` text in the UI font. Hover is `surface-hover` with 4 px corners. The tree is as wide as the viewport (`100cqi` of the scroller) and sticky at its inline start, so it stays in view while an unwrapped line scrolls sideways. It shows at most `TREE_ROWS` 100 node rows and scrolls inside the row beyond (`overscroll-behavior: contain`). New node rows fade in over `motion.fast` (opacity only; when a row is opened, and the nodes a container or page adds; not when a row scrolls back into view; none under reduced motion). Forced colours: values `CanvasText`, Show more `LinkText`, focus `Highlight` |
| Height            | without wrap an open row is exactly `24 + 20 × min(nodes, 100) + 4` px (`openRowPx`): the list sets it through `virtualizer.resizeItem` and CSSOM, never measures it, and a row closing above the viewport keeps the view in place. With wrap an open row is measured as wrapped rows are (its estimate adds the tree)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Open state        | `expandOf(pager)` (`logs/expand.ts`): the pager's open rows and, per row, its open containers (by JSON Pointer) and pages shown; one state for the unfiltered and the filtered list. At most `EXPAND_MAX` 50 open rows: opening a 51st closes the least recently opened. A row evicted from the held range drops its state, so re-fetched it shows closed. A new pager starts with none open                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Keys              | on a focused structured row, → opens it and → again focuses its first node; ← closes it. In the tree (`role="tree"`, named "Fields of the line at ‹time›"; `treeitem`s with `aria-level`, `aria-setsize`, `aria-posinset` among their siblings and `aria-expanded` on containers): ↑ ↓ move, → opens a container or enters an open one, ← closes an open container or goes to the parent, Home and End go to the first and last node, Enter on **Show more** shows the next page (focus on its first new node); ← on a closed top-level node and Esc return focus to the row. Handled keys are not passed on: they never move the list's row focus, and Esc is `preventDefault`ed so the page's Esc ladder skips it (T25-007). A press on a container node opens or closes it; on Show more it shows the next page                                                                                                                                                                                                                                                                                   |

### Tokens

`design/tokens.toml` holds `level-critical`, `level-error`, `level-warn`, `level-info`,
`level-debug`, `level-trace` and `level-unknown` in both themes: each is the hue of VL-002 Table
8-1a in that theme (`critical` shares `error`'s and is told apart by its glyph and name), never a
state colour (VL-003); and `size.log-row` (24, was 20), `size.log-tag` (16), `size.log-sentinel` (40)
and `size.log-level-bar` (3, no longer drawn since the tag replaced the bar); `size.log-tree-row`
(20) and `size.log-tree-indent` (16) for the line tree (#369); `size.log-minimap` (24),
`size.log-minimap-track` (12) and `size.log-minimap-box-min` (4) (#368).

## The harness and its gates

`/t/:tenant/dev/log-stream` (development and stub builds only) mounts `LogStream` over
`createSynthLogApi` (`src/dev/logSynth.ts`), which answers exactly as the BFF's pager does for the
same data, `limit` and direction (whole groups, a split group continued by `(ts, skip)`, one
nanosecond past a group), without JSON; the shared fixture `wire/fixtures/json/logql-paging.json`
is passed by both (`unit:log-synth`, `TestPagingFixture`). A test sets
`window.__logStreamBenchConfig` (`total`, `prefillTo`, `capEntries`, `latencyMs`, `view`, `wrap`,
`lineLength`, `wrapEstimate`, `page`, `errors`, `minimap`) before the page loads; `page: 'log-json'`
(#369) generates JSON, logfmt and plain lines in turn (`src/dev/logJsonLines.ts`) in place of the
padded synth lines; `minimap: false` starts without the minimap column (E5b keeps the line width it
was written for); `errors` sets the levels: `synth` (default, entry `i` has level `i % 7`), `band`
(errors every second entry in 700 000–720 000 and at 25 000 + k × 50 000, info otherwise) or
`bands` (the golden page's bands). `?page=log-minimap` is the golden page: 10 000 lines, all held,
banded errors, scrolled to row 5 000; the default holds 10⁶ of 2 × 10⁶ entries with
50 ms page latency after the prefill. The stream is rendered once the prefill is done, when the
page sets `data-prefilled="true"` and exposes `window.__logStreamBench` (`scrollToOrd`, `loadTail`, `state()`, `topRow()`,
`reslicesLog()`, `showControl(on)`).

- `e2e:log-stream` (`e2e/log-stream.spec.ts`, Chromium, Firefox and WebKit; E6 Chromium only): the
  top row keeps its ordinal and offset across far-end eviction and re-slicing with fixed and
  wrapped rows (wheel) and touch (no `scrollTop` write during the gesture); the last of 10⁶ held
  rows is reachable; a wrapped slice stays within 8 × 10⁶ px with rows of at most 100 lines (2 400 px at 24 px rows) and does
  not re-slice at rest; rows taller than estimated (40 000-character lines at a pinned 1 440 × 900
  viewport) are re-sliced back within the bound, at rest and while scrolling; wrapping keeps the
  top row.
- `e2e:log-filter` (`e2e/log-stream.spec.ts`, every browser): over 10⁶ held lines a filter narrows
  them to the 111 matches with the count and the polite announcement, the longest frame gap while
  it scans stays under 250 ms (recorded as an annotation), the unfiltered list is inert, the clear
  button restores the same top row, and Esc clears the field with focus kept. The field is 28 px
  high with 6 px corners. `unit:log-filter` and `unit:log-stream-filter` cover the matcher, the
  index (append, eviction, head re-fetch, refine) and the field in jsdom.
- `unit:log-minimap` (`logs/minimap.test.ts`, `logs/LogStream.minimap.test.tsx`): fixture J's
  prefix counts over two pages, the bins and bars, one error surviving in a 1 000-line bin, the
  match source, `boxOf` and `rowAtY`; in jsdom the column, a press centring the row, a drag of three
  moves in one frame making one jump, a press on the box, Next and Previous error with their
  announcements, disabled buttons without errors, one draw and none while scrolling, the Display
  menu and the filtered list's `scrollToIndex`.
- `e2e:log-minimap` (`e2e/log-stream.spec.ts`, every browser): over 10⁶ held lines (`errors:
'band'`) the column is 24 px and the track 12 px with 3 px corners; a drag from the box to the
  band at 71 % puts the top row in ordinals 700 000–720 000 with the longest frame gap under 250 ms
  (recorded with the redraw time as annotations); Next error from row 680 000 puts 699 999 at the top
  and announces "Error 15 of 10,020 loaded lines, …" with focus kept; Display › Minimap removes the
  column.
- `e2e:log-json` (`e2e/log-json.spec.ts`, every browser, the tree part of T05's row; Prettify JSON
  joins it in #370): a board Logs panel over the fake's `logs-json-1h` (a JSON line, `[]`, a logfmt
  line and a plain line): the disclosure on the JSON and logfmt rows only, a press opens the tree and
  not the Inspector, the open row is `24 + 20 × 4 + 4` px and the next row starts under it, and →
  ← Esc from the row into the tree and back. `unit:log-json` (`structured.test.ts`) and
  `unit:log-stream-json` (`LogStream.json.test.tsx`, `expand.test.ts`) cover the reader, the tree
  rows and paging, the cache, the open state and the list in jsdom.
- `golden:log-stream` (`e2e/golden-log-stream.spec.ts`, Chromium only): the harness page `log-json`
  with an open JSON tree (one container open) and an open logfmt row, dark, light and forced
  colours (`e2e/__screenshots__/golden-log-stream.spec.ts/log-json-<theme>.png`), and (#368) the
  page `log-minimap` (`?page=log-minimap`: banded errors, the box mid-way) in the same three
  (`log-minimap-<theme>.png`).
- `bench:log-scroll` (`e2e/perf-log-scroll.spec.ts`, Chromium): see
  [Build, test and CI](../development/build-and-ci.md#end-to-end-tests).

## Limits

- The scrollbar covers the slice, not the whole buffer: its thumb jumps at a re-slice, and a fling
  stops at the slice's end (at most once per 200 000 rows); what is shown does not move (Q-B1).
- A re-fetched page that changed is never spliced in: the stream shows the drift notice and Run
  again (Q-B2).
- Over 5 000 entries at one nanosecond the BFF can repeat or skip entries at a page boundary (#65).
- A wrapped line longer than 100 lines scrolls inside its row; keyboard users read such a line with
  wrap off.
- The line tree reads whole-line JSON and logfmt only: no JSON after a prefix, no links from values
  (to traces or entities) and no copy or filter from a node; a line over 65 536 units or deeper than
  64 stays plain. No live tail, JSON prettify, dedupe or context lines (M-UI2); no GPU text (#69).
- The minimap maps the held lines only (at most 10⁶), not the query's whole time range; a jump to a
  row whose page was let go loads it again as scrolling does. While Filter lines narrows the list it
  maps the listed matches (at most 100 000). The minimap's on/off is not saved with a board yet
  (#370).
- Filter lines matches the held lines only (at most 10⁶, or fewer under the text cap): lines not
  loaded yet, or evicted, are not searched; to search the whole range, put a line filter in the
  query (`|= "text"`). There is no regular-expression or case-sensitive mode and no highlight of the
  matched text.

## Design references

[05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md) (VIZ-034 subset,
VIZ-067), [09 Performance contract](../../designs/product/09-performance-contract.md) (PRF-001,
PRF-003, PRF-004, PRF-005, PRF-020), [08 Visual language](../../designs/product/08-visual-language.md)
(VL-002 Table 8-1a, VL-003), [T08](../../designs/technical/T08-dom-component-kit.md) (T08-007, T08-008,
T08-018, T08-019, T08-022, T08-023, T08-027), [T05](../../designs/technical/T05-testing-and-performance.md)
§7.1 (the gates), [ADR-0007](../../designs/adr/0007-in-house-vis-engine.md),
[ADR-0014](../../designs/adr/0014-typescript-react-web-client.md) §2 and §7,
[ADR-0015](../../designs/adr/0015-go-bff.md),
[ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md) §2;
[T25](../../designs/technical/T25-inspector-and-pivots.md) (T25-005, T25-006: inspect and the
selection); [T26](../../designs/technical/T26-log-panel.md) part L1 (T26-001 to T26-005, T26-010
the minimap item, T26-011: the minimap, Previous and Next error, the Display menu; T26-006 to
T26-008: the line tree), [04 Surfaces](../../designs/product/04-surfaces.md) (SRF-036, SRF-037),
[08 Visual language](../../designs/product/08-visual-language.md) (VL-016).
