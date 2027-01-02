# The skeleton of the query pages

What metrics, logs and traces share (SRF-093, [T09 §4.12](../../designs/technical/T09-query-editors.md#412-the-frame-of-the-query-pages), [ADR-0105](../../designs/adr/0105-one-frame-for-the-query-pages.md)). How one uses it: [the query pages](../user/query-pages.md).
Boards are the standard. The query pages are built of the same parts of the kit, so they look like a board without a style of their own.

## The parts, in `client/src/kit/`

| Part | What it is on a board | On a query page |
|---|---|---|
| `Section` | A section: a tray in its hue with the title strip | Each list, the chart, the results |
| `Panel.module.css`, `panelCard` | The card of a panel, its header, tools and body | A small chart to start from, a message in place of the results |
| `Bar`, `ChipRow` | The row over a board: what is chosen at the left, the actions at the right | What is asked, and the actions. With `isWide` only the first line of what is asked stands beside them, if it fits in one; the rest has the whole width |
| `WidthEdge`, `widths.ts` | The edge of the menu; with `isHeight`, the line under its boards | The edge of the lists |
| `FieldChip`, `SetChip` | A variable in the row of filters | A condition, with an × of its own. `hint` has all of it where it is cut; with `isWhole` it wraps and is never cut |
| `QueryField` | The query's field in the panel editor | The text of the query, and what is said of it below |
| `SearchField` | The search of a variable's values | The box for words |
| `row.module.css` | | A row lit by its state (`StateEncoding`): failed, slow |

- **A page draws no box and no head.** `--material-card`, `--elevation-card` and the numbered `--section-hue-1` to `-6` belong to the kit. `ci:token-lint` (`kit-surface`) reports them in any other style sheet, as it does a rule with `--surface-1` and `--elevation-1`, and a class that `composes` takes from a listed sheet. It doesn't see a box put together in another way. Those that drew their own before are listed in
  `scripts/lib/kitSurfaces.ts`. One that takes the part of the kit has to leave the list: the check fails until it does. None is added.
- **What is in a section** takes its colour from `--section-hue`, which the section sets.
- **Something is missing in a part:** give the part an option, and use it on a board too. Don't style it from outside.

A section with a list, and one with a chart:

```tsx
<Section hue={HUES.label} isFilled title="Fields" count="17 of 40" actions={<MyButton />}>
  <MyList />        {/* scrolls by itself */}
</Section>

<Section hue={HUES.result} isFilled isPadded title="Volume" count="6,144 lines">
  <MyChart />       {/* up to the edge, on the ground that charts paint */}
</Section>
```

| Option of `Section` | What it does |
|---|---|
| `hue` | 1 to 6. On the query pages from `browse/hues.ts`, so a kind of list has the same one on each page |
| `count`, `undo` | Beside the title: how many, and a small button that takes back what narrows them |
| `actions` | At the right of the strip |
| `isFolded`, `onToggle` | With `onToggle` it has the arrow |
| `isFilled` | It has the height that the page gives, and its content scrolls |
| `isPadded` | Room around the content, as a chart has |
| `isTitleCut` | In a narrow head the title gives way to the actions; it has to end in an ellipsis, and say itself whole on pointing |
| `over` | A field over the title, as the search |
| `always`, `isQuiet` | Below the strip, also while it is folded. With `isQuiet` it has nothing to say: it takes no room, but a status in it is there before its words come |
| `news` | What is new since, as a status at the right of the strip; `false` while there is none. Under 560 px it takes the place of the title, so that the strip stays one line. With it the strip stays in sight in every browser, also in those without scroll-state queries |

**Layers.** The body of a section is below its strip, whatever `z-index` is in it. What has to come over the strip or out of the section goes to the browser's top layer: a popover of the kit, a chart's readout, or the suggestions of a query, which `editor/topLayer.ts` puts there.

**Icons in forced colours** take the system's colour of the text around them. On a ground that keeps its own colour, set `--forced-icon` to a system colour (`ColourField.module.css`).

## Other pages of these parts

All pages under Alerts are built of them too: the lists, the forms, and the pages of one rule, one contact point and one alert.

| Part | There |
|---|---|
| `Bar`, `ChipRow` | One row over the list. At the left the search, the choices and the filters; at the right the quiet buttons with their icons, then the blue one |
| `Select` with `isChip` | A filter that looks like a board's variable: the name stands in the field, "Kind All", and that is what a screen reader says |
| `ButtonLink` | A button that leads to another page, such as **New rule** |
| `Section` | Every box. The hues are in `alerts/hues.ts`, one for each kind of thing; what is over has none (`hue="none"`), as amber is for what ends soon. With `isWrapped` the actions go under the title on a narrow page |
| `table.ts` (`listTable`) | A list in a table, in a `Section` with `isPadded`. The Boards page has the same table (`composes`) as a card of its own |
| `row.module.css` (`lit`, `litCard`) | What fires, waits or has no data. In a table it goes on the first cell, as a row can't have it; `litCard` goes with a `panelCard` |
| `panelCard` | A silence that holds now, a route, the head of one alert |
| `EmptyState` | Nothing there yet, or nothing found: under the row, in place of all sections |

## The skeleton, in `client/src/pages/explore/browse/`

| Module | What it does |
|---|---|
| `ExplorerLayout.tsx` | The order, widths and gaps of all parts: what is asked, the text, the lists at the left, the chart over the results |
| `QueryActions.tsx` | `QueryBar`: Undo, Clear, Saved, Save, Create alert, Share, Run. The one place that has their order |
| `ListsColumn.tsx`, `listsWidth.ts` | The column of the lists and its width, one for the three pages |
| `ListSection.tsx` | A `Section` with the glass in its head, which opens the search over the title. `isFirst`: it has the button for whole names too |
| `Stack.tsx` | Several lists one below the other: folding, and the arrows from one to the next |
| `Sheet.tsx` | The lists from the bottom, where there is no room beside the results (under 1,000 px) |
| `useOfAll.ts` | "17 of 40" in the head of a list |
| `PageSwitch.tsx` | The switch, in the header through `InTitle` (`shell/PageTitle.tsx`) |
| `Tray.tsx`, `TrayList.tsx`, `TrayRow.tsx` | The lists of the metrics page ([the PromQL page](prom-page.md)) |
| `CutName.tsx` | A long name that gives way in its middle, and one that shows whole on several lines |
| `Trays.tsx` | Cards beside each other, in the box for a condition |

A page, in short:

```tsx
<ExplorerLayout
  page="logs"                       // which of the switch is this one
  of={tenant}                       // another one draws the charts and results anew
  title="Query"                     // the name of the region of what is asked
  asked={<MyChips />}               // in controls: ChipRow, SetChip, SearchField
  actions={{
    onUndo, onClear,                // null: there is nothing to do, and the button is pale
    saved, save,                    // the buttons, where the page has them
    alert: { on },                  // absent: no alert is made here
    run: { on, isReady, describedBy, ref },
  }}
  query={<QueryField … />}          // the text
  pick={{ label, lists, isOpen, onOpenChange }}   // null: this query has no lists
  chart={<Section …><MyChart /></Section>}
  whole={null}                      // in place of chart and results
>
  <Section …><MyResults /></Section>
</ExplorerLayout>
```

- **Run is pale while the query that is written is the one that shows** (`isReady`). A button that turns pale under the focus gives it to the one before it; `focusRun` does the same for `Escape` in the text. To read the same query again there is
  **Refresh now** in the header, and the key of the text field.
- **The search in a head** stays open as long as it holds words, and takes the focus when its button opened it, not when the list comes back with words in it. `Escape` and its × empty it, close it and give the focus back to the button.
- **How many of how many.** `useOfAll` keeps the names from when nothing was chosen, for one source, time range and attribute. It says "of" only when all that are in the list now were among them. Opened by a link it doesn't know, and says the number alone.
- **Folding** (`Stack`) is kept as `pulsus-dash.queryFolds` in this browser. While something is searched for none is folded.
- **The width of the lists** is kept as `pulsus-dash.queryWidth`: the person's own (`own`), and the one that shows every name whole while it does (`fit`). It is a store (`useListsWidth`), as a page may draw the column and the head with the button apart from each other. `widthOfLists` measures what is cut in sight, of any element with an ellipsis; `own` stays as it is meanwhile, also if nothing is cut. `ListsColumn` measures again when rows come, and only makes it wider. CSS holds the column to half of the page.
- **Keys** are in `useQueryKeys.ts` for metrics, and in the pages of logs and traces, never in a text field or a dialog.

## The switch

The header has an empty element beside its title. `InTitle` draws into it, and CSS hides the title for the eye as long as it isn't empty; the title stays the `h1`. So the first load has no more than that element (about 250 bytes of script), and the switch comes with the
page. Its entry for the page itself has `aria-current="true"`: `page` is the entry of the menu. Which words fit goes by the width of the header's left part, a container. Each page mounts a switch of its own, so a link that is followed by the keys leaves a mark,
and the next switch takes the focus.

## Tests

`unit:query-frame` (`PromPage.frame.test.tsx`, `chosenWords.test.ts`), `unit:query-switch` (`PageSwitch.test.tsx`: also the order of the actions on all three pages), `unit:query-sheet`, `unit:query-of-all`, `unit:lists-width` (`ListsColumn.test.tsx`), `unit:width-edge`, `unit:widths`, `unit:kit-surface` (`scripts/token-lint.test.ts`), `e2e:query-frame` and
`e2e:query-switch` (`query-frame.spec.ts`), `golden:prom-page`, `golden:traces-find`. A change of `browse/` runs the tests of all three pages; a change of a part in the kit runs the goldens of the boards as well.
