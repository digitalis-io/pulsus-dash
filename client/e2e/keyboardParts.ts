/**
 * The parts of the `e2e:a11y-rooms` keyboard script (#130): seven independent tests (K1–K7),
 * each writing the controls it collected and operated and the states it visited to one JSON file.
 * The coverage rule (IA-015) holds over the union of their files (`scripts/keyboard-coverage.ts`), so
 * a part can run in any CI shard. No imports: the spec, the checker scripts and the reporter share
 * it.
 */
export const KEYBOARD_PARTS = ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7'] as const;
export type KeyboardPart = (typeof KEYBOARD_PARTS)[number];

/**
 * The parts in the single test's loop order (before #130 split it): L1–L22, L23 L34 L35 and L24 on
 * two b-1 panels, L24 on the other two b-1 panels, L24 b-3 b-2, L25–L26, L27, L28–L33. K7 is the
 * second half of K4 (plan §3.5's split of `kbd-c`); K6 is the second half of K3, split inside L24
 * b-1 when K3 neared its 30-minute timeout.
 */
export const SINGLE_TEST_ORDER: readonly KeyboardPart[] = [
  'K1',
  'K3',
  'K6',
  'K4',
  'K7',
  'K2',
  'K5',
];

/** The tag every part carries; `@kbd-a`, `@kbd-b` and `@kbd-c` pick the keyboard shards' parts. */
export const KEYBOARD_TAG = '@kbd';

/** `K3 board list…` → 'K3'; anything else → undefined. */
export function partOfTitle(title: string): KeyboardPart | undefined {
  const m = /^(K[1-7]) /.exec(title);
  return m === null ? undefined : (m[1] as KeyboardPart);
}

/** The states every full run must visit (the route patterns, `not-found` and `session-error`). */
export const REQUIRED_STATES: readonly string[] = [
  '/t/:tenant/boards',
  '/t/:tenant/board/:uid',
  '/t/:tenant/explore/metrics',
  '/t/:tenant/explore/logs',
  '/t/:tenant/admin',
  '/t/:tenant/dev/gallery',
  '/signed-out',
  'not-found',
  'session-error',
];

const BOARD = '/t/:tenant/board/:uid + none ›';
const onBoard = (k: string): string => `/t/:tenant/board/:uid + ${k}`;

/**
 * Keys a part's drains treat as done because an earlier part (`SINGLE_TEST_ORDER`) operates them,
 * as the single test's drains did. Never added to the part's `operated`; the coverage checker
 * fails a key no earlier part operated (`keyboard-skip-unbacked`) or the part did not collect
 * (`keyboard-skip-unused`). The comments below predate the split of K3 into K3 and K6: "K3" in
 * them means K3 or K6, since b-1's Errors and Request latency tools moved to K6.
 */
export const DRAIN_SKIP: Readonly<Record<KeyboardPart, readonly string[]>> = {
  K1: [],
  K3: [],
  // K3's second half (L24 b-1's Errors and Request latency, and the b-1 View drain).
  K6: [
    // The redundant-drain rule (#130 plan 7 §3.1), as for K7: every key K6 operated that K3 also
    // operated, in one run on each of chromium, firefox and webkit (K6 alone took 26 min on
    // firefox, mostly in drains of b-1 controls K3 operates). Operated by K3.
    onBoard('dialog "Discard unsaved changes?" › button "Discard changes"'),
    onBoard('dialog "Discard unsaved changes?" › button "Keep editing"'),
    onBoard('dialog "Edit panel" › button "Above the value Worse when"'),
    onBoard('dialog "Edit panel" › button "Add expression"'),
    onBoard('dialog "Edit panel" › button "Add query"'),
    onBoard('dialog "Edit panel" › button "Add threshold"'),
    onBoard('dialog "Edit panel" › button "Auto Unit"'),
    onBoard('dialog "Edit panel" › button "Degraded State"'),
    onBoard('dialog "Edit panel" › button "Done"'),
    onBoard('dialog "Edit panel" › button "Failing State"'),
    onBoard('dialog "Edit panel" › button "Legend table"'),
    onBoard('dialog "Edit panel" › button "Line Visualisation"'),
    onBoard('dialog "Edit panel" › button "Move A down"'),
    onBoard('dialog "Edit panel" › button "Move B down"'),
    onBoard('dialog "Edit panel" › button "Move B up"'),
    onBoard('dialog "Edit panel" › button "PromQL Query language"'),
    onBoard('dialog "Edit panel" › button "Remove A"'),
    onBoard('dialog "Edit panel" › button "Remove B"'),
    onBoard('dialog "Edit panel" › button "Remove panel"'),
    onBoard('dialog "Edit panel" › button "Remove threshold 1"'),
    onBoard('dialog "Edit panel" › button "Remove threshold 2"'),
    onBoard('dialog "Edit panel" › button "Run query"'),
    onBoard('dialog "Edit panel" › button "Stat Visualisation"'),
    onBoard('dialog "Edit panel" › button "Table Legend"'),
    onBoard('dialog "Edit panel" › button "Watch State"'),
    onBoard('dialog "Edit panel" › button "stub_metric{series="0"} 85.4"'),
    onBoard('dialog "Edit panel" › button "stub_metric{series="1"} 114"'),
    onBoard('dialog "Edit panel" › button "stub_metric{series="2"} 93.3"'),
    onBoard('dialog "Edit panel" › checkbox "Wrap lines"'),
    onBoard('dialog "Edit panel" › combobox "Metric"'),
    onBoard('dialog "Edit panel" › radio "Instant"'),
    onBoard('dialog "Edit panel" › radio "Newest first"'),
    onBoard('dialog "Edit panel" › radio "Oldest first"'),
    onBoard('dialog "Edit panel" › radio "Range"'),
    onBoard('dialog "Edit panel" › slider "Crosshair: Request rate"'),
    onBoard('dialog "Edit panel" › textbox "Label"'),
    onBoard('dialog "Edit panel" › textbox "Label" #2'),
    onBoard('dialog "Edit panel" › textbox "Legend name A"'),
    onBoard('dialog "Edit panel" › textbox "Legend name"'),
    onBoard('dialog "Edit panel" › textbox "Title"'),
    onBoard('dialog "Edit panel" › textbox "Value"'),
    onBoard('dialog "Edit panel" › textbox "Value" #2'),
    onBoard('dialog "Error ratio" › button "Close"'),
    onBoard('dialog "Errors (copy)" › button "Close"'),
    onBoard('dialog "Errors (copy)" › checkbox "Wrap lines"'),
    onBoard('dialog "Errors (copy)" › radio "Newest first"'),
    onBoard('dialog "Errors (copy)" › radio "Oldest first"'),
    onBoard('dialog "Errors" › button "Close"'),
    onBoard('dialog "Errors" › checkbox "Wrap lines"'),
    onBoard('dialog "Errors" › radio "Newest first"'),
    onBoard('dialog "Errors" › radio "Oldest first"'),
    onBoard('dialog "Legend" › option "Table"'),
    onBoard('dialog "Query language" › option "PromQL"'),
    onBoard('dialog "Request rate" › button "Close"'),
    onBoard('dialog "Request rate" › button "Last"'),
    onBoard('dialog "Request rate" › button "Max"'),
    onBoard('dialog "Request rate" › button "Mean"'),
    onBoard('dialog "Request rate" › button "Series"'),
    onBoard('dialog "Request rate" › button "stub_metric{series="0"}"'),
    onBoard('dialog "Request rate" › button "stub_metric{series="1"}"'),
    onBoard('dialog "Request rate" › button "stub_metric{series="2"}"'),
    onBoard('dialog "Request rate" › slider "Crosshair: Request rate"'),
    onBoard('dialog "State" › option "Degraded"'),
    onBoard('dialog "State" › option "Failing"'),
    onBoard('dialog "State" › option "Watch"'),
    onBoard('dialog "Unit" › option "Auto"'),
    onBoard('dialog "Visualisation" › option "Line"'),
    onBoard('dialog "Visualisation" › option "Stat"'),
    onBoard('dialog "Worse when" › option "Above the value"'),
    onBoard(
      'listbox "Suggestions" › option "http_request_duration_seconds_bucket histogram · HTTP request duration."',
    ),
    onBoard('menu "Panel menu: Error ratio" › menuitem "Copy query"'),
    onBoard('menu "Panel menu: Error ratio" › menuitem "Duplicate"'),
    onBoard('menu "Panel menu: Error ratio" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Error ratio" › menuitem "Open in Explore"'),
    onBoard('menu "Panel menu: Error ratio" › menuitem "Remove"'),
    onBoard('menu "Panel menu: Errors" › menuitem "Duplicate"'),
    onBoard('menu "Panel menu: Errors" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Copy query"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Duplicate"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Open in Explore"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Remove"'),
    onBoard('none › button "Edit board"'),
    onBoard('none › button "Full screen: Error ratio"'),
    onBoard('none › button "Full screen: Errors (copy)"'),
    onBoard('none › button "Full screen: Errors"'),
    onBoard('none › button "Full screen: Request rate"'),
    onBoard('none › button "Inspect Error ratio"'),
    onBoard('none › button "Panel menu: Error ratio"'),
    onBoard('none › button "Panel menu: Errors"'),
    onBoard('none › button "Panel menu: Request rate"'),
    onBoard('none › checkbox "Wrap lines"'),
    onBoard('none › checkbox "Wrap lines" #2'),
    onBoard('none › link "Open in Explore: Error ratio"'),
    onBoard('none › link "Open in Explore: Request rate"'),
    onBoard('none › radio "Newest first"'),
    onBoard('none › radio "Newest first" #2'),
    onBoard('none › radio "Oldest first"'),
    onBoard('none › radio "Oldest first" #2'),
  ],
  // Its four b-1 `Open in Explore` skips were for L25–L26, which moved to K7 (#130 plan §3.5).
  K4: [
    // Drain failure after #67's L34 (in K3). Operated by K3.
    onBoard('dialog "Edge errors" › radio "Oldest first"'),
    onBoard('dialog "Edit panel" › radio "Oldest first"'),
    onBoard('none › button "Full screen: Edge errors (copy)"'),
    onBoard('none › radio "Oldest first"'),
    onBoard('none › radio "Oldest first" #2'),
  ],
  // K4's second half (plan §3.5).
  K7: [
    // Drain failure after #67's L34 (in K3): a radio group's second option is no tab stop.
    // Operated by K3.
    onBoard('none › radio "Oldest first"'),
    // Drain failure. Operated by K1 and K3.
    `${BOARD} link "Open in Explore: Request rate"`,
    // The redundant-drain rule (#130 plan 7 §3.1): every key K7 operated that K1, K3 or K4 also
    // operated, in each of runs 11 (chromium, firefox, webkit) and 12 (chromium, webkit); then one
    // clean-up, which removed 70 keys that K7 no longer collects on any engine.
    // Operated by K3.
    onBoard('dialog "Edit panel" › button "Legend table"'),
    onBoard('dialog "Edit panel" › button "Remove threshold 2"'),
    onBoard('dialog "Edit panel" › button "Watch State"'),
    onBoard('dialog "Edit panel" › button "stub_metric{series="0"} 85.4"'),
    onBoard('dialog "Edit panel" › button "stub_metric{series="1"} 114"'),
    onBoard('dialog "Edit panel" › button "stub_metric{series="2"} 93.3"'),
    onBoard('dialog "Edit panel" › slider "Crosshair: Request rate"'),
    onBoard('dialog "Edit panel" › textbox "Label" #2'),
    onBoard('dialog "Edit panel" › textbox "Value" #2'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Copy query"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Duplicate"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Open in Explore"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Remove"'),
    onBoard('none › button "Done"'),
    onBoard('none › button "Full screen: Error ratio"'),
    onBoard('none › button "Full screen: Errors"'),
    onBoard('none › button "Full screen: Request latency"'),
    onBoard('none › button "Full screen: Request rate"'),
    onBoard('none › button "Last"'),
    onBoard('none › button "Latency"'),
    onBoard('none › button "Max"'),
    onBoard('none › button "Mean"'),
    onBoard('none › button "Panel menu: Error ratio"'),
    onBoard('none › button "Panel menu: Errors"'),
    onBoard('none › button "Panel menu: Request latency"'),
    onBoard('none › button "Panel menu: Request rate"'),
    onBoard('none › button "Series"'),
    onBoard('none › button "stub_metric{series="0"}"'),
    onBoard('none › button "stub_metric{series="1"}"'),
    onBoard('none › button "stub_metric{series="2"}"'),
    onBoard('none › link "Open in Explore: Request latency"'),
    onBoard('none › slider "Crosshair: Request rate"'),
    // Operated by K4.
    onBoard('menu "Panel menu: Edge p99" › menuitem "Copy query"'),
    onBoard('menu "Panel menu: Edge p99" › menuitem "Duplicate"'),
    onBoard('menu "Panel menu: Edge p99" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Edge p99" › menuitem "Remove"'),
    onBoard('none › button "Full screen: Edge errors"'),
    onBoard('none › button "Full screen: Edge p99"'),
    onBoard('none › button "Full screen: Pods"'),
    onBoard('none › button "Panel menu: Edge errors"'),
    onBoard('none › button "Panel menu: Edge p99"'),
    onBoard('none › button "Panel menu: Pods"'),
    onBoard('none › button "Variable env: not set"'),
    onBoard('none › button "Variable region: not set"'),
    onBoard('none › link "Open in Explore: Edge errors"'),
    // Operated by K1 and K3.
    onBoard('none › link "Open in Explore: Error ratio"'),
    onBoard('none › link "Open in Explore: Errors"'),
    // Operated by K3 and K4.
    onBoard('dialog "Edit panel" › button "Above the value Worse when"'),
    onBoard('dialog "Edit panel" › button "Add threshold"'),
    onBoard('dialog "Edit panel" › button "Degraded State"'),
    onBoard('dialog "Edit panel" › button "Done"'),
    onBoard('dialog "Edit panel" › button "Line Visualisation"'),
    onBoard('dialog "Edit panel" › button "PromQL Query language"'),
    onBoard('dialog "Edit panel" › button "Remove panel"'),
    onBoard('dialog "Edit panel" › button "Remove threshold 1"'),
    onBoard('dialog "Edit panel" › button "Run query"'),
    onBoard('dialog "Edit panel" › button "Table Legend"'),
    onBoard('dialog "Edit panel" › combobox "Metric"'),
    onBoard('dialog "Edit panel" › textbox "Label"'),
    onBoard('dialog "Edit panel" › textbox "Title"'),
    onBoard('dialog "Edit panel" › textbox "Value"'),
    onBoard('dialog "Share board" › button "Copy link"'),
    onBoard('dialog "Share board" › checkbox "Keep relative"'),
    onBoard('none › button "Add panel"'),
    onBoard('none › button "Edit board"'),
    onBoard('none › button "Filter"'),
    onBoard('none › button "Share"'),
  ],
  K2: [
    // Drain failure after #67's L34 (in K3): a radio group's second option is no tab stop.
    // Operated by K3.
    onBoard('none › radio "Oldest first"'),
    // Drain failures.
    // Operated by K3 and K4 and K7.
    onBoard('none › button "Add panel"'),
    // Operated by K3 and K4 and K7.
    onBoard('none › button "Share"'),
    // Operated by K4 and K7.
    onBoard('none › button "Full screen: Edge p99"'),
    // The coverage-gap rule (#130 plan §3.1): every other key K2 operates that an earlier part
    // operates too, so K2's drains explore no more than L27's did in the single test.
    // Operated by K3.
    onBoard('none › button "Last" #2'),
    onBoard('none › button "Max" #2'),
    onBoard('none › button "Mean" #2'),
    onBoard('none › button "Series" #2'),
    // Operated by K7.
    onBoard('none › button "Add section"'),
    onBoard('none › button "Discard"'),
    onBoard('none › button "Move or resize: Edge errors"'),
    // The Variables dialog (#300) edits a copy that a replay does not hold: K7 opens it, and K5
    // operates it, scripted, in L30.
    onBoard('none › button "Variables"'),
    onBoard('none › button "Move or resize: Pods"'),
    onBoard('none › button "Save"'),
    onBoard('none › checkbox "Save current time range"'),
    onBoard('none › checkbox "Save refresh and time zone"'),
    // Operated by K3 and K4.
    onBoard('dialog "Discard unsaved changes?" › button "Discard changes"'),
    onBoard('dialog "Discard unsaved changes?" › button "Keep editing"'),
    // Operated by K3 and K7.
    onBoard('dialog "Edit panel" › button "Legend table"'),
    onBoard('dialog "Edit panel" › button "Logs Visualisation"'),
    onBoard('dialog "Edit panel" › button "Remove threshold 2"'),
    onBoard('dialog "Edit panel" › button "Stat Visualisation"'),
    onBoard('dialog "Edit panel" › button "Watch State"'),
    onBoard('dialog "Edit panel" › slider "Crosshair: Request rate"'),
    onBoard('dialog "Edit panel" › textbox "Label" #2'),
    onBoard('dialog "Edit panel" › textbox "Value" #2'),
    onBoard('dialog "Visualisation" › option "Logs"'),
    onBoard('dialog "Visualisation" › option "Stat"'),
    onBoard('menu "Panel menu: Errors" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Request latency" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Request rate" › menuitem "Edit panel"'),
    onBoard('none › button "Done"'),
    onBoard('none › button "Last"'),
    onBoard('none › button "Max"'),
    onBoard('none › button "Mean"'),
    onBoard('none › button "Panel menu: Errors"'),
    onBoard('none › button "Panel menu: Request latency"'),
    onBoard('none › button "Panel menu: Request rate"'),
    onBoard('none › button "Series"'),
    // Operated by K4 and K7.
    onBoard('dialog "Variable env" › button "Apply"'),
    onBoard('dialog "Variable env" › button "Clear"'),
    onBoard('dialog "Variable env" › textbox "Value"'),
    onBoard('dialog "Variable region" › button "Apply"'),
    onBoard('dialog "Variable region" › button "Clear"'),
    onBoard('dialog "Variable region" › textbox "Value"'),
    onBoard('menu "Panel menu: Edge errors" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Edge p99" › menuitem "Duplicate"'),
    onBoard('menu "Panel menu: Edge p99" › menuitem "Edit panel"'),
    onBoard('menu "Panel menu: Edge p99" › menuitem "Remove"'),
    onBoard('none › button "Full screen: Edge errors"'),
    onBoard('none › button "Full screen: Pods"'),
    onBoard('none › button "Panel menu: Edge errors"'),
    onBoard('none › button "Panel menu: Edge p99"'),
    onBoard('none › button "Panel menu: Pods"'),
    onBoard('none › link "Open in Explore: Edge errors"'),
    // Operated by K3 and K4 and K7.
    onBoard('dialog "Edit panel" › button "Above the value Worse when"'),
    onBoard('dialog "Edit panel" › button "Add threshold"'),
    onBoard('dialog "Edit panel" › button "Degraded State"'),
    onBoard('dialog "Edit panel" › button "Done"'),
    onBoard('dialog "Edit panel" › button "Heatmap Visualisation"'),
    onBoard('dialog "Edit panel" › button "Line Visualisation"'),
    onBoard('dialog "Edit panel" › button "LogQL Query language"'),
    onBoard('dialog "Edit panel" › button "PromQL Query language"'),
    onBoard('dialog "Edit panel" › button "Remove panel"'),
    onBoard('dialog "Edit panel" › button "Remove threshold 1"'),
    onBoard('dialog "Edit panel" › button "Run query"'),
    onBoard('dialog "Edit panel" › button "Table Legend"'),
    onBoard('dialog "Edit panel" › combobox "Metric"'),
    onBoard('dialog "Edit panel" › textbox "Label"'),
    onBoard('dialog "Edit panel" › textbox "Title"'),
    onBoard('dialog "Edit panel" › textbox "Value"'),
    onBoard('dialog "Legend" › option "Table"'),
    onBoard('dialog "Query language" › option "LogQL"'),
    onBoard('dialog "Query language" › option "PromQL"'),
    onBoard('dialog "Visualisation" › option "Heatmap"'),
    onBoard('dialog "Visualisation" › option "Line"'),
    onBoard('dialog "Worse when" › option "Above the value"'),
    onBoard(
      'listbox "Suggestions" › option "http_request_duration_seconds_bucket histogram · HTTP request duration."',
    ),
    onBoard('none › button "Edit board"'),
    onBoard('none › button "Filter"'),
  ],
  K5: [
    // Drain failure after #67's L34 (in K3): a radio group's second option is no tab stop.
    // Operated by K3.
    onBoard('none › radio "Oldest first"'),
    // Drain failures.
    // Operated by K3 and K4 and K7.
    onBoard('none › button "Share"'),
    // The coverage-gap rule (#130 plan §3.1), from a webkit run: every other key K5 operates that
    // an earlier part operates too, so K5's drains explore no more than L28–L33's did in the
    // single test.
    // Operated by K2.
    onBoard('none › button "Variable env: prod"'),
    onBoard('none › link "Open in Explore: Pods"'),
    // Operated by K7 (#300): the Variables dialog is operated, scripted, in L30.
    onBoard('none › button "Variables"'),
    // Operated by K7.
    onBoard('none › button "Add panel to Latency"'),
    onBoard('none › button "Add section"'),
    onBoard('none › button "Discard"'),
    onBoard('none › button "Move or resize: Error ratio"'),
    onBoard('none › button "Move or resize: Errors"'),
    onBoard('none › button "Move or resize: Request latency"'),
    onBoard('none › button "Move or resize: Request rate"'),
    onBoard('none › button "Remove section Latency"'),
    onBoard('none › button "Save"'),
    onBoard('none › checkbox "Save current time range"'),
    onBoard('none › checkbox "Save refresh and time zone"'),
    onBoard('none › textbox "Section 1 title"'),
    // Operated by K1 and K3.
    onBoard('none › link "Boards"'),
    onBoard('none › link "Open in Explore: Request rate"'),
    // Operated by K3 and K4.
    onBoard('dialog "Discard unsaved changes?" › button "Discard changes"'),
    onBoard('dialog "Discard unsaved changes?" › button "Keep editing"'),
    // Operated by K3 and K7.
    onBoard('none › button "Done"'),
    onBoard('none › button "Full screen: Error ratio"'),
    onBoard('none › button "Full screen: Errors"'),
    onBoard('none › button "Full screen: Request latency"'),
    onBoard('none › button "Full screen: Request rate"'),
    onBoard('none › button "Last"'),
    onBoard('none › button "Latency"'),
    onBoard('none › button "Max"'),
    onBoard('none › button "Mean"'),
    onBoard('none › button "Panel menu: Error ratio"'),
    onBoard('none › button "Series"'),
    onBoard('none › button "stub_metric{series="0"}"'),
    onBoard('none › button "stub_metric{series="1"}"'),
    onBoard('none › button "stub_metric{series="2"}"'),
    onBoard('none › link "Open in Explore: Request latency"'),
    onBoard('none › slider "Crosshair: Request rate"'),
    // Operated by K4 and K7.
    onBoard('dialog "Variable env" › button "Apply"'),
    onBoard('dialog "Variable env" › textbox "Value"'),
    onBoard('dialog "Variable region" › button "Apply"'),
    onBoard('dialog "Variable region" › button "Clear"'),
    onBoard('dialog "Variable region" › textbox "Value"'),
    onBoard('none › button "Full screen: Edge errors"'),
    onBoard('none › button "Full screen: Edge p99"'),
    onBoard('none › button "Full screen: Pods"'),
    onBoard('none › button "Panel menu: Pods"'),
    onBoard('none › button "Variable env: not set"'),
    onBoard('none › button "Variable region: not set"'),
    onBoard('none › link "Open in Explore: Edge errors"'),
    // Operated by K1 and K3 and K4.
    onBoard('none › link "Skip to main content"'),
    // Operated by K1 and K3 and K7.
    onBoard('none › link "Open in Explore: Error ratio"'),
    onBoard('none › link "Open in Explore: Errors"'),
    // Operated by K3 and K4 and K7.
    onBoard('dialog "Add filter" › button "Add"'),
    onBoard('dialog "Add filter" › button "Cancel"'),
    onBoard('dialog "Add filter" › textbox "Label"'),
    onBoard('dialog "Add filter" › textbox "Value"'),
    onBoard('dialog "Edit panel" › button "Add threshold"'),
    onBoard('dialog "Share board" › button "Copy link"'),
    onBoard('dialog "Share board" › checkbox "Keep relative"'),
    onBoard('none › button "Add panel"'),
    onBoard('none › button "Filter"'),
    // Operated by K3 and K7 and K2.
    onBoard('none › button "Panel menu: Errors"'),
    onBoard('none › button "Panel menu: Request latency"'),
    onBoard('none › button "Panel menu: Request rate"'),
    // Operated by K4 and K7 and K2.
    onBoard('none › button "Panel menu: Edge errors"'),
    onBoard('none › button "Panel menu: Edge p99"'),
    // Operated by K3 and K4 and K7 and K2.
    onBoard('dialog "Edit panel" › button "Done"'),
    onBoard('dialog "Edit panel" › button "PromQL Query language"'),
    onBoard('dialog "Edit panel" › button "Remove panel"'),
    onBoard('dialog "Edit panel" › button "Run query"'),
    onBoard('dialog "Edit panel" › button "Table Legend"'),
    onBoard('dialog "Edit panel" › combobox "Metric"'),
    onBoard('dialog "Edit panel" › textbox "Query"'),
    onBoard('dialog "Edit panel" › textbox "Title"'),
    onBoard('none › button "Edit board"'),
  ],
};

/** Per part, `DRAIN_SKIP` keys that are skips only on the engines (projects) listed. */
export type DrainSkipOnly = Readonly<
  Partial<Record<KeyboardPart, Readonly<Record<string, readonly string[]>>>>
>;

/**
 * `DRAIN_SKIP` keys a part collects on some engines but not on others (#130 plan §3.1 clean-up): a
 * key that is `keyboard-skip-unused` on every engine is removed; one that is unused on only some is
 * listed here with the engines where the part uses it. Elsewhere it is no skip at all: the part's
 * drains operate it if it appears, and the checker neither expects it nor needs it backed.
 */
export const DRAIN_SKIP_ONLY: DrainSkipOnly = {};

/** The part's drain skips on `project`: `DRAIN_SKIP[part]` less the keys restricted to others. */
export function drainSkip(
  part: KeyboardPart,
  project: string,
  skip: Readonly<Record<KeyboardPart, readonly string[]>> = DRAIN_SKIP,
  only: DrainSkipOnly = DRAIN_SKIP_ONLY,
): string[] {
  const restricted = only[part] ?? {};
  return skip[part].filter((k) => restricted[k]?.includes(project) ?? true);
}

/** `keys` of `state` whose `${state} › ${k}` is neither in `operated` nor in `done`, in order. */
export function drainPending(
  keys: readonly string[],
  state: string,
  operated: ReadonlySet<string>,
  done: ReadonlySet<string>,
): string[] {
  return keys.filter((k) => {
    const key = `${state} › ${k}`;
    return !operated.has(key) && !done.has(key);
  });
}

/**
 * Calls `read`, then `stateNow`. Returns `read`'s result when both name the same state. Otherwise,
 * or when `read` throws, awaits `between` and tries again, `attempts` times in all; then undefined.
 * The harness takes a state and its snapshot from one stable read, so a dialog that opens during a
 * read cannot put its controls under the state before it (#130).
 */
export async function stableRead<T>(
  read: () => Promise<{ state: string; value: T }>,
  stateNow: () => Promise<string>,
  attempts = 3,
  between: () => Promise<void> = () => Promise.resolve(),
): Promise<{ state: string; value: T } | undefined> {
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await between();
    let r: { state: string; value: T };
    try {
      r = await read();
    } catch {
      continue; // the page changed under the read (an overlay closed); read again
    }
    if ((await stateNow()) === r.state) return r;
  }
  return undefined;
}

/** Under the project's outputDir (test-results/), which Playwright empties at run start. */
export const COVERAGE_DIR = 'keyboard-coverage';

export const coverageFileName = (project: string, part: KeyboardPart): string =>
  `${project}-${part}.json`;

/** One part's file. Every list is sorted; keys are `state › role "name"`. */
export interface PartCoverage {
  version: 1;
  project: string;
  part: KeyboardPart;
  collected: string[];
  operated: string[];
  /** Route states. */
  visited: string[];
}
