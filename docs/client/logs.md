# Log stream: buffer, pager and `LogStream`

The client side of a LogQL log query's lines (issue #66 Part B): `src/logs/` holds the in-memory
log buffer, the cursor pager over `Api.queryLogs`, the list `LogStream` with its own scroll
position (#379, T26 part L4), its severity gutter, wrap and order controls, the Filter lines field (#288), the minimap of error
density with Previous error and Next error and the Display menu (#368, T26 part L1), the line tree
(#369), Prettify JSON (#370), dedupe (#372), context lines (#373), the patterns view (#376) and its patterns of loaded lines (#377), and the hooks a page mounts it with. Query › LogQL
(#66 Part C, [Query: the LogQL page](explore.md#logs-page)) mounts it in its **Log lines** card;
the dev-only harness `/t/:tenant/dev/log-stream` drives it for the gates.

The BFF side (the pager, the `(ts, skip)` cursor and its binding) is in
[PulsusDB client: Cursor](../server/pulsusdb.md); the decoder `decodeLogs` and `LogFrame` are in
[Client application: Decoding frames](README.md#decoding-frames-datadecodets).

## Using it from a page

On Query › LogQL (`src/pages/explore/LogsPage.tsx`) the input is `pagerInput({tenant, q, window,
step, dir})` (the URL text, the Context window, the width held per grid step and the URL
direction), the generation is `${refreshEpoch}.${runSeq}`, and `LogLinesCard` renders `LogStream`
in a 560 px box (`size.log-stream`) with `wrap` and the order from the URL. A minimal page:

```tsx
import { LogStream, useLogPager, type LogPagerInput } from '../logs';

const input: LogPagerInput | null = ran ? {
  tenant, query: rawText, vars, fromMs, toMs, widthPx, direction: 'backward',
} : null;
const pager = useLogPager(input);           // a started pager per input key; null → null
return pager === null ? null : (
  <LogStream
    pager={pager}
    label={t('…')}                            // the list's accessible name
    wrap={wrap} onWrapChange={setWrap}
    minimap={minimap} onMinimapChange={setMinimap} // optional: default on, no Display item
    prettify={prettify} onPrettifyChange={setPrettify} // optional: default off, no item
    dedupe={dedupe} onDedupeChange={setDedupe}  // optional: default 'off', no Dedupe section
    mode={mode} onModeChange={setMode}          // optional: Show (Lines, Patterns), with patternsApi
    patternBaseline={baseline} onPatternBaselineChange={setBaseline} // default '7d'
    patternsApi={api}                           // the patterns route; absent: no Show control
    onDirectionChange={setDirection}           // a new direction is a new run (a new input)
    onRerun={rerun}                            // "Run again" after drift: make a new input
  />
);
```

- `useLogPager(input, api?, generation = '')` keeps one live pager per `generation` and
  `logPagerKey(input)` (every member; `vars` sorted by name). An equal input object with the same
  generation keeps the pager; another key, another generation, or unmount, disposes it (its
  requests abort) and starts a new one. It is created in an effect, so StrictMode's second mount
  leaves one live pager. `api` defaults to `useApi()`.
- **The generation** is how a caller reruns the same input: change it to start again from the first
  page. Query › LogQL passes `${refreshEpoch}.${runSeq}`: `runSeq` counts its Runs with unchanged
  text and drift's **Run again**, and the clock's refresh epoch moves on Refresh now and
  auto-refresh when the window did not move (a moved window is a new input already). Do not change
  it for anything else: a new generation discards every loaded page.
- `useLogPagerState(pager)` is `useSyncExternalStore(pager.subscribe, pager.getState)`.
- `LogStream` renders nothing for a metric result (`phase: 'series'`); the caller draws
  `state.series`. The caller sizes the root (`height: 100%` inside a sized box).
- The handle (`ref`) has `scrollToOrd(ord)`: clamped to the held range, row `ord` at the top;
  `scrollToIndex(i)`: row `i` of the **shown list** to the top, which is `scrollToOrd(firstOrd + i)`
  on the unfiltered list and the derived list's own `scrollToIndex` while a stage (Filter lines,
  context lines, dedupe) is active; and (#379) `scrollBy(dy)` and `position()` on the shown list.
  `onFrame` receives each frame of the shown list's loop ([Position and
  input](#position-and-input-379)).
- `minimap` (default `true`) shows the minimap column; `onMinimapChange` adds the **Minimap** item
  to the Display menu. `prettify` (default `false`) prints JSON lines ([Prettify
  JSON](#prettify-json-370)); `onPrettifyChange` adds the **Prettify JSON** item. An absent handler
  means no item, and with no item there is no Display button. Query › LogQL keeps them in the URL as
  `minimap=off` and `pretty=on` (defaults omitted); a board Logs panel starts from its saved
  `vis.options.minimap` and `vis.options.prettify` (board spec v16, [Boards: log
  display](boards.md)) and keeps a viewer's change for the session (`PanelStream.minimap`,
  `PanelStream.prettify`); a save that changes the saved value resets them.
- `dedupe` (default `'off'`; `'exact'`, `'numbers'`, `'signature'`) folds runs of equal lines
  ([Dedupe](#dedupe-372)); `onDedupeChange` adds the Display menu's **Dedupe** section. Query ›
  LogQL keeps it in the URL as `dedupe=exact|numbers|signature` (off omitted); a board Logs panel
  starts from its saved `vis.options.dedupe` (board spec v17) and keeps a viewer's change for the
  session (`PanelStream.dedupe`).
- `mode` (default `'lines'`; `'patterns'`) and `patternBaseline` (default `'7d'`; `'prev'`, `'1d'`)
  show the [patterns view](#patterns-view-376). The **Show** control appears only with both
  `onModeChange` and `patternsApi` (`Pick<Api, 'queryPatterns'>`); without them the stream is
  Lines whatever `mode` says. Query › LogQL keeps them in the URL as `view=patterns` and
  `baseline=prev|1d` (defaults omitted); a board Logs panel starts from its saved
  `vis.options.mode` and `vis.options.patternBaseline` (board spec v33) and keeps a viewer's change
  for the session (`PanelStream.mode`, `PanelStream.patternBaseline`, `PanelStream.patternsApi`).
- Context lines ([Context lines](#context-lines-373)) are the list's own state, like the filter
  text: no prop, not in the URL and not saved. Their section shows whenever the Display menu does
  (any of the handlers above).

## `LogBuffer` (`logs/logBuffer.ts`)

A run's lines are held as **whole pages**, as the decoder hands them over: per page the frame's
`tsNs` (`BigInt64Array`), `levels` (`Uint8Array`), `streamIndex` (`Uint32Array`), `lines` and
`streams`, by reference, plus per row the wrap measures. `metadata` and `parsed` are not kept.

| Topic | Rule |
|---|---|
| Ordinals | every entry has an ordinal, its position in the run's page order; it never changes. `firstOrd`/`endOrd` are the held range; `rowAt(ord)` is O(log pages) |
| Caps | `MAX_ENTRIES` 10⁶ entries **and** `MAX_TEXT_UNITS` 2²⁷ UTF-16 code units of line text (about 256 MiB); both can be narrowed with `caps` |
| Eviction | while over a cap and more than one page is held, the page at the **far end** (the head after an append, the tail after a prepend) is dropped, unless its ordinals intersect the range the view protects (`protect`): then eviction stops and the buffer stays over the cap until the view moves. The page just added is never dropped |
| Cursor chain | for every page ever accepted: its first ordinal, count, content fingerprint and the cursor it returned (the request cursor of the next page). Kept after eviction (about 100 bytes per page: 10⁸ lines paged cost about 10 MB) |
| Re-fetch | an evicted page is requested again with its chain cursor; the answer must have the recorded count, the recorded returned cursor **and** the recorded fingerprint, else it is **drift**: nothing changes |
| Fingerprint | `pageFingerprint(frame)`: 16 hex digits, two 32-bit lanes over the UTF-16 units of `${tsNs}\0${stream key}\0${level}\0${line}\1` of every row in order. A change in `metadata` or `parsed` alone is not shown, so it is not drift |
| Wrap measures | per row `wrapUnits` (tab 8, code point ≥ U+1100 2, LF 0, else 1) and `breaks` (LF count), in the fingerprint's pass. `wrapLines(row, perLine)` = min(100, ⌈2 × units / perLine⌉ + 1 + breaks), an upper bound of a wrapped row's lines |
| Pretty lines (T26-009, T26-011) | per held page `pretty` (`Uint8Array(count)`, 1 byte per row), made in the same accept pass: for a JSON candidate (after ASCII white space, `{` or `[`, at most 65 536 units) `min(100, 1 + c + 2k)`, `c` the commas and `k` the non-empty containers outside strings, which is the printed line count for valid JSON; else 0. `prettyLinesAt(ord)` reads it; `lineRowsAt(ord, wrap, prettify, perLine)` is a row's lines before it is measured (`lineRowsOf`: unwrapped the printed lines or 1; wrapped `wrapLines` plus the printed breaks, at most 100) |
| Error prefix (T26-011) | per held page `errPrefix` (`Uint16Array(count + 1)`, `Uint32Array` for a page of 65 535 rows or more): `errPrefix[r]` is the errors (level `error` or `critical`) among rows `[0, r)`, made in the same accept pass (no second pass over a page; 2 bytes per row, released with the page). `errorsIn(from, to)` sums the pages it spans (a binary search for the first, O(log pages + pages spanned)); `nextError(from, dir)` is the first error ordinal ≥ `from` (dir 1) or the last ≤ `from` (dir −1), skipping pages without one and binary-searching inside the page; `levelAt(ord)` reads a level without a row object |

`accept(k, page, protect)` returns `first` (page 0 into an empty buffer), `appended` (the next new
page, or a matching re-fetch at the tail), `prepended` (a matching re-fetch before the head),
`drift`, or `stale` (any other page index: an answer the buffer has moved past).

## `LogPager` (`logs/logPager.ts`)

| Topic | Rule |
|---|---|
| Request | `queryLogs(tenant, {query, fromMs, toMs, widthPx, limit, direction, cursor?, timeoutMs?, vars?})`: the raw text and `vars` (ADR-0021 §2: nothing is planned in the browser), the same members on every page of the run; `limit` is `PAGE_LIMIT` 1 000 unless the input sets 1…5 000; `cursor` is absent on page 0 |
| Fixed per run | window `(fromMs, toMs]`, width, direction and limit. The BFF binds the cursor to the planned query, direction, `from` and `to`; a `$__interval` in the text makes another width another query, so the width is fixed too. Another value is another pager |
| Ends | at most one request in flight per end: the tail loads page `tailPage` with `cursorOf(tailPage)`, the head loads page `headPage − 1`. Both ends may load at once; a repeated call joins the pending promise |
| Phases | `pending` → page 0 answers `streams` → `streams`, or a metric result → `series` (no further requests), or an error → `failed` (`retry('tail')` requests page 0 again) |
| End states | `idle`, `loading`, `error` (the rejection is kept; `retry(end)`), `drift` (no further loads at that end; the caller offers Run again). An `AbortError` is never an error. A later page that answers a metric result is `ApiError('badResponse')` at that end |
| Completeness | page 0's, then for each new page `truncated` is OR-ed and `warnings`/`infos` are unioned in first-seen order; `queryId`, `dataAgeMs` and the read-cache fields stay page 0's. Re-fetched pages do not merge. `planned` is page 0's |
| Cancellation | `dispose()` aborts both ends; later answers change nothing and notify no one |
| Errors | a page refused with 429 is [asked for again](boards.md#a-refused-request-is-asked-for-again-813) while the lines are on screen, its end `loading` meanwhile, and once more when they come back (`returned()`); no other automatic retry; every other rejection other than an abort is kept on its end and shown with Retry (`cursor.mismatch` and `cursor.invalid` too, which cannot happen while the input is fixed) |

**Ties are the server's.** The BFF delivers whole timestamp groups and a `(ts, skip)` cursor inside a
group, so the client concatenates pages in arrival order and never sorts, merges or deduplicates
across them. Every entry is delivered exactly once while fewer than 5 000 entries share one
nanosecond and the data does not change (the documented limit of #65).

## `LogStream` (`logs/LogStream.tsx`)

A DOM list (ADR-0007: no charting library; ADR-0014 §2: main thread) over every held row, with
its own scroll position (#379, [T26](../../designs/technical/T26-log-panel.md) part L4). There is no
slice and no native vertical scrolling: the list moves itself, a frame at a time.

### Position and input (#379)

| Topic | Rule |
|---|---|
| Position | `{index, offset}` (`logs/viewport.ts`, T26-060): the row at the viewport's top and the px of it above the top, over the list's own **index space**: the head sentinel at 0 while earlier rows can load (`!atStart`), the held rows, then the tail sentinel at `length` (the derived list: its rows, then the footer). It is the only scroll state; `data-log-index` and `data-log-offset` on the viewport (`[data-log-scroller]`) show it. Each list has its own (#288: the unfiltered list keeps its position under the derived list) |
| Moves | `movePos(p, dy, heights, vp)` moves by px and clamps between `{0, 0}` and `endPos` (the sentinel's bottom on the viewport's bottom, T26-066); with `uniformPx` (no wrap, no Prettify JSON, no open row, no head sentinel or gap rows) a move and the end are O(1) at 10⁶ rows, else the walk is over the rows passed. `fractionOf` and `posAtFraction` map the position to the **row fraction** `(index + offset / height) / length` the minimap and the scrollbar use, so unknown heights never move the thumb |
| Layout | `layoutRows(p, vp, heights)` (T26-061): `OVERSCAN` 10 rows above the top row, every visible row and 10 below the last visible one; `tops[k]` from row `first`'s top and `above`, the px of rows `[first, index)`. `useLogWindow` (`logs/useLogWindow.ts`) holds the position and the window `[first, end)`; React renders only when the window changes, into a **pool** of `⌈vp / 24⌉ + 2 × OVERSCAN + 2` row elements keyed by slot (`index mod pool`). Each row's `top` is written through CSSOM where it changed, and the row layer (`[data-log-layer]`) gets one `transform: translateY(−above − offset)` (T08-023): a move within the window writes the transform only |
| Measurement | rows marked `data-log-measure` (every row with wrap; a printed JSON row with Prettify JSON) are observed by one shared `ResizeObserver` per list into `measuredPx` (by ordinal), which replaces the estimate in every walk. A slot showing another row is observed again, so its first notification measures it. A change lays the list out again in the next loop frame: rows from the changed one down get their new `top`, and a change above the top row moves `above` with it, so the top row's screen y holds (the offset moves only if the top row shrinks below it). A wrap, Prettify JSON or column change drops every measurement; opening or closing a row drops its own. Without `ResizeObserver` rows keep their estimates |
| DOM | the viewport is `overflow-x: auto; overflow-y: hidden` with `touch-action: pan-x pinch-zoom` and `overscroll-behavior-x: contain`; the list (`[data-log-rows]`, `role=list`) is `height: 100%; overflow-y: clip`, so nothing has a vertical scroll range (the viewport's `scrollTop` stays 0); unwrapped lines still scroll sideways natively. A wrapped line, a printed line over 100 lines and an open tree are **nested scrollers** (`data-log-nested`), with no `overscroll-behavior` |
| Loop | `useLogScroll` (`logs/useLogScroll.ts`, T26-062, T26-063): wheel px, a glide's ease-out step, momentum, a touch drag and a held selection are summed into one move per animation frame; the loop runs only while something is pending. An end clamps: a frame whose move falls short of its input ends the glide and the momentum and drops the pending px, at the head and the tail alike, and nothing restarts it (T26-066). Each frame reports a `FrameSample` (`t`, `input`, `moved`, `clamped`, the `timeStamp` of each wheel event applied) to `onFrame` |
| Wheel | a non-passive listener on the viewport. A nested scroller under the pointer that can scroll that way takes the whole event (natively); the list takes the next one once it is at its boundary, and no event is split. `ctrlKey` (pinch zoom) and a dominant `deltaX` are left alone. Pixels: mode 0 as is, lines × 24, pages × (viewport − 24). The event is `preventDefault`ed only when the list can move that way, or within the 300 ms latch (`LATCH_MS`: the list moved, and the previous wheel came, under 300 ms ago); otherwise it chains natively to the board or the page. A prevented event over 72 px (a mouse notch) glides over `motion.fast` with ease-out, extending a running glide; a smaller one, or any under reduced motion, moves in the next frame. A wheel stops momentum |
| Touch and pen | a primary touch or pen press stops motion and captures the pointer; each move goes to the nested scroller under the press while it can scroll that way, else to the list 1:1. On release the velocity over the last 100 ms (from the last move before them, so moves further apart still count, and a finger held still then lifted has none) continues as momentum `v₀ · e^(−t / 325 ms)` (`Momentum`), stopping below 0.02 px/ms, at an end (the nested scroller's boundary for its momentum) or on any press, wheel or key; it is kept under reduced motion (the platform's response, not added motion). A cancelled pointer has no momentum. A mouse press on a row (a text selection) held above or below the viewport moves the list by up to 40 rows a second, in proportion to the distance up to 96 px |
| Keys | on the viewport or a focused row (not from an editable target or a nested control): ↑ ↓ on the viewport move 24 px (a row keeps its own focus move, then the row is kept in view); Page Up, Page Down, Space and Shift+Space glide by the viewport less 24 px; Home and End glide to the first row and the end, and from more than two viewports away jump to one viewport short first. A key stops momentum. From a focused row, when the glide ends (at once under reduced motion) focus goes, without scrolling, to the first row (Home), the last (End), else the first fully visible row (T26-064). Space on a row with an Inspector host inspects it and does not page (T25-005) |
| Scrollbar | with the minimap on, its strip and box are the scrollbar (press and drag jump, T26-003). With it off, `LogScrollbar` (`logs/LogScrollbar.tsx`, T26-065): a 12 px column (`size.log-scrollbar`) at the inline end with a clear 9 px track (`size.scroll-bar`) and the thumb of every scroll bar ([VL-029](visual-design.md#scroll-bars-vl-029): seen while the pointer or the focus is in the list, always on touch) `clamp(track × visible / n, 24, track)` px high (`size.log-scrollbar-thumb-min`) at `fraction / fractionEnd` of the free track. A thumb drag seeks the row fraction at most once a frame; a press on the track pages towards the pointer; any press stops motion. The column is `aria-hidden` (the keys are the accessible form); forced colours: the thumb `CanvasText`, always shown |
| Anchoring | the anchor is the position itself (T26-067): eviction at the head or a head page shifts `index` by the rows that went before it (`shiftForEviction`), so the top row keeps its ordinal and offset and nothing on screen moves; motion keeps running. A tail page while a fling or a glide runs extends the list under it and the motion carries on. A wrap or Prettify JSON change keeps the index (so the top row's ordinal), with no re-apply loop. `scrollToOrd(ord)` and `scrollToIndex(i)` set `{i, 0}`, clamped; a new pager starts at `{0, 0}` |
| Handle | `LogStreamHandle`: `scrollToOrd`, `scrollToIndex`, `scrollBy(dy)` (at once) and `position()` (`{index, offset, ord}`; the head sentinel stands for the row before the first held one); `onFrame` receives each `FrameSample`. `DerivedLogListHandle` adds `scrollBy`, `scrollToFraction`, `pageBy`, `stop` and `position`; its `onView(v, topOrd)` reports each move |

### Loading near the ends

After each window change of the unfiltered list, with `a` and `b` the first and last visible
ordinals, the list protects `[a − 10, b + 11)` from eviction and requests the next page when the
last visible row is within `prefetchRows` of the buffer end and the reader did not last move up,
or the page before the head when earlier rows can load, the first visible row is within
`prefetchRows` of the buffer start and the reader last moved up. `prefetchRows` is a prop,
`PREFETCH_ROWS` 2 000 by default (Query › LogQL); a board log panel passes `PANEL_PREFETCH_ROWS`
50 (plan #67), so a board of log panels loads one page each and the next only for the panel a
reader scrolls (`unit:log-stream-prefetch`). The reader's direction is the sign of each change of
the top row's ordinal (an eviction's shift keeps the ordinal, so it is no move), and of wheel and
key input (arrow, Page, Home, End), which also counts at an end where nothing moves; `scrollToOrd`
counts as a move towards its ordinal. It is state, so a change runs the load decision even when
nothing moves. Gating the two ends this way keeps a buffer narrower than both prefetch zones from
loading a page at one end, evicting the other end's page and loading it back, without end. An
empty buffer shows the tail sentinel at `{0, 0}`. While the derived list or Patterns lies over it,
the unfiltered list neither loads nor protects, and its input is off.

### Rows

| Topic | Rule |
|---|---|
| Height | without wrap or Prettify JSON every row is `size.log-row` (24 px since #282 Part 2a) and never measured (an open row's tree adds an exact height, [Line tree](#line-tree-369)); with wrap rows are measured (border box, at least one line), estimated by `wrapLines` at `perLine` = ⌊line width / (`font.size.sm` × `font.advance.mono`)⌋ columns (line width: the first mounted line, before any the viewport − 240 px). An estimate is kept (`logs/estimates.ts`) while its row is held and dropped after, so the cache is bounded by the buffer however far the reader pages. A wrapped line shows at most 100 lines (2 400 px) and scrolls inside its row beyond that |
| Gutter | the level tag (#282 Part 2a; `[data-log-glyph]`, `aria-hidden`): the three-letter glyph (`CRT ERR WRN INF DBG TRC UNK`) in 11 px semibold mono `text`, 16 px high (`size.log-tag`, 4 px above and below in the 24 px row), three glyphs plus 8 px wide, 3 px corners, on a tint of the level's colour (`--level-<level>`, default `--level-unknown`) at `opacity.tag` through the [tint pattern](visual-design.md#the-tint-pattern-part-2a); then the level name for screen readers (VIZ-067: never colour alone). In forced colours the tag has a `CanvasText` border and no tint; the glyph still names the level (T08-019). After the gutter every row has the 24 px disclosure slot of the [line tree](#line-tree-369) |
| Row | 4 px inline padding; an inspectable row's hover is `surface-hover` with 4 px corners; the selected row is unchanged. The scroller has no border, corners or fill of its own: the card or the panel is the surface (its focus ring is kept) |
| Timestamp | `formatLogTime(ms, tz)`: `2026-01-01 00:58:20.000` in the browser's zone (`useTimeZone()`), milliseconds truncated from the nanosecond timestamp (`[data-log-time]`). Not drawn where the line begins with a time of its own (T26-012): the text then starts in the timestamp's place, so every row still begins with a time |
| Own time (T26-012) | `hasOwnTime(line, atMs, rangeMs)` (`logs/ownTime.ts`), for each row that is drawn. One anchored pattern reads what may stand before a time (brackets, a level, terminal colours, a syslog priority, a process, a protocol, one thread in brackets), then a day with a time of day, 10, 13, 16 or 19 digits, or a time alone with a fraction, in brackets or before a level. Others read access logs (common, combined, a proxy's) and the first five simple fields of JSON and logfmt (`time`, `ts`, `timestamp`, `@timestamp`, `t` with `$date`, …). The time ends within the letters in sight, `IN_SIGHT` 60 at most, codes for a terminal not counted. `LogStream` measures them from the end of the disclosure slot to the edge with a `ResizeObserver` and hands them down in `TimeRoomContext`, by steps of `STEP_LETTERS` 4, so that a resize redraws seldom: in one row less the row's labels and its count (and the indent of a printed field); all 60 with Wrap lines; on a phone two rows less 20 letters, which a word that doesn't fit may leave free. Until a row is measured the stored time stays. The time is held against the stored one: to `LATE_MS` 30 s, modulo the quarter hours of zones, with a day from 12 hours behind to 14 before, without a year the nearest, without seconds anywhere in its minute; digits within a day. A time alone counts only where the list's range is a day at most. About one other time in fifteen still passes by chance. At most 240 characters are read. Prettify JSON goes by the line too. There is no setting. The columns per line (`perLine`) count the timestamp for every row, so the estimate does not depend on which row is first |
| Line | a text node in JetBrains Mono (`--font-mono`); never parsed as HTML |
| Placement | each row's `top` and the row layer's `translateY` are set through CSSOM ([Position and input](#position-and-input-379), T08-023) |
| Selection (T25-006) | `logRowMatch(row, selection, loaded)`: a row whose stream is among the page selection's keys (if any) and whose time is in its `[fromMs, toMs)` (if any) is `data-selected`, with the `selection` background, a 2 px `focus` bar and the hidden word "selected"; when the selection is relevant to this stream (a key among the buffer's streams, `LogBuffer.hasStream`, or an interval with no keys) the other rows are `data-muted` and show their line in `text-muted`. A selection whose keys are all foreign changes nothing |
| Inspect (T25-005) | rows are `tabIndex=-1` with or without an Inspector host (T26-008): Enter on the viewport focuses the first visible row, ↑ and ↓ move by one row (focus without scrolling, then the row is kept in view), → and ← open and close a structured row's tree; when the focused row's slot shows another row (or it unmounts), focus goes to the viewport. With `onInspect` (from `useChartInspect`): a row click inspects it (not while a text selection is anchored in the row, and never from the disclosure or the tree), and Enter or Space on a focused row inspects. The target carries the row's stream labels, level, exact `tsNs`, line, structured metadata and parsed fields (`LogRow.metadata`, `LogRow.parsed`) |
| Screen readers | the viewport is a named `region` and a tab stop; the list is a named `list`; each row is a `listitem` with `aria-posinset` (ordinal + 1) and `aria-setsize` (the total once known, else −1); only pooled rows are in the tree (T26-068). The arrow, Page, Space, Home and End keys move the list as native scrolling did ([Position and input](#position-and-input-379)) |

### Sentinels

| Where | State | Shows |
|---|---|---|
| tail | page 0 pending | Loading log lines… |
| tail | page 0 failed, or the tail failed | Could not load log lines. + Retry |
| tail | loading | Loading more lines… |
| tail | drift | These lines changed since they were loaded. + Run again (`onRerun`) |
| tail | at the end | End of results; nothing with 0 entries: the list then says "No data", "No log lines in this time range" in its middle (`kit/NoData.tsx`, #888) |
| tail | otherwise | Load more lines |
| head (an evicted head) | loading / failed / drift / idle | Loading earlier lines… / Could not load log lines. + Retry / the drift notice + Run again / Load earlier lines |

### On a phone

With `compact` (`LogLinesCard` under 700 px) the toolbar is two rows: Show and Display, then Filter lines. The order and Wrap lines are the first items of
Display. In Patterns it is one row: Show, and Display with Baseline and Sort (`PatternDisplayMenu`). Board panels keep the one toolbar.

A row is the level and the short time (`shortLogTime`; none where the line has its own) over two rows of its text, or all of it with Wrap lines (`compactRow.ts`). Such rows are measured, as wrapped ones are. A pattern has its
numbers and chart over two rows of its text, 68 px in all.

### Filter lines (#288)

The toolbar's first control is **Filter lines** (`logs/LogFilterField.tsx`): a react-aria
`SearchField` (native `<input type="search">`, T08-008) with the `filter` glyph, the count and a
clear button. It narrows the **held** lines in the browser only: the query, the pager and the
request shapes are unchanged, so a board panel's filter never edits the panel's query.

| Topic | Rule |
|---|---|
| Match | `lineMatcher(text)` (`logs/lineFilter.ts`): a literal substring that ignores case (a `RegExp` with `i` over the escaped text; `includes` when the text has no cased character). The empty text is no filter. At most `FILTER_MAX_LENGTH` 200 characters |
| Index | `LineFilterIndex`: the matching ordinals, ascending (page order, so the order control applies), over a scanned range it keeps inside the held range. `step(buffer, rows)` drops the matches of evicted pages, scans an appended page (tail) and a re-fetched page (head), at most `rows` rows a step, through `LogBuffer.forEachLine` (no row objects). A text that contains the previous one (ignoring case) refines at most `REFINE_MAX` 50 000 previous matches instead of scanning again |
| Scan | `useLineFilter(pager, state, text)` steps the index in a layout effect (the first slice is painted with the keystroke), then in `setTimeout` tasks of at most `SLICE_MS` 4 ms, `STEP_ROWS` 4 096 rows a step, and renders progress at most every `PUBLISH_MS` 100 ms. Every pager change steps it again. Over 10⁶ held lines the longest frame gap measured while it scans is one frame (`e2e:log-filter`, Chromium) |
| List | the matches show in the derived list (`DerivedLogList`, [the shown list](#the-shown-list-and-the-derived-list-372)), a second list with its own position laid over the unfiltered one (`position: absolute`), which stays mounted with `inert` and `visibility: hidden`, so its position survives and clearing shows the same top row. While hidden it neither loads nor protects, and its input is off. The derived list fades in over `motion.fast` (opacity only, none under reduced motion) and starts at the top for each new text |
| Bounds | at most `DERIVED_ROWS` 10⁶ rows (#379: every held line can match); past it the footer says "Showing the first 1,000,000 matches. Narrow the filter to see the rest." |
| Footer | the last row: "Filtering…" while the scan runs, the cap note, or "No loaded lines match “…”", then the tail sentinel (Load more lines, Loading more lines…, Retry, Run again, End of results). The filtered list loads only when asked: Load more lines appends the next page, which is scanned in turn and may evict head pages as in the unfiltered list |
| Rows | the same content as the unfiltered list (`logs/logRow.tsx`: tag or hidden level, timestamp, saved row labels (#298), line, selection match and mute, Inspector target); `aria-posinset` is the position among the matches, `aria-setsize` the match count once the scan is done and not capped, else −1. ↑/↓ move between matches (kept in view); Enter or Space inspects; Enter on the region focuses the first visible match |
| Count | `12 of 3,400` (matches of held lines, `en-GB` grouping) at the field's end in `font.size.xs` tabular figures, italic while scanning; `aria-hidden`, since a polite live region (`useListAnnouncer`, T08-018: one write per 2 s, latest wins) announces "12 of 3,400 loaded lines match" or "No loaded lines match" once the scan is done |
| Keys | Esc in a non-empty field clears it and keeps focus (and sets Context lines back to None, #373); in an empty field it does nothing (the field is not marked `data-escape-ladder`, so the page's Esc ladder skips it, T25-007). The clear button (×, 20 px, fades in with text) is a tab stop while there is text (react-aria leaves it out of the order; every control is keyboard-operable, IA-015); Enter or Space on it clears and returns focus to the input. The keyboard script (L33) types, clears with the button and with Esc |
| State | the text is the list's own state: kept across runs of the same list (order change, Run again), not in the URL and not saved; a board panel's full screen is another list with its own filter |
| Look | one 28 px control (`size.control`), 6 px corners (`radius`), the field fill inside the `border-field` boundary, the focus ring on the whole control; `CanvasText` border in forced colours |

### The shown list and the derived list (#372)

The shown list is a pipeline (T26-020, `logs/useShownList.ts`): the held rows, then Filter lines'
matches when it has text, then the context rows around them when Context lines is not None (#373),
then dedupe's groups when Dedupe is not Off. Each stage hands the next a `ShownSequence`
(`logs/dedupe.ts`: `length`, `ordAt`, `hitAt`, `gapBefore`, `countAt` and its `source`;
`heldSequence`, `matchSequence`; `logs/context.ts`: `contextSequence`). With no stage active the unfiltered list shows; with any,
`DerivedLogList` (`logs/DerivedLogList.tsx`, the filtered list of #288 renamed) shows the result.

| Topic | Rule |
|---|---|
| Bound | `DERIVED_ROWS` 10⁶ shown rows (`logs/derived.ts`; was `FILTER_ROWS`; 100 000 with a pixel bound before #379). Past it the footer says "Showing the first 1,000,000 rows." and, without a filter, "Turn dedupe off to see the rest." (Filter lines alone keeps #288's note; with context lines the rows are not all matches, so it says "Showing the first 1,000,000 rows."). Load more lines still appends and every stage scans it |
| Footer | `derivedNotes`: while a stage scans "Filtering…" or "Deduplicating…"; once done "1,234 duplicate lines hidden" (none when 0), then the cap note or Filter lines' no-match note (`[data-log-derived-note]`), then the tail sentinel |
| Stage change | turning dedupe on, or changing Context lines, keeps the top row's ordinal when it is still shown (the row, or the group that holds it: `ShownSequence.holds(i, ord)`, a run of ordinals over the held rows and the group's input rows over a filtered or context sequence, whose ordinals need not be contiguous; the list waits for the scan of the new input to reach it, and a reader's wheel, touch, key or press ends the wait), else starts at the top; clearing the filter returns to the top row the filter was typed over, on whichever list then shows (the derived list while dedupe is on, else the unfiltered list, also when dedupe changed while filtering); turning it off with no filter puts the unfiltered list on the derived list's top row. A new filter text starts at the top (#288) |
| Rows | as the unfiltered list's; a row standing for a group shows the group's first row (its Inspector target, T25-005). `aria-setsize` counts shown rows, and the list is `aria-busy` while a stage scans. Hooks: `[data-log-derived]` on the scroller, `[data-log-filtered]` while Filter lines is set |
| Minimap | the strip and Previous/Next error map the derived list's shown rows (`sequenceSource(buffer, seq, n)`, T26-026): a row represents its group's lines; one pass makes prefix sums of the lines and errors, so a redraw reads them and never every row. An error group stands for all its lines (a group never mixes levels), so its bar is full and "Error 1 of 2 loaded lines" counts lines |

### Dedupe (#372)

**Dedupe** in the Display menu folds runs of consecutive equal lines into one row with a count
(T26-021 to T26-025). On board Logs panels and Query › LogQL alike.

| Topic | Rule |
|---|---|
| Modes | `sameLine(mode, a, b)`: **Exact** the same UTF-16 text; **Numbers** equal with each maximal run of ASCII digits read as one token `0`; **Signature** equal with every letter and digit (`\p{L}`, `\p{N}`) removed and each run of white space (JavaScript's `\s`) read as one space. It walks both strings and makes none: ASCII is classified by range, any other character by a regex once and then from a cache (`unit:log-dedupe` checks it against the regex reference on a seeded 2 000-pair corpus and spies every string maker over 10⁵ pairs) |
| Groups | two consecutive rows of the stage's input are duplicates when they have the same level, the same role (both hits or both context), no gap between them and equal lines; a group is a maximal run. Rows are never reordered, an error never folds into an info line, and with Filter lines the matches are consecutive in its list (so matches far apart in the held lines can fold). Fixture K gives 7 rows under Exact, 6 under Numbers and 4 under Signature |
| Index | `DedupeIndex(mode)`: group starts and counts. Over the held rows (by ordinal) an appended page extends the last group, a re-fetched head page joins the first, an evicted page drops or trims its groups (a group partly evicted keeps its held rows and shows its first held row). Over Filter lines' matches it continues while the match array only grows and rebuilds when it changes. `hidden` is the input lines folded away; `view()` the groups as a `ShownSequence` (`countAt` the lines), the same object while groups are only appended or extended, so the derived list does not lay every row out again on each published step |
| Scan | `useDedupe(pager, state, mode, filtering, filter)` steps as Filter lines does: in the layout effect, then `setTimeout` tasks of at most `SLICE_MS` 4 ms and `STEP_ROWS` 4 096 rows, publishing at most every `PUBLISH_MS` 100 ms. Once every stage is done the polite announcer says "120 rows for 3,400 loaded lines" |
| Badge | a group of two or more shows `×12` after the timestamp, if there is one (`[data-log-dupes]`): `font.size.xs` tabular figures, 16 px high (`size.log-tag`), 3 px corners (`radius.tag`), `segment-track` fill, `text-muted`, `aria-hidden`; the row reads "12 identical lines" (Exact) or "12 similar lines" (Numbers, Signature). Forced colours: a `CanvasText` border and text |
| Menu | the Display menu's **Dedupe** section (a labelled group of `menuitemradio`s: Off, Exact, Numbers, Signature) after the checkbox items; Enter or a pointer picks one and closes the menu. Turning it on or off fades the derived list as Filter lines does (none under reduced motion) |

### Context lines (#373)

**Context lines** in the Display menu show the held lines around each Filter lines match, so a hit
reads with what came before and after it (T26-020, T26-023, T26-024, T26-026). A **hit** is a match
of Filter lines; the rows around it are **context** rows.

| Topic | Rule |
|---|---|
| Rows | with Filter lines active and Context `N` ∈ {2, 5, 10}, every held row within `N` rows of a hit in display order, clipped to the held range. Ranges that overlap or touch merge into one **run**. Fixture K with `12ms` (hits 0, 1, 8, 9) and Context 2 shows the runs 0–3 and 6–9: 8 rows |
| Build | `contextSequence(hits, n, held, ctx)` (`logs/context.ts`): one pass over the first `n` hits makes the runs (held ordinals, first shown row, first hit); a row is read through its run, the last run read kept so in-order reads do not search, and `hitAt` searches the run's hits. 100 000 shown rows build in well under 10 ms (`unit:log-context` reports it). Each build is a new `source`, so a dedupe stage after it rebuilds. `useShownList` rebuilds it when the filter publishes a step or the held range changes |
| Gap | the first row of a run after skipped held rows carries `gapBefore` = the rows skipped (also before the first run). It shows a 1 px `hairline` rule above the row with 4 px space under it: the row is 24 + 1 + 4 = 29 px, exact (`GAP_PX`, in the derived list's estimate; wrapped and printed rows are measured with it), and the hidden text "6 lines skipped" ("1 line skipped"). The minimap does not draw gaps |
| Marks | with Context on, a hit has a 2 px `accent` bar at its inline start (under the gap's space) and the hidden word "match"; a context row shows its line in `text-muted`. The bar, not the tint, tells them apart; a selected hit shows the selection's bar instead. Forced colours: the bar is `Highlight`, the gap's rule `CanvasText`. Hooks: `[data-log-hit]`, `[data-log-context]`, `[data-log-gap="n"]` |
| Count | the filter's count stays the hits ("4 of 10"); `aria-setsize` counts the shown rows |
| Dedupe | runs after context: two rows fold only with the same role (both hits or both context) and no gap between them. Fixture K, `12ms`, Context 2 and Exact: 0×2 (hit), 2, 3, 6, 7, 8×2 (hit), 6 rows |
| Menu | the Display menu's **Context lines** section (a labelled group of `menuitemradio`s: None, 2, 5, 10) after Dedupe. While the filter is empty its items are disabled; the section's title shows the note "Filter lines first" and each item has it as its description (`aria-describedby`). Picking one fades the derived list as any stage change does |
| State | `LogStream`'s own (`useState`, default None, or the optional `initialFilter` prop's `context` when its `text` is not empty: the log harness's golden page only, #729): kept across runs of the list, not in the URL and not saved. Clearing the filter (the clear button, Esc in the field, or deleting the text) sets it back to None, and the unfiltered list shows at the same top row (#288) |

### Minimap and error navigation (#368)

With `minimap` on, the body is the lists (the unfiltered list and the filtered list laid over it),
then a 24 px column (`size.log-minimap`) at the inline end: **Previous error** and **Next error**
(24 × 24 ghost icon buttons, `chevron-up` and `chevron-down`) over the **strip**
(`logs/LogMinimap.tsx`, model in `logs/minimap.ts`).

| Topic | Rule |
|---|---|
| Shown list | the strip maps the rows of the list on screen, top to bottom: every held row `[firstOrd, endOrd)` (`heldSource`, row `i` = ordinal `firstOrd + i`), or the matches the filtered list lists while Filter lines narrows it (`matchSource(buffer, ords, n)`: one pass over the `n` listed matches makes a prefix of their errors). Row `i` of `n` occupies `[i / n, (i + 1) / n)` of the strip; `n = 0` is an empty track. A metric result draws nothing |
| Bins | `B` = the strip's height in device pixels, at most `MINIMAP_MAX_BINS` 2 048; with `n ≤ B` each row is its own bin. `minimapBins(src, B)` gives `min(B, n)` densities, bin `b` over rows `[⌊b·n/B⌋, ⌊(b+1)·n/B⌋)`, `d = errors / lines`; a held redraw reads only the prefix arrays (no per-row work) |
| Bars | `barLength(d, dmax)`: 0 for `d = 0`, else `max(2, round(4 × d / dmax))` px from the track's inline start, `dmax` the strip's densest bin: one error never vanishes, the densest band is the longest bar. Length, not colour, carries density (VIZ-067) |
| Look | the track is 12 px (`size.log-minimap-track`), centred, `segment-track` fill, 3 px corners (`radius.tag`), clipping the canvas; the viewport box under the bars is `segment-thumb` with a 1 px `border-control` edge and 3 px corners, at least 4 px high (`size.log-minimap-box-min`, `boxOf`); bars are the canvas's CSS colour, `level-error` in the current theme. Forced colours: bars `CanvasText`, the box edge `Highlight`, the track outlined in `CanvasText` |
| Redraw (T26-011) | one `requestAnimationFrame` per change of the shown list (a page in or out, a published filter step, the listed match count), the strip's size (a `ResizeObserver`), the theme (`data-theme`) or forced colours, never on scroll. The canvas records `data-draw-ms` and `data-draws` (the gates read them). No 2D context: no strip, the buttons stay |
| Box | placed through CSSOM (`translateY` and height, T08-023) by the handle's `place(top, visible)`, which each list calls after each move with its top row (fractional: `index + offset / height`) and visible count: scrolling moves only the box. The column is memoised and re-renders only when the shown list changes |
| Press | a primary press on the strip outside the box jumps so the row under the pointer (`rowAtY`) is centred (`top = row − ⌊visible / 2⌋`); a press on the box keeps the pointer's row offset in it. While the pointer is held (pointer capture), moves are coalesced to one jump per animation frame; release (or a move without buttons) ends the drag. At or past the strip's top or bottom a drag goes to the first or the last row, whatever the pointer's offset in the box (#379: the strip is the scrollbar). A jump is `scrollToIndex` (a position change; on the unfiltered list it counts as a move towards the row for loading). The press stops the list's motion. Wheel and touch over the strip are not handled |
| Buttons (T26-004) | from the first visible row `t`, Next error goes to the first error below `t`, Previous error to the last error above it, brought to the second row (`scrollToIndex(max(0, e − 1))`); focus stays on the button. The polite announcer (T08-018, the list's live region, one write per 2 s) says "Error 3 of 41 loaded lines, 12:00:01.123" (rank among the shown list's errors, `en-GB` grouping, the row's time of day in the page's zone); with none that way "No later error" / "No earlier error" and nothing moves. Both are disabled while the shown list has no error. The strip is `aria-hidden` and not a tab stop |
| Motion (VL-016) | a press outside the box or a button glides the box over `motion.fast` (a transform transition, set for that jump only); turning the minimap on fades the column in over `motion.fast` (opacity; not when it mounts with the list); neither under reduced motion |
| Display menu (T26-010) | after Wrap lines, a 28 px `sliders-horizontal` icon button **Display** (`logs/LogDisplayMenu.tsx`) opens a multiple-selection menu with the checkbox item **Minimap**; a pointer or Space toggles and keeps it open, Enter toggles and closes it |

### Line tree (#369)

A JSON or logfmt line opens, under the line, as a tree of its fields (T26-006 to T26-008, SRF-037
staged: the tree; links from values come later). On board Logs panels and Query › LogQL alike.

| Topic | Rule |
|---|---|
| Reading | `structure(line)` (`logs/structured.ts`): **JSON** when the line, ASCII white space trimmed, starts with `{` or `[` and is one RFC 8259 value of depth ≤ `JSON_MAX_DEPTH` 64 and length ≤ `JSON_MAX_UNITS` 65 536 UTF-16 units; else **logfmt** when the whole line is two or more `key=value` pairs separated by spaces (a key has no space, `=` or `"`; a value is empty, bare up to the next space, or double-quoted with `\"` and `\\`); else **plain** with the reason `plain`, `invalid`, `tooDeep` or `tooLong`. Only whole-line JSON is structured (`level=info {"a":1}` is not) |
| Tokens as written | an in-house recursive-descent reader, not `JSON.parse`: numbers and `true`/`false`/`null` keep their text (`12345678901234567890`, `2.50`, `-0.0e+5`), strings are decoded for display only, object members keep their order and their duplicates. Nothing is evaluated; every node is a text node (T18-013) |
| Cache | `structOf(pager, ord, line)`: per pager, `STRUCT_CACHE` 1 024 results, least recently used out; another line at the same ordinal is read again. Only mounted rows are read; a line with no `{`, `[` or `=` is plain at once. `structure` of a 65 536-unit line takes about 1.7 ms in Node on the development host (`unit:log-json` reports it; the budget is ≤ 2 ms on (b)) |
| Tree rows | `treeRows(s, open, shown)`: depth first, the root open (its children are depth 1), a container open when its JSON Pointer (RFC 6901, `~0` and `~1`) is in `open`. A row is `key: value`: strings in quotes (C0 controls escaped as `\n`, `\t`, `\u0001` to stay on one line), numbers and literals as written, a closed container `{…} 3 keys` or `[…] 12 items`, an open one its key only. A container lists `TREE_PAGE` 200 children, then **Show 200 more (of 1,234)**; array items are keyed by index. A logfmt line is a flat tree of its pairs (values unquoted) |
| Disclosure | every row has a 24 px slot after the level tag (`[data-log-disclosure-slot]`); a row whose tree has a node shows a 24 × 24 button there (`[data-log-disclosure]`, `chevron-right`, turned 90° when open over `motion.fast`, none under reduced motion; "Expand line" / "Collapse line", `aria-expanded`). It is not a tab stop (the row is; → and ← are its keys). A press toggles the row and never inspects it; a press in the tree does not either. `[]` and `{}` have no node, so no button |
| Tree | under the line, in 12 px mono: 20 px node rows (`size.log-tree-row`), indented 16 px per depth (`size.log-tree-indent`, set as `--depth` through CSSOM); depth 1 lines up with the timestamp. A 24 px column holds a container's chevron. The key is `text-muted`; values are cut with an ellipsis, strings in `syn-string`, numbers in `syn-number`, literals in `syn-keyword`, summaries in `text-muted` (the quotes, not the colour, mark a string); **Show more** is `accent` text in the UI font. Hover is `surface-hover` with 4 px corners. The tree is as wide as the viewport (`100cqi` of the scroller) and sticky at its inline start, so it stays in view while an unwrapped line scrolls sideways. It shows at most `TREE_ROWS` 100 node rows and scrolls inside the row beyond, a nested scroller (`data-log-nested`) that takes the wheel and drags first, then hands them to the list (#379). New node rows fade in over `motion.fast` (opacity only; when a row is opened, and the nodes a container or page adds; not when a row scrolls back into view; none under reduced motion). Forced colours: values `CanvasText`, Show more `LinkText`, focus `Highlight` |
| Height | without wrap an open row is exactly `24 + 20 × min(nodes, 100) + 4` px (`openRowPx`): the list's estimate and CSSOM set it, it is never measured, and a row closing above the viewport keeps the view in place. With wrap an open row is measured as wrapped rows are (its estimate adds the tree) |
| Open state | `expandOf(pager)` (`logs/expand.ts`): the pager's open rows and, per row, its open containers (by JSON Pointer) and pages shown; one state for the unfiltered and the filtered list. At most `EXPAND_MAX` 50 open rows: opening a 51st closes the least recently opened. A row evicted from the held range drops its state, so re-fetched it shows closed. A new pager starts with none open |
| Keys | on a focused structured row, → opens it and → again focuses its first node; ← closes it. In the tree (`role="tree"`, named "Fields of the line at ‹time›"; `treeitem`s with `aria-level`, `aria-setsize`, `aria-posinset` among their siblings and `aria-expanded` on containers): ↑ ↓ move, → opens a container or enters an open one, ← closes an open container or goes to the parent, Home and End go to the first and last node, Enter on **Show more** shows the next page (focus on its first new node); ← on a closed top-level node and Esc return focus to the row. Handled keys are not passed on: they never move the list's row focus, and Esc is `preventDefault`ed so the page's Esc ladder skips it (T25-007). A press on a container node opens or closes it; on Show more it shows the next page |
| Only and Not | where the page gives `LineActionsContext` ([the log page](log-page.md); a board doesn't): two buttons after each value that is a field for a query, on hover and focus, always where nothing can hover. `o` and `x` on the focused node do the same. Lists, `null`, empty texts and what is in a list are no fields. The Inspector has them on a line's labels, metadata and parsed fields |

### Prettify JSON (#370)

With **Prettify JSON** on (`prettify`, the Display menu's item, `pretty=on`, a panel's saved
`prettify`), a JSON row shows its printed text (T26-009); other rows show their line unchanged. On
board Logs panels and Query › LogQL alike, in the unfiltered and the filtered list.

| Topic | Rule |
|---|---|
| Printing | `prettyJson(line)` (`logs/structured.ts`): null unless `structure(line)` is JSON ([Line tree](#line-tree-369)); else the same tokens in the same order with only the white space between them changed: a line break after `{`, `[` and `,`, two spaces of indent per depth, `": "` after a key, `{}` and `[]` for empty containers. Numbers, literals and strings keep their spelling (`2.50`, `12345678901234567890`, `"x\u00e9"`): it is not `JSON.parse` and `JSON.stringify`. Fixture J row 0 prints 12 lines. `prettyOf(pager, ord, line)` prints a mounted row once, over the structured cache |
| Count | `prettyLineCount(line)` is the accept pass's count (above): equal to the printed lines for valid JSON (`unit:log-json` checks it on 500 seeded values, half of them against `JSON.stringify(…, null, 2)`), at most 100; a candidate that is not valid JSON keeps its count as the estimate and is shown raw |
| Height | a row whose count is not 0 is `data-pretty` and measured, as a wrapped row is; its estimate is `24 × count` px (plus an open tree's `20 × nodes + 4`), so the list's layout is close before rows are measured. Other rows keep the exact 24 px. A printed line shows at most 100 lines: at the bound (`data-pretty="long"`) it scrolls inside its row, as a long wrapped line does. With wrap each printed line wraps. Turning it on or off drops the measurements and keeps the top row (the wrap change's anchor) |
| Raw line | Filter lines, the tree and the Inspector read the raw line; the printed text is a text node (T18-013) |
| Display menu | the **Prettify JSON** checkbox item after Minimap; a pointer or Space toggles and keeps the menu open, Enter toggles and closes it, Esc closes it |

### Patterns view (#376)

**Show › Patterns** groups the run's lines by template (T26-040 to T26-051): one row per
template with its count, a 60-bin sparkline over the window and the **NEW** badge for a template
absent from the baseline window. A query that is one stream selector and nothing else
(`{app="checkout"}`) is the **server source**: the BFF's patterns route
([PulsusDB client: the patterns route](../server/pulsusdb.md#the-patterns-route-t26-042)) answers its
patterns. Any other query (a line filter, a parser) answers `kind: 'pipeline'`, which starts the
[loaded source](#patterns-of-loaded-lines-377): the templates of the held lines, made in the
browser. The browser never reads the query to choose (ADR-0021): the route's answer decides.

| Part | Behaviour |
|---|---|
| Toolbar | **Show** (Lines, Patterns) first. In Patterns, Filter lines, the order, Wrap and Display are hidden; **Baseline** (Previous window, 1 day earlier, 7 days earlier; default 7 days earlier) and **Sort** (Care, Count, A–Z; default Care) show instead, label beside trigger. A metric result has no Show control |
| Body | `PatternLayer` (`logs/PatternLayer.tsx`) lies over the body; the lists and the minimap stay mounted, `inert` and `visibility: hidden`, so Lines shows the same top row again with no request, and while Patterns is shown the hidden lists neither load nor take input. A user's switch fades the shown layer in over `motion.fast` (opacity only; none under reduced motion and none on first mount) |
| Source | `LogPager.patterns` is a `PatternCache` (`logs/patternCache.ts`): `ensure(api, baseline)` sends `queryPatterns(tenant, {query, fromMs, toMs, baseline, vars?, filters?, timeoutMs?})` from the pager's input once per baseline, so at most three calls per pager; leaving Patterns, another baseline or a remount over the same pager (full screen opening or closing) sends nothing. Each call is bounded by `withTimeout`; the pager's `dispose()` (a new run) aborts the calls in flight and later answers are ignored. `retry` drops the entry and asks again. `usePatternEntry(pager, baseline)` reads an entry with `useSyncExternalStore` |
| Chunk | `PatternList` (`logs/PatternList.tsx`, with `logs/patterns.ts`) is a lazy chunk (in `bundle-budgets.json`'s `required.lazyModules`), loaded the first time Patterns is shown, "Loading patterns…" until then; `HttpApi.queryPatterns` decodes the body with `data/decodePatterns.ts`, its own chunk, loaded with the first answer. Nothing of the view is fetched or built until Patterns is shown |
| Rows | 24 px exact (`size.log-row`, never measured), virtualised: the badge slot (40 px), the count (72 px, end-aligned, `en-GB` grouping, tabular figures, the hidden " lines."), the sparkline (96 × 16 px inline SVG, aria-hidden: a 1 px `accent` line through the bin centres at `y = 15 − round(14 × c / cmax)` over its area at `opacity.tag`; an all-0 row draws a `hairline` base; in forced colours `CanvasText`, no area; it never animates) and the template in `--font-mono` on one line with an ellipsis, each `<_>` in `text-muted`, as text nodes; the full template is the row's tooltip. Hover is `surface-hover` with 4 px corners; a row has no press action |
| NEW | 11 px semibold, 16 px high, 4 px inline padding, 3 px corners on the `accent` tint, with the hidden ", absent from the baseline."; in forced colours a 1 px `CanvasText` border. The word, not the colour, is the mark (VIZ-067). An `unverified` row has no badge, and with an empty baseline no row has one |
| Sort | Care: NEW first, then the count descending, then the template in code units (`unverified` sorts as seen); Count: the count descending, then the template; A–Z: `Intl.Collator('en-GB')`, then code units. Session state of the stream, never saved: a remount is Care (AUD-010) |
| Summary | A 24 px line in `font.size.xs` `text-muted`: "3 patterns · 1 new · baseline 7 days earlier", then "· top 1,000 patterns" when the list hit the cap and "· 2 not checked" when `pattern_coverage.unverified` is above 0; "No lines in the baseline window; NEW is not shown" and "No patterns in this time range" stand alone. The polite announcer says "3 patterns, 1 new" once per answer |
| States | Loading: "Loading patterns…" and an empty list with `aria-busy`; a rejection: "Could not load patterns." and **Retry**; an abort is not an error |
| Keys | The list is a region "Log patterns", a tab stop, holding a `list`; rows are `listitem`s with `tabIndex=-1`, `aria-posinset`, `aria-setsize` and the name "NEW, absent from the baseline. 1,832 lines. ‹template›". Enter on the region focuses the first visible row; ↑ and ↓ move by one row. The row last focused is the list's active pattern, a roving tab stop: after a sort or a new answer it is the one row with tabindex 0 (the first row when its pattern is gone) and is scrolled into view, while focus stays on the select that changed it, so Tab back into the list lands on it; the region is the tab stop until a row is active, or while the active row is outside the viewport (an overscan row may be mounted off-screen, so its laid-out box is read against the scroll offset) |
| Notice and badge | While Patterns is shown, Explore's notice (`LogLinesCard`) and the board panel's header badge (`PanelFrame`) read `patternsCompleteness(entry)`: the answer's completeness (its `truncated` includes the 1 000 cap, its warnings "NEW not verified for n patterns") with the note "NEW compares templates with the baseline window; n not checked" when the diff ran. While the answer loads, after an error and for the `pipeline` answer there is no notice and no badge; Lines shows the pager's again |

### Patterns of loaded lines (#377)

A `pipeline` answer shows `PatternList`'s loaded body (T26-041, T26-043, T26-044, T26-047,
T26-049, T26-052). Everything below is in the lazy `PatternList` chunk (`logs/templates.ts`,
`logs/patternIndex.ts`, `logs/loadedPatterns.ts`); the main chunk only gains
`LogBuffer.heldPage`, `PatternCache.loaded` and `patternsRequest`.

| Part | Behaviour |
|---|---|
| Templates | `templateOf(line)` and `fragmentOf(template)` (`logs/templates.ts`) are byte for byte the server's `TemplateOf` and `FragmentOf` (`server/internal/pulsusdb/logs/templates.go`): the first 1 024 UTF-8 bytes cut at a code point, at most 64 tokens split on ASCII white space, the wrapper runs `( [ { < " '` and `) ] } > " ' , ; : .` kept, `key=value` and `key:value` keep the key, a core or value with an ASCII digit or over 64 bytes becomes `<_>`, the result cut at 512 bytes. One pass over UTF-16 code units counting UTF-8 bytes (a lone surrogate counts 3, as U+FFFD; `cutBytes`); no regex and no `TextEncoder`. Both sides read `wire/fixtures/json/log-templates.json`. `unit:log-templates` reports the mean time per 200-byte line (T26 §7: at most 2 µs on machine (b)) |
| Ownership | `LoadedPatterns` is made once per pager, the first time Patterns shows that pager's `pipeline` answer: `useLoadedPatterns` calls `pager.patterns.loaded(make)`, which keeps it until the pager's `dispose()` (a new run) disposes it (`peekLoaded()` reads it without making it). Lines, another baseline and a remount over the same pager keep it |
| Index | `PatternIndex` keeps, per held page k, `{fingerprint, count, codes: Uint32Array(count), scanned, otherRows}`: each row's code is `id × 64 + bin`, 4 bytes a row (`heldBytes`), so an evicted page is subtracted without its lines and a re-fetched page (same fingerprint) is added again. `LogBuffer.heldPage(i)` (with `heldPageCount`) hands over the held page object itself, no copy. `prune(buffer)` subtracts every recorded page that is no longer held at its index with its fingerprint and count; `LoadedPatterns` calls it on every pager change, so evicted pages are dropped while Lines is shown |
| Slots and Other | At most `PATTERN_MAX` 10 000 templates; a slot's `total` is the count of its held rows. At 0 the slot is freed: its key and bins dropped, the template reported by `takeFreed()` (its statuses are then forgotten, and it is checked again if it comes back), the id pushed on a free list and reused last in, first out. A row whose template finds no slot is **Other** (`id = 10 000`), counted in `other` and the footer "1,234 lines in other patterns". After a slot is freed, the held pages with Other rows are rescanned in page order before new rows, so Other templates take the freed slots |
| Bins | `binOf(tsNs, window)` = ⌊(ms − from) × 60 / (to − from)⌋ clamped to 0…59 over the pager's window; each slot has a live `Uint32Array(60)`, the row's sparkline (`sparkPath` takes any `ArrayLike<number>`, the `Spark` memo keys on the bins and the index version) |
| Slices | `useLoadedPatterns` steps the index as dedupe does (T26-022): in the layout effect, then `setTimeout(0)` tasks of at most `SLICE_MS` 4 ms and `STEP_ROWS` 4 096 rows, publishing at most every `PUBLISH_MS` 100 ms (the first slice and the end at once), again on every pager change. Rescanned rows count against the slice. Scans run only while Patterns is shown; returning resumes from the records |
| Status calls | One clock per pager (T26-044): a call is sent for the shown baseline when the scan is complete, no status call of the pager is in flight (any baseline) and the last send was at least `STATUS_GAP_MS` 2 000 ms ago (else one timer for the rest); the batch is the first `STATUS_BATCH` 200 templates without a status in Care order (no status yet, so by count). The body is the server source's (`patternsRequest(pager.input, baseline, templates)`: query, window, vars, filters, timeout) plus `templates`, bounded by `withTimeout`. A `statuses` answer of the batch's length records each template's status (one freed since the send is dropped); `baselineEmpty` makes every present and later template `seen` and ends the calls. Another baseline chosen while a call flies waits for it; the answer is kept under its own baseline |
| Failure | Another `kind`, another length, or a rejection is that baseline's `error`: the strip `[data-pattern-status]` (`role="alert"`, 24 px, `font.size.xs`) says "Could not check the baseline." with **Retry**, no row shows NEW for that baseline, and the batch is not recorded. The baseline is `failed` (`BaselineStatuses.failed`, apart from the scheduler's phase) until an answer is accepted: Retry clears the error and sends the batch again under the 2 s rule, and while it waits for its gap or is in flight the strip says "Checking the baseline…" (`role="status"`) and the badges stay hidden; a retry that fails again brings the error back. When no held template is left without a status (the failed batch's lines were evicted), Retry settles at once with no request: every status left came from an accepted answer, so the badges show again. An abort (the pager's dispose) changes nothing |
| Summary | "7 patterns · 1 new · baseline 7 days earlier · from 14 loaded lines", then "· n not checked" (`unverified` statuses) and "· Checking the baseline…" last while templates have no status (also while scanning). No rows once scanned: "No patterns in this time range"; an empty baseline: its own sentence. No "top 1,000 patterns": the list is not the route's. The list is `aria-busy` while it scans; the announcer says "7 patterns, 1 new" once per settle (scan done, nothing pending) |
| Late fade | Per row, `sawPending` (a ref set in a layout effect after a render without a status for the shown baseline, cleared after the render in which the status arrives and by another baseline). A `Badge` reads it once at mount (`useState`) and keeps `data-late` for its life, so a re-sort (Care moves a NEW row to the top) never cuts the fade; a row mounted with its status known, or a badge back after Retry, never fades. `.badge[data-late]` fades in over `motion.fast` (opacity) under `data-motion='full'` only |
| Notice and badge | None for the loaded source (T26-049): `patternsCompleteness` stays null for `pipeline` |
| Memory | 4 bytes per held row plus at most 10 000 × (60 × 4 bytes + the template); the index holds no line text |

### Tokens

`design/tokens.toml` holds `level-critical`, `level-error`, `level-warn`, `level-info`,
`level-debug`, `level-trace` and `level-unknown` in both themes: each is the hue of VL-002 Table
8-1a in that theme (`critical` shares `error`'s and is told apart by its glyph and name), never a
state colour (VL-003); and `size.log-row` (24, was 20), `size.log-tag` (16), `size.log-sentinel` (40)
and `size.log-level-bar` (3, no longer drawn since the tag replaced the bar); `size.log-tree-row`
(20) and `size.log-tree-indent` (16) for the line tree (#369); `size.log-minimap` (24),
`size.log-minimap-track` (12) and `size.log-minimap-box-min` (4) (#368); `size.log-scrollbar` (12)
and `size.log-scrollbar-thumb-min` (24) for the scrollbar (#379), whose look is every scroll bar's (`size.scroll-bar*`).

## The harness and its gates

`/t/:tenant/dev/log-stream` (development and stub builds only) mounts `LogStream` over
`createSynthLogApi` (`src/dev/logSynth.ts`), which answers exactly as the BFF's pager does for the
same data, `limit` and direction (whole groups, a split group continued by `(ts, skip)`, one
nanosecond past a group), without JSON; the shared fixture `wire/fixtures/json/logql-paging.json`
is passed by both (`unit:log-synth`, `TestPagingFixture`). A test sets
`window.__logStreamBenchConfig` (`total`, `prefillTo`, `capEntries`, `latencyMs`, `wrap`,
`lineLength`, `wrapEstimate`, `page`, `errors`, `minimap`, `prettify`, `repeat`, `dedupe`,
`filter`, `context`, `jsonWide`, `chain`) before the page loads; `page: 'log-patterns'` (#376) starts in Show ›
Patterns over `src/dev/logPatternsFixture.ts` (8 patterns: 2 NEW, 1 unverified, a 180-character
template, a late spike; "· 1 not checked"), answered by a harness `queryPatterns` for any baseline;
`page: 'log-patterns-loaded'` (#377) starts in Lines over `loadedLine(i)` (`op‹word› handled request
‹i› in ‹i mod 97›ms`, 240 templates), and its `queryPatterns` answers `pipeline` without
`templates`, else the statuses (NEW for the words 200–239), pushing each call's `performance.now()`
and size to `window.__patternStatusCalls`;
`page: 'log-json'` (#369) generates JSON, logfmt and plain lines in turn
(`src/dev/logJsonLines.ts`) in place of the padded synth lines, and with `jsonWide: true` (#379)
every tenth entry from 3 is one object of 150 keys of 120 characters (`jsonWideLine`: its wrapped
line passes 100 lines and its open tree scrolls inside its row); `chain: true` (#379) puts the
stream in a 400 px box over 2 000 px of filler, so the page scrolls; `page: 'log-dedupe'` (#372) runs of
equal lines of several levels (`src/dev/logDedupeLines.ts`, a 26-entry cycle); `repeat: n` (#372)
repeats each synth line and its level n times; `dedupe` starts with that mode; `filter` and
`context` (#729) start with that Filter lines text and Context lines (`LogStream`'s
`initialFilter`; Context needs text, and both stay the list's own state afterwards); `prettify: true`
(#370) starts with Prettify JSON on; `minimap: false` starts without the minimap column (the scrollbar column instead); `errors` sets the levels: `synth` (default, entry `i` has level `i % 7`), `band`
(errors every second entry in 700 000–720 000 and at 25 000 + k × 50 000, info otherwise) or
`bands` (the golden page's bands). `?page=log-minimap` is the golden page: 10 000 lines, all held,
banded errors, scrolled to row 5 000; `?page=log-scrollbar` (#379) the same 10 000 lines with the
minimap off, at row 5 000; the default holds 10⁶ of 2 × 10⁶ entries with
50 ms page latency after the prefill. The stream is rendered once the prefill is done, when the
page sets `data-prefilled="true"` and exposes `window.__logStreamBench` (`scrollToOrd`, `loadTail`,
`state()`, `topRow()`, `showControl(on)` and, from #379, `position()` (the shown list's
`{index, offset, ord}`), `scrollBy(dy)` (at once), `markFrames()` and `frames()`: the shown list's
`FrameSample`s since the mark, each with `jump`, the screen-y change of the previous frame's top
row plus `moved` (0 when nothing moved but what was meant; null when that row is unmounted), and
(#380) `scriptMs`, the frame's script from its start to the sample: the input, the layout and the
pool update).
"At rest" in the specs is no change of a list's `data-log-index` or `data-log-offset` for 300 ms
(`e2e/logStreamBench.ts`).

- `unit:log-viewport` (`logs/viewport.test.ts`, #379): moves over fixed and variable rows with the
  end clamp, `layoutRows`, O(1) moves at 10⁶ rows, the row-fraction round trip, `shiftForEviction`,
  `Momentum` (310 ± 1 px after 1 s from 1 px/ms, 318 ± 1 px in all) and the wheel's px.
- `unit:log-scroll-input` (`logs/LogStream.scroll.test.tsx`, #379; jsdom, 10⁶ rows, 800 × 240, fake
  frames and clock, minimap off): the per-frame wheel sum, `preventDefault` only when moving or
  within the latch, `ctrlKey` and `deltaX` left alone, glides and reduced motion, the clamp at both
  ends with one clamped frame and none after (a head page then keeps the top ordinal), touch and pen
  drags with momentum stopped by a press or a key, nested routing (wheel and drag), the keys from
  the viewport and a row in full and reduced motion, and the scrollbar. `unit:log-stream` adds no
  `scrollTop` write on the list (wheel, keys, `scrollToOrd`, wrap, a filter) with all 300 000 matches
  listed, and anchoring: a row measured taller above the top moves nothing, below it the rows under
  it move, and the top row's ordinal and offset survive a head eviction; momentum carries past the
  old end on a tail page.
- `e2e:log-stream` (`e2e/log-stream.spec.ts`, Chromium only by owner policy; Firefox and WebKit are
  #462): the top row keeps its ordinal and offset across far-end eviction with fixed and wrapped
  rows and the viewport's `scrollTop` stays 0; End reaches the last of 10⁶ held rows with no retry;
  wrapping keeps the top row; End reaches the last of 30 000 wrapped rows (each at most 100 lines,
  2 400 px) and the list is still for 2 s; at a pinned 1 440 × 900 viewport every mounted line of
  40 000 characters wraps past 100 lines, its row is at most 2 400 px and the line scrolls inside it.
- `e2e:log-fling` (`e2e/log-fling.spec.ts`, Chromium only, #462): four CDP mouse-wheel flings of
  30 000 px at 6 000 px/s from ordinals 199 000, 399 000, 599 000 and 799 000 travel 29 400–30 600 px
  with no stall (a frame whose input could not move a list that could); a drag of the thumb, then
  of the minimap strip, from the first row to the last in 3 s shows row 1 000 000 and "End of
  results"; a long line and an open tree (`jsonWide`) take the wheel until their bottom, then the
  list does; Page Down, End and Home from a clicked row move the list and leave focus on a row in
  view; a wheel at the end of a board's Errors panel scrolls the board, and on the `chain` page a
  wheel over a nested line at its bottom scrolls the page; a touch drag follows the finger (each
  frame's move within 1 px of its input, no jump over 1 px, 3 000 ± 1 px in all, still for 2 s) and
  a fast one flings on for at least 500 ms; 80 wheels over rows estimated 24 px and measured up to
  2 400 px move no top row by more than 1 px in any frame, with no stall.
- `e2e:log-filter` (`e2e/log-stream.spec.ts`, Chromium only from #379): over 10⁶ held lines a filter narrows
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
- `e2e:log-minimap` (`e2e/log-stream.spec.ts`, Chromium only from #379): over 10⁶ held lines (`errors:
  'band'`) the column is 24 px and the track 12 px with 3 px corners; a drag from the box to the
  band at 71 % puts the top row in ordinals 700 000–720 000 with the longest frame gap under 250 ms
  (recorded with the redraw time as annotations); Next error from row 680 000 puts 699 999 at the top
  and announces "Error 15 of 10,020 loaded lines, …" with focus kept; Display › Minimap removes the
  column.
- `e2e:log-json` (`e2e/log-json.spec.ts`, every browser): a board Logs panel over the fake's
  `logs-json-1h` (a JSON line, `[]`, a logfmt line and a plain line): the disclosure on the JSON and
  logfmt rows only, a press opens the tree and not the Inspector, the open row is `24 + 20 × 4 + 4`
  px and the next row starts under it, and → ← Esc from the row into the tree and back. Prettify
  (#370): a panel saved with `prettify: true` and `minimap: false` starts printed (row 0 is 12 lines,
  288 px) without the minimap; on another panel Display › Prettify JSON, with the keyboard, prints
  it, an open tree adds `20 × 4 + 4` px, and the saved board is unchanged. `unit:log-json`
  (`structured.test.ts`, `logBuffer.test.ts`) and `unit:log-stream-json` (`LogStream.json.test.tsx`,
  `expand.test.ts`, `estimates.test.ts`) cover the reader, the printer and its count, the tree rows
  and paging, the cache, the open state, the estimate and the list in jsdom.
- `golden:log-stream` (`e2e/golden-log-stream.spec.ts`, Chromium only): the harness page `log-json`
  with an open JSON tree (one container open) and an open logfmt row, dark, light and forced
  colours (`e2e/__screenshots__/golden-log-stream.spec.ts/log-json-<theme>.png`), and (#368) the
  page `log-minimap` (`?page=log-minimap`: banded errors, the box mid-way) in the same three
  (`log-minimap-<theme>.png`), and (#370) `log-json` with Prettify JSON on and the first row open
  (`log-json-pretty-<theme>.png`), and (#372) `log-dedupe` under Exact, the derived list with its
  `×n` badges (`log-dedupe-<theme>.png`), and (#729) `log-context`: the page `log-dedupe` with
  Filter lines `declined` and Context 2 (config `filter`, `context`), the derived list with the
  hits 4–5 and 30–31 and their accent bars, the muted context rows around them and the 29 px gap
  rows at 2 ("2 lines skipped") and 28 ("20 lines skipped") with their hairline rules
  (`log-context-<theme>.png`; T26-023, T26-024), and (#376) `log-patterns`: the patterns list of
  the harness page `log-patterns` with its summary line, NEW badges, counts, sparklines and the
  long template cut with an ellipsis, 1100 × 560, with animations off
  (`log-patterns-<theme>.png`; T26-045 to T26-047, T26-049), and (#379) `log-scrollbar`: the
  harness page `?page=log-scrollbar`, the scrollbar column with its thumb mid-way
  (`log-scrollbar-<theme>.png`; T26-065). The earlier pages' baselines are unchanged by #379.
- `unit:log-patterns-view` (`logs/patterns.test.ts`, `logs/patternCache.test.ts`,
  `logs/LogStream.patterns.test.tsx`, `data/decodePatterns.test.ts`, `api/HttpApiPatterns.test.ts`,
  the stub's patterns in `api/StubApi.test.ts`, `pages/explore/logs/LogLinesCard.test.tsx`, BL34–BL36
  in `pages/board/BoardLogPanels.test.tsx` and LP24 in `pages/explore/LogsPage.test.tsx`): the sort
  orders, the sparkline path, the summary, the decoder, the request body, one call per pager and
  baseline, the rows, the states, the announcement, the keys, Lines keeping its top row, motion
  only under full motion, the notice and the badge following Patterns, full screen keeping the
  cache and the saved and URL forms.
- `e2e:log-patterns` (`e2e/log-patterns.spec.ts`, Chromium, needs the BFF): a board Logs panel of
  `{app="checkout"}` over 2026-11-19 12:00–13:00 against the fake (`logs-checkout-range` and the
  `logs-patterns-*` transcripts). Show › Patterns from the keyboard sends one body with baseline
  `7d`; the timeout template is NEW with "1,832 lines" and its sparkline sits at the base for bins
  0–21; GET and user show no badge; Lines and back sends nothing; Baseline › Previous window sends a
  second body and the timeout template stays NEW; a board saved with `mode: patterns` and
  `patternBaseline: prev` opens in Patterns and asks for `prev` first. From #377, `pipeline`: a board
  panel of `{app="checkout"} |= "payments"` (`logs-checkout-pipeline-range`, two timeout lines)
  sends the plain body, then the body with `templates: ['timeout calling payments after <_>']`
  (answered by `logs-patterns-baseline-7d` and `logs-patterns-count-pipeline`); that row is NEW and
  the summary is "1 pattern · 1 new · baseline 7 days earlier · from 2 loaded lines". And
  `loaded 10⁶` (no BFF): the harness page `log-patterns-loaded` with 10⁶ held lines; Show ›
  Patterns from the keyboard scans with the longest frame gap under 250 ms (recorded with the scan
  time), the summary reads "240 patterns · 40 new · baseline 7 days earlier · from 1,000,000 loaded
  lines", the status calls are `[200, 40]` at least 2 s apart, and scrolling the region shows NEW
  on rows 1 and 40 and none on 41 and 240.
- `unit:log-templates` (`logs/templates.test.ts`; the Go half is `templates_test.go`): the shared
  fixture's 21 cases and fragments, the Go caps (64 tokens; a 512-byte cut inside a code point
  keeps 511 bytes), `cutBytes`, and the mean time per 200-byte line (reported).
- `unit:log-pattern-index` (`logs/patternIndex.test.ts`): fixture P's seven lines in two pages:
  totals and bins, the bin clamp, an appended page scanned once, eviction and re-fetch (by `step`
  and by `prune`), `PATTERN_MAX` 3 and Other, slot reuse with the Other rescan and `takeFreed`, and
  the slices.
- `unit:log-patterns-view` also covers (#377) `LoadedPatterns` (`logs/loadedPatterns.test.ts`, fake
  timers: the batch order, the scan settling first, one call in flight, a baseline switch, statuses
  and an empty baseline, the three failures and Retry, new pages, a freed template asked again,
  dispose), `loadedSummaryText` and `otherText`, and in `LogStream.patterns.test.tsx` the source
  built when shown, the loaded rows and their first body, the late badge across a re-sort and a
  baseline, a badge mounted with its status, the failed check and Retry, the Other footer and the
  announcement.
- `e2e:log-context` (`e2e/log-context.spec.ts`, Chromium): a board Logs panel over the fake's 40
  lines (`e2e/transcripts/logs-context-1h.json`, `{app="context"}`, hits at ordinals 3, 20, 25 and
  37). The Context items are disabled until the filter has text; Filter lines `timeout` with
  Context 5 shows the runs 0–8, 15–30 and 32–39, the hits marked, the 29 px gap rows at 15 ("6
  lines skipped") and 32 ("1 line skipped"), context rows muted and the count "4 of 40"; Esc in the
  field clears the filter and the context. `unit:log-context` (`context.test.ts`) covers the runs,
  merging, clipping, gaps, hits and dedupe over them; `unit:log-stream-dedupe`
  (`LogStream.dedupe.test.tsx`) the menu section, the marks, the 29 px gap, clearing and (#729)
  `initialFilter`.
- `e2e:log-dedupe` (`e2e/log-dedupe.spec.ts`, every browser): 10⁶ held lines, each repeated four
  times; Display › Dedupe › Signature from the keyboard scans, then shows "750,000
  duplicate lines hidden" (no cap note: from #379 all 250 000 rows are listed), announces "250,000 rows for 1,000,000
  loaded lines", the rows are every fourth ordinal with `×4` and "4 similar lines", and the longest
  frame gap while it scans (from the first frame that shows the derived list) stays under 250 ms
  (recorded with the scan time), and the list is `aria-busy` until it is done; Off shows the
  unfiltered list again. `unit:log-dedupe` (`dedupe.test.ts`) and `unit:log-stream-dedupe`
  (`LogStream.dedupe.test.tsx`, `minimap.test.ts`) cover `sameLine`, fixture K, the incremental
  index, the badge, the notes, the menu section, the minimap counts and the Inspector target.
- `bench:log-scroll` (`e2e/perf-log-scroll.spec.ts`, Chromium): see
  [Build, test and CI](../development/build-and-ci.md#end-to-end-tests). From #370 a second test
  flings the same 30 000 px over 10⁶ held `log-json` lines with the minimap and Prettify JSON on
  (every third row printed and measured), with the same always checks and lab criteria
  (`test-results/bench-log-scroll-pretty.json`). From #379 the list moves itself, so its wheels are
  main-thread `MOUSE_WHEEL` events: the presentation samples are the `EventLatency` of
  `LIST_INPUT_TYPES` (`MOUSE_WHEEL` and the scroll updates), and **input to rAF** (labelled "proxy:
  no raster or present": from each applied wheel event's `timeStamp` to the start of the frame
  that applied it, from `frames()`) is always reported beside it. The always check needs ≥ 50
  presentation samples, else ≥ 50 input-to-rAF samples, and records the source; without
  presentation samples PRF-003 and PRF-004 are a warning ("no presentation samples") and fail as
  unverified under `LOG_BENCH_GATE=enforce`.
  From #380 (T26-069) its **sweep** flings from 1 000 rows before ordinals 200 000, 400 000,
  600 000 and 800 000 (the old slice ends) and drags the scrollbar thumb from the first row to the
  last in 3 s, counting **stalls** (a frame during input in which the list could move but does not;
  always 0) and reporting each loop frame's script time (T26-069's 4 ms) as `sweep.scriptMsP95`.

## Limits

- The list has no native vertical scrolling (#379): middle-button autoscroll does not move it, and
  find in page finds only the mounted rows (about two viewports' worth); Filter lines searches every
  held line.
- A re-fetched page that changed is never spliced in: the stream shows the drift notice and Run
  again (Q-B2).
- Over 5 000 entries at one nanosecond the BFF can repeat or skip entries at a page boundary (#65).
- A wrapped line longer than 100 lines scrolls inside its row; keyboard users read such a line with
  wrap off.
- The line tree reads whole-line JSON and logfmt only: no JSON after a prefix, no links from values
  (to traces or entities) and no copy or filter from a node; a line over 65 536 units or deeper than
  64 stays plain, and so is not prettified. No live tail (M-UI2); no GPU text (#69).
- A printed JSON line shows at most 100 lines and scrolls inside its row beyond; a prettified row
  is measured, so with Prettify JSON on a fling mounts measured rows as wrap does.
- Dedupe folds consecutive rows of the held lines only: equal lines with other lines between them
  stay apart, a folded group cannot be expanded (turn dedupe off to see its rows), and at most
  10⁶ shown rows are listed.
- Patterns of the server source are the route's list (at most 1 000 templates, at most 10 NEW
  candidates proved by a count; the rest are "not checked"), keyed by template alone; a row has no
  filter or exclude action yet and the baseline is one of three fixed windows. Sort is not saved
  and not in the URL.
- Patterns of a query with a pipeline (#377) are the held lines' only (at most 10⁶), not the whole
  time range, with at most 10 000 templates (the rest count in Other); a browser template that
  differs from the server's reads as absent and is then checked or "not checked". Status calls go
  at most one per 2 s per pager, 200 templates each, so 10 000 templates take at least 100 s to
  check.
- Context lines are the held lines around a match only: context is counted in rows, not time, and
  is not fetched from the server around a row of the same stream; a hit near an evicted page shows
  only the held rows around it. At most 10⁶ shown rows are listed.
- The minimap maps the held lines only (at most 10⁶), not the query's whole time range; a jump to a
  row whose page was let go loads it again as scrolling does. While Filter lines narrows the list it
  maps the listed matches (at most 10⁶).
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
T26-008: the line tree; T26-009 to T26-011: Prettify JSON and the saved options), part L2
(T26-020 to T26-022, T26-024 to T26-027: the shown list, dedupe and its saved option; T26-020,
T26-023, T26-024, T26-026: context lines), part L3 (T26-040, T26-041, T26-045 to T26-051: the
patterns view, its source and its saved options; T26-043, T26-044, T26-047, T26-049, T26-052: the
patterns of loaded lines), part L4 (T26-060 to T26-068: the list's own position, layout,
wheel, touch, keys, the scrollbar, ends and anchoring; #379), [04 Surfaces](../../designs/product/04-surfaces.md) (SRF-034 staged, SRF-036, SRF-037),
[01a Audiences](../../designs/product/01a-audiences-and-perspectives.md) (AUD-010),
[02 Information architecture](../../designs/product/02-information-architecture.md) (IA-022),
[08 Visual language](../../designs/product/08-visual-language.md) (VL-016).
