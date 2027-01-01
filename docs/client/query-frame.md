# The frame of the query pages

What metrics, logs and traces share (SRF-093, [T09 §4.12](../../designs/technical/T09-query-editors.md#412-the-frame-of-the-query-pages), [ADR-0105](../../designs/adr/0105-one-frame-for-the-query-pages.md)). How one uses it: [the query pages](../user/query-pages.md).
The metrics page is in the frame. Logs and traces have `PageSwitch` and `QueryActions` so far.

| Module, in `client/src/pages/explore/browse/` | What it does |
|---|---|
| `QueryFrame.tsx` | `QueryFrame`: the search, the actions, the order of the parts, the keys, whether the columns are folded. `Columns`: the four columns |
| `QueryActions.tsx` | Undo, the columns, Clear, Saved, Save: the one place that has their order |
| `PageSwitch.tsx` | The switch, in the header through `InTitle` (`shell/PageTitle.tsx`) |
| `Strip.tsx` | The heads alone: `Strip` in place of the columns, `Tabs` on a phone |
| `Trays.tsx`, `Tray.tsx`, `TrayList.tsx`, `TrayRow.tsx` | The cards, their sizes and lists ([the PromQL page](prom-page.md)) |
| `frameContext.ts` | How `Columns` finds the frame |

## The contract

```tsx
<QueryFrame
  page="metrics"                                  // which of the switch is this one
  search={{ value, label, onChange }}
  filters={<ExploreFilters … />}                  // of a board; in sight also when folded
  actions={{ onUndo, onRedo, onClear, saved, save }}   // null: there is nothing to do, and the button is pale
  columns={<MyLists … />}                         // draws <Columns columns={{ what, labels, values, functions }} />
  query={<MyText … />}
  ref={frame}                                     // frame.current.into(): to the first list, or to the strip
>
  {result}
</QueryFrame>
```

- **`columns` is an element, not the four cards.** What is in the cards is known by a component of the page with state of its own, which *Clear* may begin anew without touching the text or the result. It draws `Columns`, which finds the frame by
  its context.
- **Each column** is `{ title, said, card }`. `card` is a `Tray`. `said` is what is chosen in it, in a few words read from the text (for PromQL `explore/prom/chosenWords.ts`), and never empty: "none yet", "not grouped", "any". The strip and the
  tabs show it, and it describes the column's region.
- **The kinds** of `Tray` are `metric`, `label`, `value` and `function`, whatever the page: they are the colours.
- **The frame owns the keys** `/`, `\`, Undo and Redo on the window, never in a text field or a dialog. A page in it must not listen for them too.

## Folding

`Trays` hides the cards with `<Activity>`: their state and their scroll stay, their effects end, so a list that is folded reads nothing for its rows. The strip is always there on a wide screen, `hidden` while it isn't used: so in the commit the focus is
still where it was, and can go along. It goes to a list only in the effect after, when the lists have said again how they are entered.

Folded or not is `pulsus-dash.queryFolded`, the sizes are `pulsus-dash.queryColumns`. Both belong to the device (`state/storageKeys.ts`), not to the address or the person.

## The switch

The header has an empty element beside its title. `InTitle` draws into it, and CSS hides the title for the eye as long as it isn't empty; the title stays the `h1`. So the first load has no more than that element (about 250 bytes of script), and the switch comes with the
page. Its entry for the page itself has `aria-current="true"`: `page` is the entry of the menu. Which words fit goes by the width of the header's left part, a container. Each page mounts a switch of its own, so a link that is followed by the keys leaves a mark,
and the next switch takes the focus.

## Tests

`unit:query-frame` (`PromPage.frame.test.tsx`, `chosenWords.test.ts`), `unit:query-switch` (`PageSwitch.test.tsx`), `e2e:query-frame` and `e2e:query-switch` (`query-frame.spec.ts`), `golden:prom-page`. A change of `browse/` runs the tests of all three pages.
