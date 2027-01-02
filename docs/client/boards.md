# Boards: panel runtime

How a board panel runs its PromQL query (#64 Part A) or its LogQL query (#67,
[below](#logql-panels-67)): the run hook and its key, the window epoch, the time gate on first
open, visible-only queries, the panel states and menu, and the query field of the panel editor;
and the board's event markers (#64 Part C). The board page itself (modes, saving, sections, the filter bar) is in
[Client application › Boards](README.md#boards); the user's view is [Boards](../user/boards.md).
Widget panels (board spec v5: Text and Clock, no query) are on [the widgets page](widgets.md); a
widget never reaches anything on this page.

| Module | Role |
|---|---|
| `src/boards/usePanelRun.ts` | the run hook: the language's hook (`usePromPanelRun` or `useLogPanelRun`); PromQL's inputs, key, query, the facts read back |
| `src/boards/useLogPanelRun.ts`, `logPanel.ts` | a LogQL panel's run (the stream and frame paths) and its pure parts |
| `src/boards/panelRun.ts` | the key (`panelRunKey`, `panelIdleKey`, `sameExceptWindow`, `sameKey`) and `panelView` |
| `src/boards/variableRefs.ts` | `referencedVariables`, `panelVars` |
| `src/boards/boardRun.tsx`, `boardRunContext.ts` | `BoardRunProvider` and `BoardRunContext` (vars, widths, visibility, `timeReady`); the window epoch |
| `src/boards/visibility.ts`, `panelWidths.ts` | the shared viewport tracker (and the grid's near tracker, #652); the panel width store |
| `src/pages/board/BoardGrid.tsx` | the grid; a panel or its placeholder until it nears the viewport (#652); on a phone (`usePhone`) `phoneLayout` of `boards/layout.ts`: one panel a row in reading order, 5 to 11 rows high (a stat or a widget as low as it is stored), with no drag, resize or Move button. The panels keep their stored `grid` |
| `src/boards/boardTime.ts` | `boardTimeInit`, `isTimeReady` (first open) |
| `src/boards/boardEvents.ts` | `useBoardEvents`, `BoardEventsContext`, `NO_EVENTS`, `toMarkers` (event markers) |
| `src/boards/boardHealth.ts` | `BoardHealthContext`, `useBoardHealthStore`, `useReportHealth` (the health status line, [below](#panel-chrome-and-the-health-status-line-282-part-2a)) |
| `src/boards/exploreLink.ts` | `exploreHref` |
| `src/boards/useQueryLanguage.ts` | one `LANGUAGES[id]()` per language per page load; `null` loads none; `preloadQueryLanguage` starts it before any panel mounts (#649) |
| `src/boards/boardLanguages.ts` | the languages of a board's data panels, once each: the route warm-up skips PromQL for a cached board without it (#752) |
| `src/pages/board/PanelFrame.tsx`, `PanelNotices.tsx`, `PanelEditor.tsx` | the panel chrome (a widget's `WidgetFrame`, else `DataPanelFrame`), the completeness badge, the editor |
| `src/pages/board/PanelQueryField.tsx`, `PanelLogqlField.tsx`, `useQueryFieldRun.ts` | the editor's Query field per language and their shared run rules |

## The tree in the menu (#877)

`shell/BoardsNav.tsx` is the Boards row, in the initial load: the link and the chevron, or the button of the collapsed menu. The rest is
`shell/tree/`, one lazy chunk ([Code splitting](code-splitting.md)):

| File | What |
|---|---|
| `model.ts` | `GET /board-tree` nested. Every folder and board has a parent, a folder or an **area** (`AreaNode`): Shared or Personal (#879). An unknown parent becomes Shared |
| `openState.ts` | `TreeView`: open folders, the marked row, the tab stop. A store outside React: a row listens by its key (`subscribeRow`) and is told only of its own changes |
| `BoardTree.tsx` | All events of the rows, the hint, the menu and the dialog in use |
| `TreeRows.tsx`, `useUnfold.ts` | The rows, and a folder's opening and closing |
| `TreeScroller.tsx` | The tree's own scrolling: a thumb over the margin, fading edges |
| `TreeTools.tsx` | The buttons on the Boards row: the filter and "+"; the head of the tree beside the rail |
| `TreeMenu.tsx` | A row's menu |
| `useDrag.ts`, `useDrop.ts` | Dragging a row; what a drop does |
| `filter.ts`, `FilterField.tsx` | The filter: what it finds, and its field |
| `moves.ts`, `useUndo.ts`, `TreeNote.tsx` | A move, the server's question and its words; Undo; the status line that has it |
| `dialogs.ts`, `AskDialog.tsx`, `TreeDialogs.tsx`, `FolderPicker.tsx` | The dialogs, a chunk of their own that loads as a menu opens, and their shell until then; the choice of a folder |
| `TreeActions.tsx` | For a page: a row's menu, the dialog it asks for, and the note with Undo |
| `BoardPlace.tsx` | A board's place in the header: `FolderCrumbs`, `FolderButton` |

- **Its height.** `--tree-height` in `Sidebar.module.css`: 45 % of the menu, less where the entries of Query and Alerts would leave the view,
  and never under three rows. The sidebar counts those entries (`data-entries`, `--entries`), so a new one needs nothing here.
  With today's seven the menu itself scrolls in windows lower than 555 px; with ten it would below 639 px. Starred and Recent
  come after them and may be out of view.
- **A height of the person's own** (`BoardsHeight.tsx`). The line under the tree is the kit's `WidthEdge` with `isHeight`, in the 6 px gap above the
  Service map. While there is such a height, `[data-sidebar-groups]` has `data-own` and `--boards-height`: the tree is that high, with few rows too,
  and `[data-sidebar-rest]`, all entries below it, scrolls by itself. The style holds it between three rows and what leaves the entries below
  five (`--rest-least`), so a lower window hides neither; the height itself stays as it was chosen, and `null` is the usual one. The edge measures the
  same bounds for its values. A current entry that `[data-sidebar-rest]` cuts draws its own fill instead of the sliding one.
  The collapsed rail and the phone's sheet have neither, and a window too low to change anything (about 420 px) has no line.
- **The current row.** `settle(model, board, shown)` runs when the tree, the page or Boards' state changes.
  Another board opens the folders around it once, when its row exists; a refetch or a reload doesn't,
  so a folder the user closed stays closed. Its row is then `due`: once it is in the page, scrolled to the middle
  unless it is wholly in view (a row under a faded edge isn't), and forgotten if the user goes elsewhere first. `marked` is the board's row when it shows, `soft` the closed folder
  that hides it. The tree tells `Sidebar` whether it has the current row: then the sliding indicator is off and the
  row draws its own fill, else Boards is current.
- **What is kept.** `localStorage` `pulsus-dash.boardTree`: Boards open or closed, the folders the user opened, the height the user gave the tree, the
  number of rows (the space kept until the tree is in). `sessionStorage` `pulsus-dash.boardTree.view`: the
  folders opened to show a board, and that board.
- **After a change** `invalidateBoardFolders` reads the tree again and the rule list's Board filter, and other tabs
  hear of it (`announceBoardTree`); another browser reads it when it has the focus again.
- **The focus over a change.** A dialog closes before the tree is read again. The focus goes back to the row at
  once; when the new tree has moved that row, it has the focus again where it is now, and when the row is gone or
  hidden, the nearest folder around it that shows, else Boards, and then the tree lets go of it. A new folder takes the focus only from where its dialog left it:
  who has gone on keeps it. An answer that comes after Cancel closes nothing and moves no focus; a deleted board's
  page is left only if it is still the page.
- **"+"** is there once the tree's data is, so nothing asked for waits for it. A folder made while Boards is
  closed opens it. The status line is always in the page, so a screen reader hears its first text.
- **Indent** comes from `data-depth`, the levels inside the area, not from `aria-level`.
- **The areas** (#879, IA-029) are the first level. Their state is kept by the keys `a:root` and `a:personal`, only where it isn't as by default
  (Shared open, Personal open once it holds something). An area's row is sticky; `TreeScroller` sets `data-pinned` while Personal's own row
  is below the list's lower edge, and `[data-tree-pin]`, for the pointer only, then stands there. `inView` and the rows'
  `scroll-margin` leave out what is under either.
- **A row not drawn yet.** Personal opens with its first board, one render after the tree is in: `view.awaited` holds the row that is to
  have the focus until then.
- **A move to Personal** may be answered with 409 and `hint.reason: "confirm"`: nothing was written. `lossOf` reads its numbers, the Move
  dialog turns into the question, and only its own button sends `confirm: true`; for 400 ms it takes no press, so that a double click answers nothing.
  The question says that other people can no longer open the boards only if `private` is true or no rule is concerned; else that they leave Shared.
- **A drag** (`useDrag`) uses native drag events, for the mouse only: a `dragstart` after a touch or a pen is cancelled. Its data has a type of its own and
  no address, so a row dropped on a text field leaves nothing. `TreeView.flag` tells the rows what they are: `drag`, `wait`, `bar`, `drop`. `moveBlock` decides what can take it, as in Move to….
  Folders that resting on them opened close again at the end, but for those around the drop. While it lasts the list has `overflow: hidden`, which stops the
  browser's own scrolling at the edges, and `useDrag` scrolls between the rows that stay there. If the dragged row leaves the page no `dragend` comes: the next `pointermove` ends the drag.
- **A drop** (`useDrop`) shows at once: `withMoves` lays the moves that wait over the tree as read, so a read in between changes nothing, and a refusal takes only its own away. A drop into
  Personal is not shown before the server has agreed, as it may ask. One that `publishes` (Personal is private, and it goes to Shared) sends nothing: it opens the Move dialog with the target chosen.
- **What everyone would see** is decided by the server: a move from a private Personal to Shared carries `shares`, the number of boards in the text beside the button. If this tree is
  too old the answer is 409 with `hint.reason: "share"` (`shareOf`): a drop or an Undo then opens the dialog with the server's number, and an open dialog corrects its text and waits for another press. The dialog has one question at a time (`Asked`): the server's next answer takes the place of the last, and a press sends `confirm` or `shares` only for the text that is there. The
  dialog looks its row and target up in the tree of now; a chosen folder that changed area or is gone is not chosen any more. While another move waits for the server the press waits too, since the tree counts it already.
- **Undo** reads the tree first: a row that someone has moved on, or deleted, is left alone, and the note says so; so is one whose old folder is gone. The old folder is
  the one of now, which may be in the other area. Then it is the opposite move with the rules of that move: what everyone would see waits for a press, and the server's question about what others lose shows. If the
  menu is collapsed meanwhile, the note with Undo is there again when the menu opens. A drag hides the note, which lies over rows; the next move of the same row ends its Undo.
- **The filter** (`findIn`) gives a model with the matches in their folders and a `TreeView` of its own for each query, `TreeView.found`, which keeps nothing and outlives a new read of the tree: the tree's own view and
  its stored state are not touched. Handlers look rows up in the whole model, so a move or a delete is about all of a folder, not about what was found of it. The query is deferred
  (`useDeferredValue`) and at most `FOUND_MAX` matches of an area are drawn. The field lies over the Boards row, so nothing below moves. A new
  query starts at the top of the list; closing the field brings back the place it was at, and Boards closed if it was closed.
- **The note** stands over the end of the list, or over its start while the row with the focus is at the end (`data-at-start`). It moves nothing.
- **A chosen folder** (`Chosen` in `model.ts`) is kept with its area. If it is deleted or goes to the other area while New board or New folder is
  open, the choice falls back to the top level of **that** area and the field says why: nothing meant for Personal goes to Shared by itself.
- **What is personal.** `boards/usePersonal.ts` reads it from the tree, else from Recent and Starred. `useBoardAlerts` asks nothing for a personal
  board. A board opened by its link may not be known yet: a 404 of its overlays makes the page read the tree again, and is a failure only if the board isn't in Personal then. While a board is
  personal its page reads the tree every minute, so it finds its alerts again when someone shares it. `PersonalMark` and
  `NotPrivate` are the mark and the notice; the notice depends on `private` of `GET /board-tree` alone.
- **Beside the rail** (`RailBoards` in `BoardsNav.tsx`) Boards is a button, and the same `BoardTree` with `flyout` is in a popover: a head with the link to the Boards page, the filter always there and
  focused, Boards always open. It loads as the pointer or the focus reaches the button. `useVisit` closes it as a page is chosen, as it does the phone's sheet. Its dialogs are inside it, so it stays
  open behind them; `[data-boards]` marks it for the focus. While it is open and has the current board's row, the button isn't `aria-current`.
- Strings are in `i18n/messages.boardTree.ts`, read with `tt`, so they are not in the initial load.

## The Boards page (#877)

`pages/boards/BoardsPage.tsx` asks for the tree and the list and loads the rest, `BoardsBrowser.tsx`, a chunk of its own.

| File | What |
|---|---|
| `state/useBoardsParams.ts` | `folder` (absent: Shared's top level; `personal`) and `q` in the address; `folderSearch`, the address of a folder |
| `pages/boards/boardRows.ts` | The rows: `rowsIn` a folder, `rowsFound` by a search, `flatRows` without a tree |
| `pages/boards/useSearchText.ts` | What is typed: at once on the page, 250 ms after the last key or as the field is left in the address, in place of the entry it was typed on |
| `pages/boards/BoardsBrowser.tsx` | The page: the bar, the path, the table, its keys and focus, and `TreeActions` |

- **Where a row comes from.** What is where comes from `GET /board-tree`, the date and the name of who saved from `GET /boards`, joined by uid. A board past the list's 1,000 has no date. When the tree is cut, the top
  level also has the boards of the list that it lacks ("Folder not known").
- **The search** goes over both reads at once, so the rows follow the keys, and the server is always asked too (`GET /boards?q=`), whose answer isn't kept. Reads older than 30 s are made again. "Nothing here" waits for
  all of them. The server folds the case of ASCII letters only, so past the cuts accents count, and the page says so.
- **A folder that isn't known** (`there` is undefined): the tree is pending, failed, or doesn't have it. Then New board, New folder, Import and a drop do nothing, since what was meant for Personal must not land in
  Shared, and no area is marked. The page says that the folder can't be opened, not why: the server doesn't tell a deleted folder from somebody else's.
- **Whether Personal is private** is known from the tree only (`TreeModel.private`, `open`); without one the page says neither, except that a copy into Shared is for everyone to see.
- **A read that fails** leaves what the other has: without the tree the flat list, where nothing can move; without the list the rows with no dates. Each has a line and Retry.
- **Typing** on the page goes to the field, except in fields, trees, menus and dialogs, with a modifier, and the window's own keys (INT-032).
- **The focus.** When the row that has it goes (moved, deleted, a folder entered), the one in its place takes it, else the field. A new folder on the page takes it once it has a row, unless someone has gone elsewhere since the dialog closed.
- **A copy** (`CopyBoardDialog`) reads the head, sets the title and creates it in the folder: a new board at version 1. Rules and stars belong to the uid, so none go along.
- **A board that the tree doesn't list** (`boardNode`, `isPlaced`) has its area only: it can move and be copied, but the way to it isn't shown and a move has no Undo.
- **The header** loads `BoardPlace` as the menu loads the tree (`shell/useQuiet.ts`), so a board's first queries go first; until then the breadcrumb is "Boards /".
- **The header's room** (`useRoom` in `BoardPlace.tsx`, on the width of the bar's left part): the folders' names shrink before the board's does; below 420 px all but the last folder are in "…", with Boards, below 300 px
  that one too, and below 200 px the way isn't there. The star and the folder button stay.

## Deleted boards (#990, SRF-092)

`/t/{tenant}/deleted-boards` is a lazy route for `board.write`, in `pages/boards/`.

| File | What |
|---|---|
| `DeletedBoards.tsx` | The page: reads 50 at a time (`useInfiniteQuery`, `['deletedBoards', tenant, q]`, never taken as fresh), the rows, and bringing one back at once |
| `madeFolders.ts` | The folders that a dialog makes again, and what is said of them |
| `BringBackDialog.tsx` | What is asked first: where to, and whether everyone may see it. A `ChangeDialog` with the `FolderPicker` of Move to… |
| `BoardTable.tsx` | The table, its heads, the way to a folder, the date and the line of what went wrong, for the Boards page and for this one |
| `deletedText.ts`, `i18n/messages.deletedBoards.ts` | The strings, and what a refusal means |

- **The search** is the server's and in the address (`q`, `useSearchText`), as on the Boards page. The server doesn't look past accents, so what the page has read of all deleted boards is searched too (`foundOf`); while older ones aren't read, an empty answer says so. Until the server answers, it is neither counted nor said that there are none.
- **A board that is back** keeps its row: the page remembers it by its uid and when it was deleted, so one that is deleted again is a deleted board again. Any change of the boards or folders, here or in another window, reads this list again (`invalidateBoardFolders`, and `boardTree` on the channel), and a failed read leaves the rows. The row's button stays the same element, so that it keeps the focus, and becomes **Open**.
- **Where to** is always sent, also without a question: the folder that the row names. If that was deleted since, or went to the other area, the server refuses, the page says so and the list is read again. So a board never comes back into the folder around it unasked.
- **The folder made again** (`POST /folders`) gets a uid of the dialog's choice, one for each place, so a second try after a lost answer is about that folder alone: `uid_taken` means that it is there. Somebody else's folder of that name is refused as a name that is taken. Nothing is moved: if another place is chosen, the first folder stays. Before it is used again its place is looked at: if somebody moved it, the dialog says where it is and the next press makes another. When the dialog is done, the tree is read, and the page says of each folder that is left where it was made, that it is empty if that is so, and that the board may be in it if no answer came. Cancel stops what comes next, but not what was sent, and the page says it after that.
- **Widths.** The list changes by its own room, not by the window's, and so does the Boards page's (`BoardTable`): below the name stand the place, then when and by whom. That is below 960 px with places, and below 752 px without. The Boards page's buttons wrap.
- **Refusals.** `private` opens the dialog, or asks in it. `not_deleted` and a 404 read the list again. A cursor that isn't valid any more reads it from the start. Only an error without an answer (`isUnanswered`) is told as not known.
- **Not yet:** looking at a deleted board as it was comes with the page of a version.

## The history of a board (#990, SRF-023)

`board/:uid/history/*` is one lazy route; `HistoryPages` tells its pages apart. Its own files are below `pages/board/history/`. The rows are parts in `pages/shared/history/`, which [the audit log's page](audit-log.md) has too. `useToAudit` is the way there, for a board that is known to be in Shared.

| File | What |
|---|---|
| `HistoryPage.tsx` | Reads the pages of 50 (`useInfiniteQuery`, `['boardHistory', tenant, uid]`, never taken as fresh), groups the rows by day in the page's time zone, and says what was written in Personal |
| `fold.ts` | `rowsOf`: versions and events in one order, with runs of saves; `writtenInPersonal` |
| `shared/history/changeText.ts` | `sentences`: the server's facts in words, each with the part of the board that gives it its hue; `together`: the facts of several saves as those of one |
| `RestoreDialog.tsx`, `restoreText.ts` | The dialog of a restore, and what it will change, in words; `HistoryPage` has the line with **Undo** |
| `HistoryRows.tsx` | A version, a run of saves and an event, each with its buttons |
| `shared/history/Parts.tsx`, `Mark.tsx`, `days.ts`, `Rows.module.css` | Who, when, one change, the marks and tiles, the days, and the look of all rows. `--columns` and `--acts` say which columns a list has |
| `i18n/messages.boardHistory.ts`, `shared/history/text.ts` | The strings, loaded with the page |
| `api/boardHistory.ts`, `api/http/`, `api/stub/` | The client's half, on demand (`Api.boardHistory`) |

- **Order.** An event stands above the version that the board had at that moment (`version`), also when that one doesn't show.
- **Folding.** A run is of one author and one `source`, with numbers that follow each other, within one day; each save at most 5 minutes after the one before, 60 in all. Never in a run: a note, an import, a restore, a
  bare version, version 1 (there is none before it to compare with) and the live one. Another page of older versions changes the last run at most. Which rows are open is kept by version number, so a run may grow at
  either end.
- **Words.** Added panels are one sentence, removed ones another, and each changed panel one, by its id: a panel whose name and kind both changed has two facts. Facts, parts and kinds that this page doesn't know don't
  break it. Numbers of moved panels of several saves are not added up, since the same panel may have moved twice.
- **Several saves** (`together`) are followed thing by thing, not id by id: an id is free again once its panel or section is removed, and the editor gives it to the next one. What one save added and a later one removed is left out;
  what was removed and then added is told twice, or as "added again" under one name. Of query, look and the like the facts don't say whether they came back, so "Changed the query" stays. Known: facts that only say another id don't count in `more`; if a save gives about 50 panels new ids (only the API does), a run may call one of them added again that neither board has. A save without facts, or with `more`, goes in as null: then
  nothing is said to be as it was, and an id that is in use again is taken for a new thing. `unit:change-text-random` holds all this against a plain comparison.
- **A list that can't be read again** stays, with a line above it and **Try again**, and offers no older versions meanwhile. A 404 takes the place of the list, whatever was read before.
- **Written in Personal.** One's own are those with `private` and without `others`, by which the server says that somebody else sees the version: not every version that was live at a move to Shared has an event of it. Somebody else's are the numbers that aren't in the list; until the last page is read, only those above the
  oldest version read.
- **The address** keeps the time and the variables of the board, so that **Open board** goes back to what was there. Opened from a list, it has the link state of the list's own links, and passes it on: the board then opens at its saved time. `BoardPlace` shows the board as the last step of the way (`below`).
- **The note of a save** is in `BoardPage`, for the next save, and goes with it, with **Discard** and with taking theirs. While there is nothing to save it is kept out of sight, and not sent. In the toolbar its room is kept from the start of Edit mode, so the first change moves nothing.
- **The stub** notes saves, moves and deletions in a journal (`StubApi`), and has a made-up past for its first board, which is at version 14.
- **A restore goes over one board only:** the one whose `etag` the page had when the dialog opened, and the preview is read after that, so that it is never older. On `BoardConflictError` the dialog takes the version and the `etag` of `current`, says who saved, and reads the
  preview again before **Restore** works. `showPrivate` is sent if, and only if, the preview has said `private`, as the dialog then does too. A 409 without `current` is told by `hint.reason`.
- **A question is answered by a press of its own** (`ChangeDialog`, `question`), in every dialog of this family. The text comes first and takes the focus after a refusal; the button has words of its own, is a new element, and works only once the text and all that belongs to it have been there for `ANSWER_MS`. Enter that repeats
  because it is held sends nothing. So a double click, a held key or a press begun before never agrees to what nobody has read. Nor does it close the dialog: for those 400 ms a press beside it does nothing, and while the dialog reads anew what it shows (a restore after somebody else's save) it stays as high as it was. Move to… asks by it too for the held key and the moment; **Delete** of a board says **Delete anyway** when somebody saved meanwhile.
- **The focus** stays on the pressed button while the change is sent. After a refusal it goes to the field that it is about, else to what is said of it (`Failure`); who sent it by Enter, or went into a field since, stays there and hears it as news. What has the focus, the question or the message, is read by its name and isn't news besides, so it is read once. A question that the server asked before the dialog was there (`isAsked`, as of a move by dragging) has the focus from the start, and so has what Undo or a drag asks about a move to Shared: who will see it.
- **Undo** is a restore of the version that was live before, with the `etag` of the answer: if somebody has saved since, it changes nothing and says so.
- **Shared parts.** The dialog is the board tree's `ChangeDialog`, whose `body` scrolls (`ModalDialog` with `scrolls`, and `DialogBody` in it) while the note and the buttons stay in sight, the line with **Undo** its `PageNote` (`shell/tree/`), as on the Boards page.
- **Room is left** in each row for what comes with later parts: the tick of two versions to compare before the mark, and more buttons at the end.

## What a panel sends (ADR-0021)

A panel sends **inputs, never a planned text** (T06-029): the server's `prom.Plan` (#112)
substitutes, rewrites and size-checks the query and returns `planned`.

| Route | Request |
|---|---|
| range | `queryRange(tenant, {query: text, fromMs, toMs, widthPx, vars, rate: true, stepMs})` |
| instant | `queryInstant(tenant, {query: text, atMs: toMs, vars, stepMs})` |

- `text` is the panel text as saved, raw (or the dialog's run text, below).
- `vars` is `panelVars(text, vars)`: the value of each variable the text references
  (`referencedVariables`: `$name` and `${name}`, not `$__…` macros, at most 64 characters), sorted
  by name; `{}` when it references none. Unreferenced variables are not sent. A variable the board
  defines sends a `VarValue` (`{values: […]}` or `{all: regex}`), one it does not define the URL's
  first value as a plain string ([board variables](#board-variables-289)).
- `widthPx` is the panel body's width, read through a ref when the query function runs (a width
  change within one step does not refetch). `stepMs` is
  `chartGrid(fromMs, toMs, widthPx, bars).stepMs` (two points per CSS px, bars a step per 4 px, below) for both
  routes; the range route sends it as `step_ms`, so the server plans on that grid rather than its
  own one-point-per-px grid from `width_px`, and the instant route sends it so the server can size
  `$__interval` and the rate window.
- The route comes from the Lezer `shape(text).valueType` of the **raw** text (`runKind`, shared
  with Explore): `instant` for a scalar or string, else `range`. A scalar whose `$var` breaks the
  parse goes to the range route and draws as a one-series line; the saved override Stat still
  applies (plan R7).

From the response, `planned.rateApplied` and `planned.histogram` feed auto-vis and the unit ("in
/s"), and `planned.expanded` feeds Open in Query. The hook reads no metric metadata: the server
(or the stub's planning mirror) resolves the types.

### The PromQL step: two points per CSS px

A panel or Explore chart asks for `PROM_POINTS_PER_PX` (2) points per CSS px of its width:
`chartGrid` (`data/step.ts`) gives `promGrid` `sampleWidthPx(widthPx)` for every client caller
(`usePanelRun`, `planRangeView` and its ladder and coarse pass, the Metrics page). `promGrid`, the
Go `PromGrid` and `wire/fixtures/json/promql-step.json` are unchanged; the client sends the step it
chose as `step_ms` (a ladder entry, checked by the server's `PromGridStep`), and `width_px` stays the
chart's CSS width.

The step is also the base of the rate window (`max(step + 15 s, 60 s)`), so at one point per px a
quarter-width panel over 6 h (60 s, a 75 s window) averaged away bursts shorter than a minute: the
object storage write peak read 21 req/s at 60 s against 28.5 at 30 s. Two per px give 30 s there.

| Window, CSS width | Step | `$__rate_interval` |
|---|---|---|
| 1 h, 600 px | 15 s (the floor) | `1m` |
| 6 h, 400 px | 30 s | `1m` |
| 6 h, 600 px | 15 s | `1m` |
| 24 h, 600 px | 1 min | `75s` |
| 7 d, 1 000 px | 5 min | `315s` |

The renderers draw every point: the WebGPU and WebGL2 line paths (`dash-scales::decimate` and its
WGSL mirror) and Canvas 2D (`canvas2d/columns.ts`) reduce each pixel column to its first, last,
min and max, never an average, so a peak between two points of one column is still drawn. The
11 000-step cap still applies: on a chart wider than 5 500 CSS px, where two points per px would be
more than 11 000 steps, `promGrid` takes the next ladder entry.


### A minimum step and data intervals (#888)

A panel's `minStep` and a query's `dataInterval` (board spec v37, [ADR-0092](../../designs/adr/0092-a-minimum-step-and-a-data-interval.md))
are read by `stepLimits(panel, vars, texts)` (`boards/minStep.ts`):

| Result | What it is |
|---|---|
| `minMs` | the largest of the panel's minimum and every query's interval; 0 for none. Every slot of the panel has it, so the panel keeps **one step**: the least of the ladder that is at least the width's and at least `minMs` (45 s gives 60 s) |
| `scrapeMs` | each ref's own interval, an expression's the largest of the refs it names in the text it runs. None at 15 s, which is what the server takes without one |
| `bad` | the variables of the settings whose value is no duration from 15 s to 1 d (All and several values are none either). They set nothing, and the header says "$res isn't a duration from 15 s to 1 d: the step follows the width" (`PanelStepNote`) |

| Route | What is added |
|---|---|
| PromQL range and instant | `scrapeMs` (`scrape_ms`); the step is in `stepMs` already |
| LogQL range (frame, stream) | `minStepMs` (`min_step_ms`), since the server takes the step from the width, and `scrapeMs` |
| Log volume | nothing |

The minimum also bounds the baseline, the 3D layers, the zoom-out ladder and the coarse pass ([range store](range-store.md#a-minimum-step-and-a-data-interval)).
**A panel without the settings sends no new member**, and has the store entries of before.

A variable in a setting blocks the panel as one in its query does (`PanelRunInput.settings`, `variableBlock`): while it loads the
panel shows Loading, failed or unset "Set a value …", and nothing is sent. Its value isn't sent, unless the query names it too. It has a
chip in the filter bar (`panelTexts`), and an alert can't be made until it has a value (`addAlertBlock`). An alert made on the
panel has the panel's step as `planStepMs`, minimum included, and `scrapeMs` per query, an expression's the largest of its
inputs'. A setting changed later is no drift of a linked rule.

In the editor **Minimum step** stands beside Query language with the step of the answer that is shown ("Now one point per 1m"; a log volume's
own), and **Data interval** under each query (`StepFields.tsx`). A text goes to the draft on Enter, Escape, the save keys or when focus leaves the
field: `$r` on the way to `$res` would otherwise be a variable of the board. On a Logs panel they show only if they are set.

### Bars: one step per 4 px

Bars over time (saved vis `bars`, Explore's `vis=bars`, the log volume) can't be reduced per pixel as a line is.
`perStep(text, lang)` (`data/perStep.ts`) says whether every window of a query is `$__interval` or `$__rate_interval`, in a function that takes in all of it (`COVERING`); in doubt it is
false. If so, and for the log volume, they ask for fewer steps (#849, T07 §4.3): at most `barSteps(widthPx)` = (width − 100) / 4, the 100 px being the
value labels and margins at their widest. `chartGrid(…, true)` takes the first ladder entry that fits and sends it as `step_ms`.
LogQL has no `step_ms`: `useLogPanelRun` and `LogsPage` send `barSteps` as the `width_px` of the volume
(and of such a panel's probe), and the server's `LogGrid` picks the step.

Bars of any other query have the line's step, or a short peak between two bars would be lost, and `mergeBars` draws the highest of the
steps in each bar ([charts.md](charts.md)). `usePanelRuns` gives all of a panel's queries one kind of step (`PanelRunInput.perStep`).

| Steps asked for (step) | 300 px | 500 px | 1 200 px |
|---|---|---|---|
| 1 h, PromQL, growing window | 30 (2 min) | 60 (1 min) | 240 (15 s) |
| 24 h | 48 (30 min) | 96 (15 min) | 144 (10 min) |
| 7 d | 28 (6 h) | 84 (2 h) | 168 (1 h) |
| 1 h, PromQL, any other | 240 (15 s) | 240 (15 s) | 240 (15 s) |
| 24 h | 720 (2 min) | 1 440 (1 min) | 2 880 (30 s) |
| 7 d | 672 (15 min) | 1 008 (10 min) | 2 016 (5 min) |
| 1 h, log volume and growing LogQL | 12 (5 min) | 60 (1 min) | 240 (15 s) |
| 24 h | 24 (1 h) | 96 (15 min) | 96 (15 min) |
| 7 d | 28 (6 h) | 28 (6 h) | 168 (1 h) |

With a step of their own, a line and bars of one query have different query keys: a switch loads the bars and shows the line's
data, merged, until they are in. Never both in one chart. With the line's step a switch is a redraw.

## The key

```
['data', 'panel', tenant, id, text, vars, rank, kind, scrapeMs, stepMs, fromMs, toMs, baselineMs]   // a run
['data', 'panel', tenant, id, text, null]                                           // idle: nothing can be sent
```

The head is indices 0–8 (`PANEL_KEY_HEAD`). `rank` is the stable top-k statistic or null. `scrapeMs` is the query's [data
interval](#a-minimum-step-and-data-intervals-888), null at 15 s: another one has other rate windows, so its outcome is never the
placeholder. `baselineMs` is a bar chart's baseline offset in ms,
or null when the panel runs no baseline ([below](#the-baseline-run)); a LogQL panel's is always
null. `vars` is the JSON of the `panelVars` pairs. The idle
key is used while the run is blocked, the language or width is unknown, or the board's time is not
set; it is never enabled. The prefix `['data']` puts panels under the shell's refresh rule
([Client application › Routes](README.md#routes-adr-0017): every `['data']` key carries the
resolved window). `vis.kind` is not in the key: the result does not depend on it, so a
visualisation change is a redraw (`framePlan` of the same outcome), never a request, except to or from `bars` of a query whose step then differs (`perStep`, #849): that loads once.

### Placeholder and Loading

`placeholderData` keeps the previous outcome only when the previous key was a run key with the
same head and did not end in an error (`sameExceptWindow`): a time change, a zoom or pan commit
(#93), a relative refresh or a resize that changes the step keeps the chart mounted, with the
shimmer after 300 ms. A head change (query, variables, kind, tenant) shows `Loading` until the
result (#90). Another tenant's data never shows: the tenant is in the head.

### Freshness: the window epoch

The queries use `staleTime: Infinity`, so a result is fresh until marked. `BoardRunProvider` marks
every `['data', 'panel', tenant]` query invalid **without refetching**
(`invalidatePanelEpoch`: `invalidateQueries({queryKey, refetchType: 'none'})`) on the first render
with `timeReady` (a board open) and on every change of the resolved window (`fromMs:toMs`). The
mark is a layout effect, so it lands before the panels' passive effects move their observers to
the new keys. Then:

| Event | Requests |
|---|---|
| board open | each visible panel once (a cached result from an earlier visit is marked) |
| time change, including A → B → A | each visible panel once, cached or not; off-screen panels when they scroll in |
| scroll out and in, same epoch | none: a success clears the mark |
| Refresh now, absolute window | `refreshNow()` cancels and invalidates `['data']`: visible panels once; off-screen ones when they scroll in |
| Refresh now, relative window | the window moves: new keys and a new epoch, one request per visible panel; the refresh epoch moves too (`refreshNow`), so a store-backed panel refetches every held bucket |
| auto-refresh tick | `refreshTick`: every idle panel once, nothing cancelled; a moved window leaves the refresh epoch (the range store refetches only the head); a panel with a request in flight is skipped until it lands (below) |
| variable change | only the panels whose `vars` element changes (T07-013) |
| visualisation change | none; to or from bars with steps of their own (`perStep`), one |

Explore's keys keep their own freshness (#63); the epoch covers panel keys only.

### Auto-refresh never cancels a panel's request

`useAutoRefresh` (in the shell) calls `refreshTick()` every interval, on schedule. A tick never
cancels or supersedes a request in flight:

- `refreshTick` cancels nothing. Under a window the tick does not move it moves the refresh epoch
  and invalidates only the `['data']` queries that are not fetching (and not a panel run of another
  window, below); under a relative window it only moves the anchor, so every panel's key moves.
- Each panel runs on its own time (`usePanelTime` in `usePanelRuns`, one for all its slots;
  `boards/heldTime.ts`): the board's window, anchor and refresh epoch, except across a tick that
  finds the panel with a request in flight at its last render (a `['data', 'panel', tenant, id, …]`
  query fetching; the board's `createBusyPanels` keeps this per panel from one query cache
  subscription and notifies only the panel whose state changed). That panel keeps its
  time, so its key and its store view do not change and its request lands and shows; it takes the
  board's time at the next tick that finds it idle. Healthy panels refresh on every tick whatever a
  slow neighbour does. A change of the range, the zone or the URL's `tz`, and Refresh now
  (`clock.manual()`), always apply at once.
- Every board data, variable and log stream page request is bounded by `withTimeout`
  (`data/requestTimeout.ts`):
  60 s (`requestTimeout.ms`; twice the BFF's default `timeout_ms` of 30 s, so a server timeout
  reports its own error first). A request that has not settled by then is aborted and rejects with
  an `ApiError` `timeout`: the panel shows "The query timed out", and the next tick runs it again.
  The range store bounds its jobs the same way, so a stalled job never covers its buckets for good.
  For a panel's metric requests the limit counts from the request's start, not from its place in the
  scheduler's queue, and so it does for a LogQL frame's.

A LogQL stream panel's page in flight (its `LogPager`, outside TanStack) counts as busy too: the
run reports it to the board's busy store (`report`), so a tick keeps the panel's time and its pager,
and the page lands and shows. The pager's `queryLogs` calls take the same client timeout; a page
that times out shows the panel's error (the first page) or the end's error (a later page).
Dev builds count the skipped panels and the timeouts on `<html>` (`data-refresh-skipped`,
`data-request-timeouts`) and log each one. A chart's refresh follow still takes the board's window:
a skipped chart glides with the answer it gets, which ends at its held window, and fills the head
at the next tick.

### One fetch per identical request

Panels that send the same request at the same time share one fetch (`requestShare.ts`,
`requestShareOf(api)`): a PromQL range run that is not store-backed (a bar chart, a stat's
sparkline, a table, a histogram, a pie, a state timeline, a ranked top-k, a baseline) and an
instant run (an instant stat, gauge, bullet, table, bar chart, pie, bar gauge or histogram). The key is the full request (text, `vars`,
window, `width_px`, `step_ms`, rank; for an instant `at`, `step_ms`) with the tenant, its scope
epoch and the refresh epoch. Each panel keeps its own query and key; only the fetch is shared. A
shared range fetch goes through the scheduler and takes one slot; an instant fetch is shared the
same way but does not go through the scheduler. A panel's abort (scrolled out, a new key) rejects its own
wait; the fetch is aborted only when every panel waiting for it has gone. Only requests in flight
are shared: a settled answer is never kept, so a panel that scrolls in later, a Retry, the
editor's Run of the same text and a scope change always reach the server. Store-backed line runs
are shared by the [range store](range-store.md) instead.

### A refused request is asked for again (#813)

When the tenant's queries are at their limit the server refuses a query (429, `ApiError` `busy`).
`whenFree` (`data/whenFree.ts`) sends it again up to three times: after at least 0.5, 1 and 2 s, or
after `Retry-After` (`detail.hint.retryAfter`) when that is longer, at most 5 s, plus up to a fifth
so that panels don't come back together. The [range store](range-store.md) and every single request
use this one function:

| Request | Place it keeps while it waits | On screen |
|---|---|---|
| a panel's range or instant request and its baseline | the shared fetch (one retry for all who share it) and, for a range, its scheduler slot | a panel that waits for it is enabled (`isShown`: in the viewport, full screen or the editor's preview) |
| a LogQL frame's kind probe and volume | its scheduler slot | as above |
| a log list's page | the page in flight at its end | the panel is in the viewport |
| Explore's single range and instant requests, the log volume | its scheduler slot; an instant or the volume has none | while the page is open |
| the 3D comparison layers | their scheduler slot | the panel or Explore shows its run |
| a board variable's values (#826) | none: the lists load in spec order, one request per variable | the board (or the editor's preview) uses the list |

- So there are never more requests at a time. A new key or leaving the page aborts the wait.
- While it waits the query is still fetching: the panel shows what it showed before, or "Loading",
  and a tick skips it. After the last try the refusal is the panel's error.
- `onScreen` is read at the refusal, every 100 ms of the wait (`SCREEN_MS`) and at its end. When a panel
  leaves the screen its wait ends and its slot is free; when it returns, its query runs again, and a log list calls `LogPager.returned()`.
- Each try has its own 60 s limit; the waits don't count.
- A baseline is asked for again like the value, also once the value [shows](#the-baseline-run) (#828).
- Not asked again: log patterns (one call per baseline, T26-041, with their own Retry), completion, and alert rule tests and previews.

## The board's time on first open (IA-002)

The tenant loader (`app/router.tsx`) leaves a board URL with neither `from` nor `to` to the page
(no normalising redirect). `BoardEditor`'s first-open effect calls
`boardTimeInit({search, linkState, saved, savedRefresh, savedZone, nowMs, timeZone})`:

| # | Link state | URL has `from` or `to` | Saved time | Navigation |
|---|---|---|---|---|
| I1 | any | no | set | the saved time (through `contextReducer`'s `setRange`; a rejected one leaves the default) |
| I2 | any | no | none | the normalised default (`now-1h` to `now`) |
| I3 | a board link | yes | set | the saved time, unless the URL already holds it |
| I4 | otherwise | | | none |

The saved refresh and zone (board spec v13, the refresh-zone version, #294; `spec.refresh`,
`spec.timeZone`) apply in the same rows: in I1 and I2 unless the URL has its own `refresh` or `tz`,
and in I3 over the URL's (a saved zone `browser` removes `tz`); I3 navigates when any of the three
differs. So a board saved with refresh 1m and zone UTC opens at `refresh=1m&tz=UTC`, refreshing
every minute (`useAutoRefresh`) and showing UTC times. A viewer's later change of the interval or
the zone is the URL's, for the session; a reload keeps it, a board link reapplies the saved ones.

It makes at most one `replace` navigation (the time and the cleared link state), ticks the clock
when the window changes, and sets the target. `timeReady` latches while rendering once
`isTimeReady(target, params, search)` holds (the URL has `from` and `to`, and they are the
target's); until then every panel and the preview use the idle key, whatever the language, board
and query caches hold. The board query itself and the picker's metadata are not gated.

## Opening a board: what starts when (#649)

A board's first charts wait on three things besides their data: the board spec, the PromQL language
module (a panel plans no query until it knows the query's shape, `runKind`) and, for a line chart,
the chart engine. None of them waits for another any more:

1. **The route warm-up** (`app/chartWarmup.ts`). `main.tsx` passes `createChartWarmup()` to the
   router as `warmRoute`; the tenant loader calls it with each navigation's pathname before it
   awaits the session, so it runs beside `/bootstrap`, and the board and Query › PromQL
   loaders call it too, because a navigation inside the tenant (Boards → a board) does not run
   the tenant loader again. On a chart route (`/t/:tenant/board/:uid`
   or `/t/:tenant/query/promql`, `isChartPath`) it starts, once per page:
   - `preloadQueryLanguage('promql')` at once: the language chunk loads beside the session and the
     board fetch, and the panels' first render already has it (`useQueryLanguage` returns a
     settled language on the first render). A board is skipped only when a cached copy of it (the
     page's board query cache, `cachedBoardLanguages`; boards are not persisted beyond it) shows
     no PromQL panel (#752); a board never seen always starts it. Another language (LogQL) starts
     as its first panel mounts (`useQueryLanguage`) ([code splitting](code-splitting.md));
   - `startChartEngine()` (`engine/index.ts`) after the first paint (a frame callback, then a
     task): the engine module, the wasm, the render worker and the pool workers. The wasm is
     fetched at `priority: 'low'` (`wasm/integrity.ts`), so it does not hold back the board, the
     variable lists or the panel queries on a shared connection.
   Any other route (Boards, Logs, Alerts, Admin) starts nothing early, so a page without charts
   loads no engine
   ([PRF-009](../../designs/product/09-performance-contract.md#prf-009--core-bundle-size-and-lazy-loading)).
2. **The board fetch** and, when it answers, **the variable lists** (`variables/values`) and **the
   panel queries**, together: a panel waits for a variable only while that variable has no value
   (see Board variables below: a variable on All, its default or a URL value is ready at once).
   Nothing between the board's answer and the panels' queries waits for a frame or an observer:
   - the grid component renders directly once its chunk has loaded (`loadedGrid` in
     `BoardPage.tsx`; the board route starts the chunk as its own module loads, before the board
     fetch, #652), so the first render with the board does not suspend on `lazy`;
   - the grid measures its width in a layout effect before it mounts (`useGridWidth` in
     `BoardGrid.tsx`), so the panels mount at their own widths;
   - in the same layout pass the grid works out which panels meet the viewport, from its own box
     and their rows (`firstView` in `BoardGrid.tsx`, #652); only those render with the grid's
     first render, every other panel is a placeholder (see [Off-screen panels](#off-screen-panels-652)),
     so the first-viewport panels plan and send their queries before the rest of the board
     renders;
   - a panel measures its body width as the body attaches (`useElementWidth`), and its root is
     observed for the viewport as it attaches, with a synchronous check for a box already in view
     (`useInViewportRef`, `createVisibilityTracker`); both land in the one synchronous re-render
     after the mount commit, and the panel's query goes out from that commit. The observers'
     reports follow and change nothing when they agree.
   - that re-render runs each panel once (#652): nothing in it updates state while rendering. A
     PromQL panel's inactive LogQL run takes no width (`useLogPanelRun`: its `useStepWidth` gets
     `null` while inactive), and the shimmer's delay (`useDelayedFlag`) resets as its period ends
     rather than as the next one starts, since the render that enables a query already reports it
     fetching.
3. **The first chart frame** binds to the engine that is already up: `RoutingEngine.start()` is
   idempotent, so `createFrame` reuses the warm-up's boot and never loads the engine twice.

The engine's tiers and fallbacks are unchanged ([engine.md](engine.md), "The routing engine"):
WebGPU, then WebGL2, then the single-thread engine, then Canvas 2D; a page that cannot run the
engine, forces Canvas 2D or is off after three failures makes `startChartEngine()` a no-op and
requests no engine file. A boot that fails during the warm-up marks the session and logs its
category as a first frame's would, and the frames go to Canvas 2D.

## The range store (#304)

A PromQL range panel whose saved vis is `line` and that is eligible (no `@ start()` / `@ end()`,
not degraded) reads its data from the page's [range store](range-store.md): buckets of 256 grid points shared
across panels, pans and refreshes, requested with `step_ms`; a line panel also holds one window
either side, so a pan of up to one window paints in its first frame with no request. Its outcome
carries the visible slice (`result`, for the legend and every non-line consumer) and, for a line,
the held span (`held`) drawn with `fit` = the visible grid. Stale held spans are hatched. The panel
host carries `data-store` (`held`, `bypass`, `off`) and `data-rank`. Every other board range
request (bypassed and ineligible panels, baselines, LogQL frames and their volume) runs through the
same scheduler (at most 6 in flight). The key is unchanged; for store-backed runs the window epoch
below no longer forces a refetch: freshness is per bucket (a return to an earlier window is painted
from held data), Refresh now refetches every held bucket.

A cold board sends at most two requests per line text (the coarse pass and the fine one) until the
page is quiet: the flanks wait until no panel query has fetched for 1 s, and the zoom-out ladder
until the first press or zoom in a chart, a window key, or 5 s of quiet
([the context gate](range-store.md#the-context-gate-562), ADR-0075). A pan or zoom in those first
seconds, before its flanks are held, loads its window with the usual loading state instead of
painting from held data. A panel scrolled out while its visible answer is already arriving lets it
finish into the store, so scrolling back sends nothing again.

## Off-screen panels (#652)

A board grid renders a panel only once it nears the viewport
([T07-012](../../designs/technical/T07-scene-query-planner.md#t07-012--off-screen-and-collapsed-viewports-do-not-query)
v1 note, #652). Until then its grid cell holds a placeholder (`PanelSlot` and `PanelPlaceholder`
in `BoardGrid.tsx`): a `section` with the panel card's class and the panel's title as its `h3`,
with the panel's `data-panel` and `data-grid` (so a lookup by panel id finds the card and can scroll
it into view) and marked `data-panel-placeholder="<id>"`. The cell is react-grid-layout's, sized
from the panel's grid, so the panel replaces the placeholder without moving anything; sections,
collapse, drag and resize, and keyboard moves work on the same cells.

- **First render.** The grid measures its width and, in the same layout effect, which panels meet
  the viewport (`firstView`: the grid's top plus `y × (ROW + GAP)`, the panel's height
  `h × ROW + (h − 1) × GAP`). Those render at once; the others start as placeholders.
- **Near the viewport.** Each placeholder is watched by the grid's near observer
  (`createVisibilityTracker({ rootMargin: NEAR_MARGIN, seed: false })`, `NEAR_MARGIN` =
  `100% 0px`: one viewport height above and below; the observer resolves the top and bottom
  percentages against the viewport's height, not its width, so the lead is one height on narrow
  and wide windows alike, as `e2e:board-near-lead` checks at 600 × 1000 and 2400 × 800). Its first
  report, after the first paint, renders the panels already near; later ones follow the scroll. A
  rendered panel stays rendered (the grid keeps the ids, so a refused drop's fresh grid does not
  turn them back).
- **Added panels.** A panel that was not on the board at the grid's first render (Add panel,
  Duplicate) renders at once.
- **Fallbacks.** Without `IntersectionObserver`, or when the grid has no box at its first measure
  (jsdom), every panel renders, as before.
- **Limits.** A placeholder has no menu, tools or body, so in-page search finds only its title and
  Tab skips it; the near margin renders the panels below the viewport before the focus or the
  scroll reaches them. Querying does not change: a rendered panel still queries only while it is
  in the viewport (below).

## Visible-only queries (T07-012 v1)

`BoardRunProvider` owns one `IntersectionObserver` for the board (`createVisibilityTracker`: root
the viewport, `rootMargin` `0px`, threshold 0; no prefetch). Each `PanelFrame` observes its root
element as it attaches (`useInViewportRef`; a box already in the viewport is reported at once,
#649); a panel queries while it intersects the viewport or is at full screen, and the editor's
preview always. Without `IntersectionObserver` every panel is visible. A visible
line panel's flank and ladder requests (outside its window, #304) run behind its visible run at
prefetch and background priority. A collapsed
section renders no grid, so its panels mount nothing and query nothing. A panel scrolled out keeps
its request in flight (it fills the cache) and starts no new one.

`PanelFrame` writes its body width into the board's width store (`panelWidths.ts`); the dialog's
run reads it (`usePanelWidth`), so the preview sends the panel's width and shares its key. The last
known width stays in the store when the panel remounts (a refused drop resets the grid);
the provider reconciles the store with the board's live panel ids (`livePanels`), so a deleted
panel's width goes and a new panel that reuses its id starts without it.

### A panel that throws

Each `PanelFrame` stands in a `PanelBoundary`: an error thrown while a panel draws, in its hooks too, shows its frame with "This panel could not
be drawn." and **Try again**, and its menu, so that it can be edited or removed. The board and the other panels stay. A new panel object is a
new try, and `PanelRetry` in the frame finds others: it asks the panel's queries itself, under the same keys, and tries once per new answer, so
a panel that fails again never leaves its place. A widget, a log list and a panel whose queries are what throws are tried on a refresh, another
time or another pick. `reportCaught` (`app/caughtErrors.ts`, the root's `onCaughtError`) reports an error once per panel and message. The editor's preview has a boundary of its own, and so have both editors, whose fallback can close or remove the panel.

## Panel states (`panelView`)

First match; the text is from `messages.en-GB.ts`.

| Condition | View | Text |
|---|---|---|
| a pending kind (Pie, Map; PromQL or LogQL) | message `kindUnavailable` | "This chart type isn't available in this version yet." |
| PromQL, visualisation Logs | message `logs` | "A metric query has no log lines. Choose Auto or a chart." |
| blank text | message `empty` | "Add a query" |
| a referenced variable of a kind this version doesn't know, itself or one that waits for it | message `variableNewer` | "The variable ‹label› needs a newer version of the page. Reload the page." (no request) |
| a referenced variable whose selection is over 200 values or 65 536 bytes | message `variableTooMany` | "Too many values selected for ‹label›" (no request) |
| a referenced variable without a value (unset, waiting for another, or its list failed) | message `variable` | "Set a value for `$a, $b` to run this panel" |
| the language module failed | message `langFailed` | "PromQL support could not be loaded. Reload the page." |
| over 128 KB, or the server's 413 | message `refused` | `refusalText('queryTooLarge')` or `refusalText('tooLong')` |
| any other error | error | "Something went wrong", the `errorView` text and, for a query error with a position, " (line L, column C)"; Narrow when the error is about the window |
| no outcome yet, or a referenced variable's list is loading (the idle key) | loading | "Loading" |
| a string result | message `string` | "String result: …" |
| no series on any kind, an empty log volume, or a line or bars without a finite value, before the answer is whole | loading | "Loading" |
| the same in a whole answer | message `noData` ([No data](panels.md#no-data-888)) | "No data" |
| `framePlan` notice | message `noBuckets` (a heatmap with series, but no buckets) / `tooManyTimestamps` | Explore's texts |
| saved Bar chart, a series or scalar result | `category` ([below](#bar-chart-panels-173-part-3b)) | |
| LogQL | the LogQL rows ([below](#panel-views)) | |
| otherwise | frame | `framePlan(chooseVis(saved or auto, autoVis(planned, result)), …)` |

The client checks (the 128 KB pre-check and the referenced-variable hint) are hints made before a
request. The server is the authority: a 400 whose fields are all `variable.missing` gives the same
`variable` state with the server's names (in field order), and a 413 (`query.sent_too_large` with
`planned`, or `query.too_large_to_plan`) the `refused` state with the 64 KiB text. Positions in a
query error arrive as byte offsets into the raw text (the server maps them, ADR-0021 §3), so the
diagnostics use the identity map (T09-009). The line is 1-based, split on `\n`; the column counts
code points.

`framePlan` is computed once per result, vis, units and isolated series (`panelRun.ts` caches it
in a `WeakMap` keyed by the result, `${vis}|${JSON.stringify(units)}|${isolatedKey ?? ''}`), so a
panel's remounts, full screen and the preview reuse the same frame data, and a unit edit plans
afresh.

`panelView(run, panel.vis, title)` takes the panel's whole `vis`. A frame view also carries the
result (`result`, for the legend and isolation), its resolved `units` ([below](#panel-units-290)),
the panel's `thresholds`
(`panel.vis.thresholds ?? null`), `legend` (`panelLegend(panel.vis)`, [below](#list-legends-295)) and
`legendFormat` (`panel.vis.legendFormat ?? null`, [below](#legend-names-204)). On line and
bars its spec has `thresholds = thresholdLines(thresholds, spec.unit)` (the seam lines of
[ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md)); heatmap and stat specs
never carry them. `panelFrame(view, key)` is the frame with series `key` isolated (the cached
`framePlan` isolation, thresholds carried over), and `legendRows(result, legendFormat)` the legend
rows (`seriesRows`, cached per result and template).

### Bar chart panels (#173 Part 3b)

Board spec v3 (#173 Part 1, [the boards API](../server/boards-api.md#visoptions-v3)) stores the
kinds `barchart` and `pie` and their `vis.options`. Part 3b draws the bar chart on boards: a saved
`barchart` panel of a series or scalar result is a **category view** (`categoryView`,
`boards/panelRun.ts`) holding the panel's `barchartModel` (T22 §4.2,
[Categorical panels](panels.md)), with `data-panel-state="frame"` and `data-panel-vis="barchart"`.
The model is cached on every input: the result and the baseline result by object identity, then
the title, the rate, `vis.options` and `vis.thresholds` by their JSON, so a rename or an options
edit builds a new model and a remount (the Edit grid, full screen, the preview) reuses it. A
LogQL bar chart (the `logs-frame` path, or a stream panel's series phase) is a category view of
the metric answer, without a baseline. A string result is the `string` message.

**Auto is unchanged.** A board `auto` panel calls `autoVis` with the default set (`SHIPPED_VIS`),
on the stored spec and on the editor's draft alike, so row 11 never fires on a board and a stored
`auto` panel never switches to bars (T22 §4.5, owner): the bar chart is chosen in the editor.
Map-sync's `legacyAuto` ([T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md)
T24-099, #237) brings rows 8 and 11 to panels saved from then on.

**No kind is pending.** `PENDING_KINDS` (`boards/options.ts`) is empty since the pie left it in
#175 ([pies](panels.md#pie-and-donut-175)); the geomap left it in #234 Part 3
([below](#map-panels-234-part-1)). A kind added to the set again would be blocked before anything
is sent (`pre` = `kindUnavailable`) and listed in the editor only as a disabled option.

#### The panel body

`CategoryPanel` (`pages/board/PanelFrame.tsx`) renders `CategoryChart` with the model, the
panel's session toggles and the pick context `{surface: 'board', filters, origin, window}`:
the board's `f=` filters (`BoardFiltersContext`, provided by `BoardPage` from `useBoardParams`),
the Inspector origin of the panel and the Context window. The coverage meter's **Narrow** opens
Explore with the panel's query (`vis=barchart`), or zooms in when the panel has no Explore link yet
(T22-006). `onPick` decides with `barAction` and the panel applies it:

| Action | Effect, in order |
|---|---|
| `click` | `onInspect(target, source, returnFocus)`: writes the bar's selection and opens the Inspector on the `mark` target; then the filter toggle when the bar has a label pair (`setFilter`, a push) |
| `brush` | `onSelect(selection, 'brush')`: the keys are the selection, no Inspector |
| `clear` (an empty pick) | `onEmptyClick()`: the selection is cleared |
| `none` | nothing |

A table row's name button picks its row as a click. **Full screen** renders the same body with the
same toggles and actions; because the modal makes the Inspector inert, a click there closes the
dialog first, then inspects with focus returning to the panel's listbox (else the panel). A brush
and a clear act in place. The editor's preview has the pick context but no pick, and no table
toggle.

**Filters are interim** (T22-007): a click toggles `f=<label>=<value>` (a filter already holding
that pair is removed, any other value of the label is replaced) and the filter bar shows the chip,
but no panel query reads `f=` until #193, so nothing runs again. The query and vis stay the same,
so the Inspector stays open (T25-012). Bars without a label pair say why in the tooltip
(`barHint`).

#### The panel menu toggles

A category view's menu adds, after Copy query, three session toggles (`useState` in the panel,
never saved, shared with full screen):

| Item | Off / on | Effect |
|---|---|---|
| Show as table / Show chart | `table` | the `PanelTable` view (also Shift+T in the chart) |
| Show baseline ghost / Hide baseline ghost | `ghost` (PromQL only) | the dashed baseline outline; with no `baselineOffset`, a 1 d baseline run |
| Show anomalies / Hide anomalies | `anomaly` | the anomaly flag on the spec; the tooltip says there are no scores |

#### The baseline run

`usePromPanelRun` takes `ghost`. For a `barchart` panel the offset is
`baselineOffset(vis.options, ghost)` (the option, else 1 d with the ghost on, else none) and
`baselineMs = OFFSET_MS[offset]`, the key's last element; any other kind has none. With an offset
the panel's one query function sends the main request and the same body on the window moved back
by `baselineMs` (range: both ends, the same `widthPx`; instant: `atMs`), under one run controller
linked to the query's signal.

**The value first (#828).** When the main request answers before the baseline, the query function
puts the outcome in the query's cache with `baseline: 'pending'` and `comparing`, and goes on
waiting; the whole outcome replaces it, with the same `result` object.

- `run.fetching` is false meanwhile, so a chart that follows a refresh draws the value and no
  shimmer shows. The query itself is still fetching: an auto-refresh tick skips the panel
  (`usePanelTime`) and the baseline lands. Refresh now, a new key or an unmount abort it. So a
  value never shows with the baseline of another fetch.
- `comparing` is `'waiting'` while a refused baseline waits to be sent again. That is not a request
  in flight (`data/inFlight.ts`): the next tick aborts the wait and asks for both anew, so a busy
  server doesn't leave an old value on screen.
- On a refresh of a panel that shows a value with its baseline, the new value waits up to 5 s
  (`COMPARE_HOLD_MS`) for its own, and the earlier pair stays, so that the pair changes at once. After that the
  value shows and the comparison is blank until it lands: a comparison that always takes more than 5 s
  longer than its value blanks at every refresh. The board's other charts glide with the panel, and
  wait for it at most `FOLLOW_GATE_MS` (2.5 s). A new time range or offset doesn't wait, and the wait ends when the
  baseline is refused.
- Known: each tick starts the tries anew, so when the server refuses every baseline and asks for waits
  that are longer in all than the refresh interval, the comparison stays `pending`: there is no note, and only the
  readout says "Comparing with 1 d ago…". Showing the note then would make the panel jump whenever a busy server answers again.
- When the comparison shown last had failed (the same range and offset), the new value shows at once with `baseline: 'failed'`,
  so the note stays until a baseline answers.
- Stat, gauge and bullet specs keep `baselineOffset` with `comparison: 'out'` or `'failed'`: the tiles
  [keep the delta's room](panels.md#stat-tiles-in-a-grid-modes-and-the-delta-174) and, while it is out, the readout says
  "Comparing with 1 d ago…". A bar chart draws its bars, and its ghosts when they land; the axis never depends on them.
- With several queries the comparison is `pending` while one is out, and `failed` when one failed.

| Case | Result |
|---|---|
| the main request answers first | the outcome with `baseline: 'pending'`, then one of the two rows below |
| both answer | the main outcome with `baseline` = the shifted result; the bars carry its values (tooltip `baseline <v>`, the ghost, the meter's baseline completeness) |
| the baseline fails, or is still refused (429) after the last try | the main outcome with `baseline: 'failed'`: the panel never fails, the bars draw without a ghost and the note "Baseline unavailable: the shifted query failed." shows |
| the baseline is refused and the panel has left the screen | it stays `pending`; the outcome is stale then (`staleTime` 0), so both are asked for again when the panel returns; back before the value is in, the baseline is asked for again in the same fetch |
| the main request fails | the run controller aborts the baseline; the panel shows the main error as before |
| the query's signal aborts (a new key, an unmount) | both requests abort; the run rejects with the main request's `AbortError` (no error view) |

A late baseline after the controller aborted settles an unread promise. The offset is outside the
key's head, so a ghost toggle keeps the previous outcome as the placeholder. With neither the
option nor the ghost the panel sends one request, as before.

#### Bar chart options and a kind change (#173 Parts 3a and 3b)

The editor offers **Bar chart** after Stat (Part 3b). For a bar chart it shows Thresholds and
`BarchartOptionsField` (`pages/board/BarchartOptionsField.tsx`) in place of Legend: `errorAt(key)`
reads the field errors at `/vis/options/<key>`, and a change writes `{...vis, options}`, or drops
`options` when no key is left. The field edits a bar chart's `vis.options` (T22 §6.1): Reducer (Last, First, Mean, Min, Max, Sum, Count),
Category label (a text field, placeholder `Automatic`, trimmed; empty removes the key), Sort
(Value, descending; Value, ascending; Name; Query order), Orientation (Horizontal, Vertical),
Value labels (a checkbox), Min and Max (text fields: empty removes the key, a finite number writes
it, anything else shows `Enter a number` and writes nothing) and Baseline (None, 1 h, 1 d, 7 d,
28 d; None removes the key). An absent key shows its default; no key left gives `undefined`.
`errorAt(key)` (the validator's message) shows under its field; `readOnly` disables every field.

A kind change (`withKind`) keeps only the options the new kind allows **with a valid value**:
`keepOptions(kind, options)` keeps a key when `optionValueValid(kind, key, value)` holds
(`boards/spec.ts`: the validator's own shape and rules run on a one-panel board holding only that
key; a `language` is checked as for `mode: code`, a board list's `query` as for `mode: search`
and its `tag` as for `mode: tag`), then drops `max` when min ≥ max and `textMode`
when it is `value` with the `grid` layout. So a stat's `orientation: 'auto'` does not survive a
change to the bar chart (T22 §6.1).

`data-panel-state` on the panel's root is the view kind or the message state (`frame` for a
category view), and `data-panel-vis` the drawn vis of a frame or `barchart`. The completeness badge (`PanelNotices`: **Partial data** or **Warnings**,
labelled "`<badge>`: `<title>`") shows with any frame or message of an outcome and opens Explore's
`CompletenessNotice` in a popover.

### Board tags (#215)

Board spec v4 ([the boards API](../server/boards-api.md#board-spec)) adds the optional `tags`:
0 to 16 unique tags of `^[a-z0-9][a-z0-9_.:/-]{0,63}$`. The client accepts and keeps them, and
since #216 Part 2b edits them from the Edit toolbar's **Tags** button ([below](#the-tags-field-216-part-2b)).

- `checkBoardSpec` (`boards/spec.ts`) checks them as the server does, with the same pointers and
  keys: more than `MAX_BOARD_TAGS` (16) at `/tags` (`board.tags.invalid`), then each item against
  `TAG_PATTERN` (`board.tags.invalid`) and the earlier items (`board.tags.duplicate`), after the
  time and before the panels. The shared `invalid.json` rows and `v4-board-tags.json` hold the two
  suites together, the canonical form's SHA-256 included.
- The editor never drops them: every action rebuilds the draft from the previous one, and turning
  off **Save current time range** (`setTime` with `null`) removes only `time`. **Save refresh and
  time zone** (#294) is checked while the draft has `refresh` or `timeZone`; checking stores the
  session's interval and zone (`tz`, or `browser` without one) through `setRefreshZone`, and
  unchecking removes both. A tagged board opens,
  edits and saves with its tags unchanged.
- The en-GB texts are `field.board.tags.invalid` ("Use at most 16 tags of lower-case letters,
  digits and _ . : / -, each up to 64 characters") and `field.board.tags.duplicate` ("Use each tag
  once").

`canonicalJson` is unchanged: heads come canonical from the server, where `tags: []` is stored as
no key, and `setTags` deletes the key when the head has none (below). The list's `tags`, `applied`
and `tagsStale` members are read by the API layer
([board list pages](#board-list-pages-and-filters-216-part-1)).

#### The tags field (#216 Part 2b)

**State.** `setTags` (`boards/editorState.ts`, in `EDITS`, so refused while saving) writes the
draft's tags:

| Action | Draft |
|---|---|
| `setTags` with tags | `{...draft, tags: [...tags]}` |
| `setTags []`, the head has `tags` | `{...draft, tags: []}` |
| `setTags []`, the head has no `tags` | the `tags` key deleted, so typing the tags back out leaves the draft clean |

A save sends the draft as before; the client's `checkBoardSpec` rules above still run first.

**Adding** (`boards/tags.ts`, pure). `addTags(tags, input)` splits on commas and white space,
lower-cases each piece (the rule is lower-case only, so a typed capital never means another tag)
and adds the pieces in order. Empty pieces are skipped; it stops at the first piece that is not a
`TAG_PATTERN` tag (`invalid`), is already present (`duplicate`), or would be the 17th (`full`), and
returns that piece and the rest as `rest`, joined by `, `. `tagError(fields)` is a save's first
error at `/tags` or `/tags/<i>`.

**The field** (`pages/board/BoardTagsButton.tsx`, `BoardTagsField.tsx`). In Edit mode a **Tags**
button follows Add section: its visible text is its whole name, "Tags" or "Tags (n)" (no
`aria-label`), its tag icon is a mask in the board route's CSS (`Board.module.css`, not the kit
`Icon`), and it is disabled while busy. It opens a popover dialog "Board tags": the tags as 20 px
muted chips (`--size-list-chip`), each with a × (`Remove tag ‹tag›`), then "Add a tag" with its
help. Return, or a newly typed or pasted comma or white space (the input holds more separators than
before), adds through `addTags`; what cannot be added stays in the input, and editing it commits
nothing until the next separator or Return. It shows `field.board.tags.invalid`, `field.board.tags.duplicate` or "A board has at
most 16 tags", and the text clears on typing. Backspace in an empty input removes the last tag; a
×'s removal moves focus to the next ×, else the input; at 16 tags the input is disabled and its help
says why. Esc closes the popover onto the trigger.

**Errors.** `tagsUnsupported(f)` (`boards/fieldMessages.ts`) is `/tags` with
`board.json.unknownKey`: a server older than board spec v4 refusing the key. `saveFieldMessage`
reads it as "This server does not accept board tags yet", on the status line (where every
non-panel error already shows) and, through `tagError`, under the chips; any other tags error shows
its `fieldMessage` in both places.

### Widgets and the query typing (#198 Part 1)

Board spec v5 ([the boards API](../server/boards-api.md#widgets-text-and-clock-v5)) makes `query`
optional and adds the widget kinds `text` and `clock`. `PanelSpec` is the union
`DataPanelSpec | WidgetPanelSpec` (`api/types.ts`): a data panel has a `query`, a widget has none
(`query?: never`). Every reader of `query` takes a `DataPanelSpec` and gets one through
`isDataPanel` (`widgets/kinds.ts`), with no `!` and no cast, so `npm run typecheck` finds any new
reader that forgets the widgets:

| Reader | Takes |
|---|---|
| `usePanelRun`, `panelView`, `exploreHref`, `logPanelPath`, `withKind` | a data panel (`DataPanelSpec`, `DataVisKind`) |
| `PanelFrame` | any panel: a widget renders `WidgetFrame`, a data panel `DataPanelFrame` (today's body) |
| `PanelEditor`, `PanelPreview` | a data panel only: `BoardPage` opens the editor, and sets the edited run, only when `edit` and the selected panel `isDataPanel` |
| `updatePanel` (`editorState.ts`) | a `PanelPatch` of a data panel's title, query or vis; on a widget only the title applies |
| `boardVariables` (`variables.ts`) | the data panels' queries, then the Markdown Text panels' content (Part 3a, below) |
| `HttpApi` `toBoard` | the wire spec: a widget kind becomes a `WidgetPanelSpec`; a data panel without a query is a `badResponse` |

`checkBoardSpec` checks the v5 rules as the server does, in the same order and with the same
pointers and keys ([the widgets page](widgets.md#validation)); the client does not know which zones
exist, so `w-zone-unknown` is the one `invalid.json` row whose `client_fields` (none) differ.

### Text widgets and the widget registry (#198 Part 3a)

Part 3a draws Text panels and lets the board add and edit widgets through one registry
([the widgets page](widgets.md#text-widget-part-3a)).

**Add widget.** In Edit mode, `AddWidgetMenu` (`pages/board/AddWidgetMenu.tsx`) follows Add panel
in the toolbar ("Add widget") and in each section header ("Add widget to ‹section›"). It is a
`MenuTrigger` button listing the defs of `WidgetRegistryContext` by label, disabled while busy.
Choosing one dispatches `addWidget` with the def's `newVis()` and `size` (and the section's grid
from a section header). The reducer selects the new panel, so the widget editor opens.

**The reducer** (`boards/editorState.ts`):

```ts
type WidgetPatch = { title?: string; vis?: WidgetPanelSpec['vis'] };
| { type: 'addWidget'; vis: WidgetPanelSpec['vis']; size: { w: number; h: number }; grid?: GridRef }
| { type: 'updateWidget'; id: string; patch: WidgetPatch }
```

| Action | Rule |
|---|---|
| `addWidget` | Shares `addPanel`'s path (`addAt(s, grid, size, make)`): at `MAX_PANELS` it announces `board.fullPanels`; with no `firstFree(size)` cell `board.full`; a collapsed section opens; it adds `{id: nextPanelId, title: '', grid, vis}` and selects it. A data `vis.kind` changes nothing |
| `updateWidget` | `{...p, ...patch}` on a widget whose kind equals `patch.vis?.kind`, or with no vis in the patch; otherwise nothing changes |
| `updatePanel` | unchanged: on a widget only `title` applies |

Both are in `EDITS`, so neither applies while a save is in flight. The reducer needs no registry:
the caller passes the def's vis and size.

**The widget editor.** `BoardPage` keeps `dialogPanel` for data panels and adds `dialogWidget`: Edit
mode, a selected panel, `isWidgetPanel`, and a def for its kind in the registry. It renders
`WidgetEditor` (`pages/board/WidgetEditor.tsx`) with the def, the panel's pointer, the last save's
fields, the mirrored status line and `original`, the head's vis of the panel (undefined for a new
panel). `onChange` dispatches `updateWidget`, Remove panel `removePanel`, and Done `select(null)`.
Focus then follows the panel editor's rule (`focusAfterEditor`): the panel's menu, or Add panel when
the panel is gone. A widget's panel menu has Edit panel only when its kind has a def (Clock keeps
Duplicate and Remove; the board list has a def since #216 Part 2b). While the widget editor reports
a local field text it cannot write (`onLocalInvalid`), `BoardPage` holds it as `editorInvalid` and
refuses `save()`, from the Save button and ⌘S / Ctrl+S, with "Fix the highlighted field in the
panel editor first" and no request; it clears when the field is fixed or the editor closes
([the board list editor](widgets.md#the-board-list-editor-part-2b)).

**Text variables (T24-008).** `boardVariables` lists the data panels' references first, as before.
After them come the references in each Markdown-mode Text's `content`, in panel order and without
duplicates. Code mode and other widgets add none. A Text panel's body passes only the referenced,
set variables to the renderer (`textVars`), so a change to another variable renders no Text panel.

### Board list pages and filters (#216 Part 1)

The board list calls of `Api` (`api/Api.ts`) return pages, so a list can tell what the server
applied and whether it stopped early (T24 §5.7):

```ts
listBoards(tenant, signal?, f?: { q?: string; tag?: string }): Promise<BoardPage>;
listStarred(tenant, signal?): Promise<RefPage>;
listRecent(tenant, signal?, limit?: number): Promise<RefPage>;   // limit defaults to RECENT_LIMIT (5)
```

| Type | Members |
|---|---|
| `BoardPage` | `items` (`BoardListItem`: a `BoardSummary` with `tags`, `null` when not known), `truncated`, `applied` (`{q?, tag?}`, or `null` from an old server), `tagsStale` |
| `RefPage` | `items` (`BoardRef`), `truncated`, `applied` (`{}`, or `null` from an old server) |

`HttpApi` sends `q` only when it is non-empty and `tag` only when it is given (`GET
/api/dash/v1/boards?q=x&tag=a`), and `limit` on every Recent call. An **old server** (one before
the board search, #215) answers without `applied`; `HttpApi` checks each member with `Object.hasOwn`
(the generated types call them required) and decodes a missing `applied` as `null`, `tagsStale` as
0, an item's `tags` as `null` and a Starred or Recent `truncated` as `false`. The list modules then
treat the answer as of unknown coverage ([widgets](widgets.md#board-list)).

A **503** from any boards call (the configuration store is down) is `ApiError('unavailable')`
(#216 Part 2a; before, `unknown`): the Board list shows "The configuration store is unavailable",
and the view recorder still counts it as ambiguous, so a 503 `recordView` reconciles Recent as a
`network` or `unknown` failure does ([the view recorder](README.md)).

`StubApi` answers as the BFF: `q` matches when the ASCII-lower title contains the ASCII-lower `q`
or that equals a tag, `tag` when it equals a tag, and both must hold; most recently updated first;
the item tags are the spec's (`[]` for none); `applied` is the filter sent and `tagsStale` 0. Its
`truncated` is computed before the cut, as the BFF's: boards over 1 000, starred over 200, recent
over the limit.

`SidebarBoards` and the board header's star read `.items`; their query keys (`['boards', tenant]`,
`['starred', tenant]`, `['recent', tenant]`) are unchanged, so the invalidations of
`invalidateBoardLists` and `BoardPrefs` still reach them.

Board spec v6 ([the boards API](../server/boards-api.md#board-list-boardlist-v6)) adds the widget kind
`boardList`. `checkBoardSpec` checks its rules as the server does (the `bl-` rows of `invalid.json`
and `v6-board-list.json`, the canonical SHA-256 included). `mode` and `sort` are shared keys, so
their readers guard them: `textOptions` takes `mode` only when `isTextMode` (else `markdown`), and
`barchartOptions` `sort` only when `isChartSort` (else `valueDesc`).

### Map panels (#234 Part 1)

Board spec v7 ([the boards API](../server/boards-api.md#geomap-geomap-v7)) adds the data kind
`geomap`. `checkBoardSpec` checks its options as the server does (the `geomap-` rows of
`invalid.json` and `v7-geomap.json`); `groupBy` and `view` may be `null`, the same as absent.
`geomapOptions(o)` (`boards/options.ts`) fills the defaults: auto location, `last`, size by value
4–20, colour by group, no `groupBy`, circles, auto labels, clustering and wheel zoom on, and no
stored view (fit).

A map panel runs its query as any PromQL or LogQL frame panel does, and `panelView` routes it to
the map host (#234 Part 3, [geomap](geomap.md#the-map-panel-234-part-3)): after the blocked rows it
is `{kind: 'geomap'}` (the host draws loading and errors itself), or `notMetric` for a LogQL log
answer. `PanelRun` carries `placeholder` (the outcome is the previous key's) and `retry()` for the
host. The editor lists **Map** with the other kinds; it saves `{kind: 'geomap'}` with every option
at its default (there is no options fieldset yet), and shows Thresholds but no Legend. A save to a server older than v7 is refused
with `board.vis.kind.invalid` at the geomap panel's `…/vis/kind`; the board page shows that one
error as "This server does not support map panels yet" under the status line
(`saveFieldMessage`, `boards/fieldMessages.ts`), and the panel editor shows the same text at its
Visualisation field (`kindFieldMessage`). Every other field error, one under a geomap's
options included, keeps its own text: a v7 server never reports `geomap` as an invalid kind.

### Board variables (#289)

Board spec v9 adds saved variable definitions (`variables`, [the API](../server/boards-api.md#board-variables-v9)).
Their values are in the board URL only; nothing about a pick is saved.

| Module | Holds |
|---|---|
| `state/boardParams.ts` | `readBoardParams(rest, defined)`: `var-<name>` may repeat; a defined variable's values are decoded with the `$` escape and kept canonically encoded, distinct, in address order; `ALL_TOKEN`, `decodeValue`, `encodeValue`, `withVarValues` |
| `state/useBoardParams.ts` | `setVarValues(name, encoded \| null)`: a navigation (Back undoes it), refused with `url.tooLong` over the budget |
| `boards/variableQuery.ts` | `parseVariableQuery(lang, text)`, the server's `varquery.Parse` |
| `boards/resolveVariables.ts` | `resolveVariables(defs, address, lists, legacy)`: each variable's `VarState`, in spec order; `sortValues`, `selectionBytes`, `displayOf` |
| `boards/useVariableLists.ts` | the value lists and the states of a board |
| `boards/shownTitle.ts`, `boards/useShownTitle.ts` | a title or a description with the picked values (below) |
| `boards/variableBlock.ts` | what a panel's references block: missing, too many, newer, loading, empty |
| `boards/wideUses.ts`, `boards/wideLoader.ts` | where `.+` may stand for a list that can't be sent, and its loading ([below](#all-as-the-listed-values-888)) |
| `boards/textValue.ts` | what a typed text is sent as ([below](#text-variables-888)) |
| `boards/variablesSpec.ts` | the v9 rules, the server's `spec/variables.go` |
| `pages/board/VariablePicker.tsx`, `kit/ListBox.tsx` | the chip and the picker |
| `pages/board/TextVariable.tsx` | the field of a text variable |

**Titles** (SRF-080). `shownTitle(title, states)` writes what each `$name` has picked: a value, `a, b, c +4`, "All", or "…" while it
loads. Anything else stays as written: a variable that is unset, failed, waiting or too large, a macro, a name the
board doesn't know. Controls, line breaks and direction characters of a value become spaces, a variable's text has at most 60
characters and the title 200. An empty text of a text variable is "(empty)" in a title, and nothing in a description. Components call `usePanelTitle(panel)` or `useShownTitle(title)`, never `panel.title`; a title without a
`$` doesn't read the context, so it renders for no pick. As stored: the title fields, the board's title, a copy's title, links on
alert pages, the import screen. Without a component:

- **Announcements** get `shown`, the states of that moment, with the action (`keyOp`, `duplicatePanel`), so a text that was said doesn't change later.
- **Alert windows** open on `shownPanel(saved, states)`: the rule's title is the shown one, and its link, by panel id and query hash,
  doesn't depend on it.
- **A stat's own colour** comes from the stored title (`colourOf`), so another pick doesn't recolour the panel.

**Descriptions** (VIZ-152; `pages/board/PanelAbout.tsx`). The button stands in `PanelHeader` after the tools, outside `PanelTitles`;
`:has(> .about)` in `Board.module.css` ends the tools before it and lets the title row give way. Two texts, neither with a value in its
Markdown source:

- The hint and the fallback: `shownText(plainText(description), states)`. `plainText` takes the commonest marks off; the hint is cut to 300
  characters.
- The window: `renderMarkdown` with the policy `note` and `pickedWords(description, states)` as its variables, which it writes in after the
  parse ([Widgets](widgets.md#render-policies)). It is in the Text widget's chunk (`NoteText` of `TextMarkdown`), asked for on the first press.

Both say of a variable what a title does, but no name is cut, as it may stand in an address, and a list that loads leaves `$name`. A
description is no reference: `boardVariables`, the keys and alert rules never read it. `DescriptionField` is in both editors.

**The address and the `$` escape.** For a defined variable a bare `$__all` is All; any other value
that starts with `$` loses one `$` when read, and a literal that starts with `$` is written with one
more (`$__all` the literal is `var-node=$$__all`). The 1 to 200 code-point limit applies to the
decoded value, so the parameter may be 201. A variable the board does not define is read raw, as
before. The saved `default` uses the same encoding.

**Resolution** (`resolveVariables`, pure): a query variable that references an earlier variable
waits (`waiting{on}`) while that one is waiting, failed, too large or unset. While that one loads,
only a variable that needs its own list loads too (`selectionNeedsList`, #649): a query variable
with no address value and no usable default, which takes its first listed value. A variable whose
selection comes from the address or its default is ready at once, so the panels that send it do
not wait for any `variables/values` answer (All is its regex and never expanded, so it needs no
list, with or without `allValue`). Then the selection S: a constant's value; the decoded address values, over the saved
default, over the first listed value (`unset` when the list is empty); a single-select variable
keeps S[0]. S = All gives `{all: allValue ?? '.*'}`, never the expanded list. Otherwise
`{values: S}`, or `tooMany` when S has more than 200 values or `selectionBytes(S)` (UTF-8 bytes of
`JSON.stringify(S)`) is over 65 536: no request sends it. A list that failed gives `failed` unless S
came from the address or the default. A selected value the list no longer holds stays selected.
`display` is the value, `first +N` or "All"; Markdown Text panels show it (`displayVars`). Sorts:
`alpha*` by UTF-16 code units; `num*` by `Number()`, values that are not numbers last in code-unit
order; `none` as served.

An All with `allMode: 'listed'` is [its own case](#all-as-the-listed-values-888), and so is [a text](#text-variables-888).

**Lists** (`useVariableLists`): a custom variable's values, sorted, with no request. A query
variable's list is `api.variableValues(tenant, {lang, query, fromMs, toMs, vars, limit: 1000})`
under `['varValues', tenant, uid, name, lang, text, varsJson, range, fromMs, toMs]` (`range`: `load`, or
the time range's generation with its expressions and zone; `staleTime: Infinity`;
the fallback list below stands in for a placeholder). A list refused with a 429 is
[asked for again](#a-refused-request-is-asked-for-again-813) and is `loading` until then, so the variables and panels that
need it load too; after the last try, or on any other error, it is `failed` and the picker offers Retry. The request's `vars` are the earlier variables' values and, for a name the board does not define,
its URL value (such a name also has the legacy text chip). The key exists only once the variables
its query references are ready (a variable on its address value or default is ready while its own
list loads), so lists load in spec order and a dependent fetches again when a value it uses changes. `refresh:
load` keeps the window of the board's first ready render; `timeChange` takes the window again on
every change of the time range (`from`, `to`, the zone or the URL's `tz`: the picker, the window
keys, a brush, a zoom or pan commit), each change a new generation in the key, so a zone change
that resolves to the same milliseconds and a return to an earlier range fetch again, and not on an auto-refresh tick or Refresh now, which move a relative window
without changing the range (so a 30 s refresh sends no list request). While a list loads for a new
window only (the same query, the same earlier values), the variable keeps the newest list it had
(`previousList`, read from the cache), so its value, and the panels that send it, do not go back to
Loading; the lists are kept by content (a new answer with the same values, or a refetch, keeps
every state's identity), so the panels run once for the new window and not again when the list
lands. A list whose earlier values changed has no such fallback: it loads. Retry refetches; a new
key, a tenant switch or an unmount aborts the request in flight.

**Panels** read `BoardRunContext`: `vars` (the ready values), `states`, `displayVars` and `labels`.
A panel's key holds its `[name, VarValue]` pairs as JSON, so only the panels whose pairs change run
again (T07-013). A loading reference holds the idle key ("Loading"); a `tooMany` one shows "Too
many values selected for ‹label›"; a waiting, failed or unset one "Set a value".

<a id="all-as-the-listed-values-888"></a>

**All as the listed values** (#888, board spec v38). With `allMode: 'listed'` All is the values in the variable's list, so
`!~"$v"`, a line filter and a metric that has more values than the list all mean what the list shows. Such an All needs its list
(`selectionNeedsList`), and only what uses the variable waits for it.

| The list | `VarState` | What a panel does |
|---|---|---|
| 1 to 200 values, at most 65 536 bytes | `ready`, `{values}` in code-unit order: another order of the list is the same request | sends them, if the query with them fits (below) |
| more, or cut by the server | `ready`, `{all: '.+'}`, `wide`: how many are listed, 0 when a short list was cut | sends `.+` if every use in the panel is the whole value of a `=~` matcher, with a header note (`PanelWideNote`); else "Too many values selected for ‹label›" and no request |
| empty | `empty` | "No data", "‹label› has no values in this time range"; no request |
| loading; failed | `loading`; `failed` | Loading; "Set a value". Never the pattern |

- **The check** (`wideUse`) reads the planner mirrors' scanners (`varUses`, T16-034) and the matcher's operator: `!~".+"` finds only
  series *without* the label, and `|~ ".+"` takes every line. All queries of the panel count, expressions expanded, and a use in a
  minimum step or data interval never allows it (`wideInPanel`). The scanners are a chunk of their own, loaded for a list that can't be
  sent. Until it is there the panel shows Loading; if it can't be loaded the list is too many. `variableBlock` treats
  a `wide` variable that nobody checked as too many, so `.+` is never sent unchecked.
- **A variable whose query uses it** follows the same rules (`listInputs`): it gets the values, or `.+` where its query allows it, and
  waits for an empty one. The metric label values route takes no POST, so there a list also counts as too long when the query with it takes over
  7 KiB of the URL (`MAX_LIST_QUERY_BYTES`, `listQueryBytes`), the longest list first and only until the query fits; a log query goes as a POST form
  ([the server](../server/pulsusdb.md)). A list read for every value (`VariableList.every`) and one that can't be read (`waiting`, `tooLong`) say so in
  the picker, and a panel that needs the latter names the too long variable.
- **A query's own limit.** The planned query may have 65 536 bytes, and each use repeats the list: 200 values of 150 characters fit
  twice, not three times. The server refuses a longer one, and the panel names the variable that takes the most (`longVariable`). A panel that uses a variable which waits for an empty one names the empty one.
- **Faults first.** A variable that failed, is unset or too large, or still loads goes before an empty one, in one text and over a
  panel's queries (`mergeRuns`), so "No data" hides nothing.
- **Said**: the chip and titles read "All", while it loads and when it is empty too. The picker says what a long or an empty list does.
- **Alerts**: [what a rule watches](alerts.md#a-listed-all-888).

Without `allMode` nothing changes: the states, the requests and the store entries are those of before. Gates: `unit:all-listed`,
`unit:board-spec-all-listed`, `e2e:board-variables`.

<a id="text-variables-888"></a>

**Text variables** (#888, board spec v46; SRF-017, T07-031). The kind `text` has a `default` and `pattern` alone, and is ready at once.

| | |
|---|---|
| **Sent**, plain | `{values: [text]}`: the planner writes it as itself where texts are compared and quotes it in a pattern, `(?-i:(?:a\.b))` |
| **Sent**, `pattern` | `{all: '(?:text)'}`, `(?:)` for the empty one: written as it is in a pattern, and refused elsewhere by name. **One closed group**, so that no text joins the query's own expression: `web-$q` with `a\|b` is `web-(?:a\|b)`, and a `+` after it repeats the whole |
| **Not sent** | a pattern that isn't an expression of its own (`patternProblem`): a group or class that stays open, a `)` too many, a `\` at the end, nothing to repeat, and what the engines read apart (`\Q`, lookarounds, the flag `x`, `[` in a class). `VarState` is `failed` with `pattern`, the panel `variablePattern`; the field says which. What else is wrong with it stays in its group, and the server's refusal is on the panel |
| **The address** | `var-q=` is the empty text, no `var-q` the default. `readBoardParams` takes an empty value for the names in `texts` alone. What applies is always written, one history entry each |
| **Controls** | go (`cleanText`), in the field and out of an address |

`TextVariable` applies on Enter or on leaving the field and its Clear, never on a key; Escape puts back what applies. A pattern that isn't sent and `url.tooLong`
stay in the field with the reason. `VarState.text` marks such a variable for titles and [alerts](alerts.md#a-typed-text-888).

**The same query everywhere.** `wire/fixtures/plan/text.json` (`npm run text-plan-fixtures -- --write`) has hostile and random texts, what is sent for each, and the queries that the
stub's planner makes of them in every place of both languages. The Go suite plans them too, by the planners, the panel routes and an alert rule that keeps the text, and
checks with a reader of its own that nothing but the string that names the variable is another one, and that a pattern is one node of its expression. Gates:
`unit:text-variable`, `unit:text-variable-plan`, `unit:board-spec-text-variable`, `e2e:board-variables`.

**The bar**, in order: a chip per defined variable but constants, a field per text variable (spec order), the text chip of
each referenced variable the board does not define, the filters, `+ Filter`. A chip is a 28 px
field (its corner on the radius scale, VL-019): the muted label, the value (ellipsised), a chevron; Loading shimmers and is `aria-busy`;
waiting reads "Waiting for ‹label›"; failed "Values unavailable" and too large "Selection too
large; use All or narrow the search", each with the degraded state glyph. Its name is "Variable
‹label›: ‹display›" (`aria-haspopup="dialog"`, `aria-expanded`).

**The picker** (a `Popover` with a dialog "Variable ‹label›"): React Aria `Autocomplete` with a
`SearchField` (focus starts there) and the kit `ListBox` (virtual focus, `aria-activedescendant`).
Rows: All (with `includeAll`), the selected values the list does not hold, tagged "custom" (named
"‹value›, custom", shown whatever the search), up to 200 listed matches and then "N more, type to
narrow", and "Use ‹text›" when the search matches nothing. A truncated list adds "List truncated:
type a value". Single-select: choosing a row commits it and closes. Multi-select: rows toggle a
draft (All clears the rows, a row clears All); a value over 200 code points (listed or typed) is
never choosable, and when one more row would pass 200 values or 65 536
bytes the rows it would add, "Use ‹text›" included, are disabled and "Selection too large; use All or narrow the search"
shows, All staying enabled. **Apply** (or ⌘/Ctrl+Enter) commits the draft; Escape or a click
outside discards it; **Reset to default** removes the URL values; **Retry** refetches a failed list.
A polite region says "Loading values", "Values unavailable", "‹n› matches" and "‹n› selected".
Focus returns to the chip.

**The stub** plans structured values with the same contexts and regex position rules
(`api/stub/vars.ts`) and answers `variableValues` from its label values; the server's probe guard
is not mirrored (the fixture's `server_only` cases). `StubApi` imports the planner mirror on
demand (`api/stub/planners.ts`, started when a `StubApi` is made) and the variables mirror only
for a request with a structured value (`api/stub/varsCore.ts` `loadMirror`), so neither is in the
initial chunk.

Gates: `unit:board-params-multi`, `unit:resolve-variables`, `unit:variable-lists`,
`unit:variable-too-many`, `unit:board-variables-run`, `unit:variable-picker`, `unit:variable-query`,
`unit:board-spec` (TS), `unit:plan-parity` (TS) and `e2e:board-variables`; SRF-017 (subset),
IA-006, IA-022, T07-013, T07-031, T08-007.

### Panel units (#290)

Board spec v8, the units version ([the boards API](../server/boards-api.md#panel-units-v8)), stores
one unit per data panel in `vis.unit`: `{id}` with an id of the catalogue, or `{id: 'custom',
suffix}`. `checkBoardSpec` checks it as the server does (the `unit-` rows of `invalid.json`,
`v8-units.json`). The catalogue is `UNIT_CATALOGUE` in `src/vis/units.ts`, 19 ids in five groups:

| Group | Ids (runtime `Unit`) |
|---|---|
| General | `count` (`none`, SI prefixes), `none` (`plain`), `custom` (its suffix) |
| Time | `seconds`, `milliseconds`, `microseconds`, `nanoseconds` (`time` s, ms, us, ns) |
| Data | `bytes` (IEC), `bytesSI`, `bits` (SI), `bitsIEC` |
| Rate | `perSecond` (`/s`), `reqPerSecond` (`req/s`), `bytesPerSecond`, `bytesSIPerSecond`, `bitsPerSecond`, `bitsIECPerSecond` |
| Percent | `percent` (0–100), `percentUnit` (0–1) |

`unitOf(vis.unit)` is the runtime unit ([Charts › Numbers](charts.md#numbers-vl-012-t08-027)).
Every panel plan resolves its units with one pure function, `panelUnits(vis, kind, rateApplied)`
(T22-015), where `kind` is the drawn kind after Auto (`chooseVis`'s result, so an Auto histogram is
a heatmap):

| Stored `vis.unit` | Not a heatmap: `value` | Heatmap: `value` (bucket bounds) | `count` (heatmap counts) |
|---|---|---|---|
| absent | `/s` after the rate rewrite, else `none` | `none` | `/s` after the rewrite, else `none` |
| set | `rated(unitOf(u))` after the rewrite, else `unitOf(u)` | `unitOf(u)`, never rated | `/s` after the rewrite, else `none` |

`rated` (T22-017) makes `none` `/s`, a suffix `x/s`, and bytes and bits per second; time and
percent stay. `framePlan` uses `value` on line, bars and stat and `{unit: value, countUnit: count}`
on a heatmap; `barchartModel` (whose cache key now holds the resolved unit instead of the rate) and
`panelGeo` use `value`. The frame view carries `units`, and `panelFrame` isolates a series with the
same units, so a heatmap's bounds and counts survive isolation. A log volume frame (Bars on a log
query) and the log stream ignore `vis.unit`; Explore stores no unit and resolves
`panelUnits(undefined, vis, rateApplied)`, its output unchanged.

Every surface already formats from `spec.unit`: the Canvas 2D axes (ticks by `tickBase`), the
legend table and compact legend, the stat tile, tooltips, the frame's accessible text, the
Inspector's value (`7.77` with the unit `d` small) and the header chip (`unitLabel`: `in B/s`).
Thresholds stay in the raw base unit
([ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md)): a stat in seconds has a
threshold of `604800`, labelled in the unit; the editor's placeholders use the preview's unit.

**The picker.** `UnitField` (`pages/board/UnitField.tsx`) is the first field after Visualisation
for every data kind but Logs. It is a Select of **Auto** and the catalogue under its five group
headers (the kit `Select` takes `group` on its options and renders `ListBoxSection`s; the keyboard
skips the headers and type-ahead works across groups). Each option reads "name · example" in its
unit (`Bytes/s (IEC) · 1.5 KiB/s`); Custom has no example. Auto removes `vis.unit`; Custom writes
`{id: 'custom', suffix: ''}` and shows a Suffix field, invalid until typed (1 to 16 code points, no
spaces: "Suffix: 1 to 16 characters, no spaces", linked to the field; the draft's `checkBoardSpec`
blocks the save). When the preview's query was rated and the rewrite changes the unit, the field
says "Shown per second (B/s): the query is rated"; when the preview draws a heatmap (stored, or
Auto resolving to one: the editor passes the drawn kind), it says "Bucket bounds in B, counts per
second: the query is rated" instead, since a heatmap's bounds are never rated. A kind change keeps the unit (`withKind`).

**An older server.** A server before the units version refuses `vis.unit` with
`board.json.unknownKey` at the panel's `…/vis/unit`. The board page shows it as "This server does
not support panel units yet" (`unitsUnsupported`, `saveFieldMessage`), and so does the panel
editor's Unit field. A v7 binary cannot read a v8 head at all (`ErrSchemaTooNew`, 503).

### Legend names (#204)

Board spec v10, the legend-name version ([the boards API](../server/boards-api.md#legend-names-v10)),
stores an optional series name template per data panel in `vis.legendFormat`, such as
`{{instance}} select`. `checkBoardSpec` checks it as the server does (1 to 256 code points,
refused on a widget: the `legend-format-` rows of `invalid.json`, `v10-legend-format.json`).

`src/vis/legendFormat.ts` holds the rule (T22-018):

| Function | What it does |
|---|---|
| `renderLegendFormat(format, labels)` | each `{{label}}` (a label name, spaces allowed inside the braces) replaced by the label's value, `''` when the series has no such label; a value is inserted as it is (never read as a template, no `$&` patterns); a repeated placeholder is replaced each time; any other brace text (`{x}`, `{{}}`, `{{ 1x }}`, a lone `}}`) stays literal; when the placeholders leave nothing to read, `shownSeriesName(labels)` |
| `shownSeriesName(labels)` | `seriesName(labels)`, the full label set, or "(no labels)" when there is none or every value is empty: the one rule for the legend, bars, tiles, tables, tooltips and the Inspector |
| `displayName(labels, format)` | the rendered template, or `shownSeriesName(labels)` when `format` is null |
| `seriesNames(data, format)` | series key → shown name of a series frame, cached per frame and template; without a template only the series that have no labels to show, null when there are none |
| `namedHover(hover, names)` | the hover event with its rows renamed by key |
| `resultLabelNames(result)` | the result's label names, once each, in code unit order (the editor's hint) |
| `isLegendFormat(s)` | 1 to 256 code points |

Where it applies: `seriesRows(result, format)` names the legend table's and the compact legend's
rows; `ChartFrame` takes `legendFormat` and renames both engines' hover rows by series key, so the
tooltip and the crosshair slider's `aria-valuetext` read the shown name, and passes the names to
`targetOf` and `statTarget`, so the Inspector's point and value targets do too. A bar chart's
`categoryRows` and a map's `geoRowSet` take the template as the marks' base name (before the
category label, then T22-004's disambiguation), so the bar list, the mark tooltip, the table view
and its CSV cells follow. A heatmap names buckets, not series, and a log panel names none.

Only the shown name changes. Row keys, isolation, the Context selection and every sort tie-break
stay on the series key, so two series that render one name are two legend rows (sorted by name,
then key), two hover rows and two selectable series; a bar chart's equal names are told apart as
usual (`n1 select · job="a"`).

**The editor.** `LegendFormatField` (`pages/board/LegendFormatField.tsx`) is the last field of the
visualisation section for every kind but Heatmap and Logs. It is a text field "Legend name" with
the placeholder `{{instance}}`; typing writes `vis.legendFormat`, and clearing it removes the key.
Its hint, linked to the field, lists the label names of the preview's result ("Labels: instance,
job", at most 20 names, then `…`), or reads "Use {{label}}" before a result. An invalid template
reads "Use 1 to 256 characters."

**An older server.** A server before the legend-name version refuses `vis.legendFormat` with
`board.json.unknownKey` at the panel's `…/vis/legendFormat`; the board page and the editor show it
as "This server does not support legend names yet" (`legendFormatUnsupported`,
`saveFieldMessage`). A v9 binary cannot read a v10 head at all (`ErrSchemaTooNew`, 503).

### List legends (#295)

Board spec v11, the legend-list version ([the boards API](../server/boards-api.md#list-legends-v11)),
adds the legend mode `list` (VIZ-057) with an optional `placement` (`bottom`, the default, or
`right`) and `value` (`last`, the default, or `none`), both refused on another mode.
`checkBoardSpec` checks them as the server does (the `legend-` rows of `invalid.json`,
`v11-legend-list.json`).

`panelLegend(vis)` (`boards/legend.ts`) is the stored legend with its defaults: `{ mode: 'table' }`
with its defaults for no legend, `{ mode: 'hidden' }`, or `{ mode: 'list', placement, value, sort }`. A frame view's
`legend` is that value.

`LegendList` (`pages/board/LegendList.tsx`, `[data-panel-legend="list"]` with `data-placement`)
replaces the table and the compact legend at every panel height: one item per series, at most 50
(`LEGEND_ROWS`), each a 24 px button (`[data-legend-item]`, `aria-pressed`, `title` = the full
name) with an 8 px swatch dot in the series colour, the name (cut with an ellipsis) and, with
`value: 'last'`, the last value (`[data-legend-value]`, the same `LastValue` as the compact legend:
mono and muted, or `text` with a threshold state's glyph and name). There is no tint, no table and
no Legend table popover. The item isolates its series as a table row does, and while the crosshair
hovers, the values are the hovered ones.

| Placement | Layout |
|---|---|
| `bottom` | under the plot (`.frameStack` a column): the items wrap, `gap` 0 × 12 px, at most two lines (48 px), then the list scrolls; the plot takes the rest of the body |
| `right` | beside the plot (`.frameStack[data-legend-placement="right"]` a row): one column, 33 % of the body's width whatever its entries say, scrolling past its height; under 360 px of body it is at the bottom ([below](#the-legend-table-888)) |

Hover gives an item `surface-hover` (no transition); the isolated item has a 1 px `accent` inset
ring, and the focus ring is drawn inside the item. Under forced colours the isolated item has a
`Highlight` outline and the dot keeps its colour.

**The editor.** `LegendField` (`pages/board/LegendField.tsx`) is the Legend select: Table, List or
Hidden. With List it shows "Legend placement" (a SegmentedControl, Bottom or Right) and the
checkbox "Last value". Only non-defaults are stored: Table removes `vis.legend`, a list at the
bottom with the last value is `{ "mode": "list" }`, and a change of mode drops
`value`.

**An older server.** A server before the legend-list version refuses a list legend with
`board.legend.mode.invalid` at its `…/vis/legend/mode` (or `board.json.unknownKey` at a
`placement` or `value`); the board page and the editor show it as "This server does not support
list legends yet" (`legendListUnsupported`, `legendListRefused`, `saveFieldMessage`). A v10 binary
cannot read a v11 head at all (`ErrSchemaTooNew`, 503).

### The legend table (#888)

Board spec v41, the legend-table version ([the boards API](../server/boards-api.md#legend-tables-v41)), gives a legend
table a `placement` and `columns`, and a table or a list a `sort`. `panelLegend(vis)` fills in the defaults
(`DEFAULT_COLUMNS`) and puts the columns in the order of `LEGEND_COLUMNS`; `sort` is a `SortState` or null.

**Where it stands** is `legendLayout(box, legend)` (`boards/legend.ts`, pure): `{ place: 'beside', width }` or
`{ place: 'below', compact }`. It reads the stack's width and height and the number of columns, never a name or a value. For n
columns in W × H px:

```text
content = 156 + 96·n           a name's cell: padding 8, swatch 12, gap 8, text 120, padding 8
need    = content + 12         a thin scrollbar's room, always kept (scrollbar-gutter: stable)
beside  if content ≤ 0.56·W  and  W − 8 − need ≥ 280  and  H ≥ 128
width   = max(need, min(0.36·W, need + 160))
```

So it is beside from 552, 648, 793 and 965 px for one to four columns. A list at the right is `0.33·W` wide from W = 360. Otherwise the
legend is below, as without a placement. On a phone (a window of at most 480 px) it is always below. A box that isn't measured is
below. `useLegendLayout` keeps the width only for a legend at the right, so other panels don't draw again as they get wider, and reads the layout's own size in a
dialog that zooms open. The place is part of `structure`, the memo of the chart's size.

**`SeriesTable` with `beside`** has a fixed table layout: 96 px a value, the name the rest, both with an ellipsis and whole in the
row's `title`. Over the Last column the hovered time stands alone, without the sort arrow; its accessible name is the
whole "Value at hh:mm". It has no Select toggles (T25-016); the row of a selected series is highlighted. `useHeightLock` isn't used beside.

**The sort.** `PanelChart` keeps what was pressed on a header with the stored sort it was pressed over; once the stored one is another,
the press is dropped. Nothing is written. `useHeldOrder` keeps the rows in their places while the pointer, or focus that is
`:focus-visible`, is in the legend (table, list, chips and their popover): a refresh changes only the values. New series
come last until then.

**The editor.** `LegendField` offers Placement, Values and Sort by for `auto`, `line` and `bars`; `storedLegend` leaves defaults out. A change
between Table and List keeps the place and the sort. "Shown below…" is `belowBy`: the panel's width on the board (`usePanelWidth`, else the preview's) and its rows. A pie, a bar chart and a histogram ignore the three.

**An older server** answers `board.json.unknownKey` at `columns`, `sort`, or the `placement` of a table: "This server does not
support this legend setting yet" (`legendTableUnsupported`, `legendTableRefused`).

### Instant stat (#292)

Board spec v14, the stat-instant version ([the boards API](../server/boards-api.md#stat-query-type-v14)),
gives kind `stat` the option `queryType`: `range` (the default: a range query reduced to the
value, with its sparkline) or `instant` (`OPTION_KEYS.stat`, `option-keys.json`;
`board.options.queryType.invalid`).

With `instant`, `usePanelRun` runs the stat as `instant` whenever `runKind` would run it at all:
one `queryInstant` at the window's end (`atMs: toMs`, the panel's `stepMs`) under the panel key of
kind `instant`, so a refresh, a window change or a variable change is one instant query again,
and the range store is not used. The answer is `fromInstant`; `framePlan('stat', …)` takes the
first series' value, and `withGraphMode` sets `graphMode: 'none'` on the spec, so no sparkline is
drawn. A scalar query was already instant; Range leaves every other path unchanged.

**The editor.** `StatOptionsField` (`pages/board/StatOptionsField.tsx`, `[data-stat-options]`) is
a stat's "Query type" SegmentedControl (Range, Instant) with its hint. Instant stores
`options.queryType: 'instant'`; Range removes the key (and `options` when nothing else is left). A
kind change drops it (`keepOptions`).

**An older server.** A server before the stat-instant version refuses the key with
`board.json.unknownKey` at `…/vis/options/queryType`; the board page and the editor show "This
server does not support instant stat panels yet" (`statInstantUnsupported`). A v13 binary cannot
read a v14 head (`ErrSchemaTooNew`).

### Instant table

Board spec v25, the table-instant version ([the boards API](../server/boards-api.md#table-query-type-v25)),
gives kind `table` the stat's option `queryType` (`OPTION_KEYS.table`, `option-keys.json`;
T22-020). With `instant`, `usePanelRun` runs each of the table's refs as `instant`, as for an
instant stat: one `queryInstant` per ref at the window's end, again on every refresh, window or
variable change. `tableModel` builds the rows from the instant answers: one row per series (a
scalar one row), the reducers each reading the one sample, and `rows: time` read as series.

**The editor.** `TableOptionsField` leads with the same "Query type" SegmentedControl (Range,
Instant) and a hint ("The rows over the time range, reduced by each reducer" or "One row per
series at the end of the time range"). Instant stores `options.queryType: 'instant'`; Range
removes the key.

**An older server.** A server before v25 refuses the key on a table with `board.json.unknownKey`
at `…/vis/options/queryType`; the board page and the editor show "This server does not support
instant table panels yet" (`tableInstantUnsupported`).

### Instant bar charts, pies, bar gauges and histograms (#551)

Board spec v29, the instant-kinds version ([the boards API](../server/boards-api.md#bar-chart-pie-bar-gauge-and-histogram-query-type-v29)),
gives the kinds `barchart`, `pie`, `bargauge` and `histogram` the stat's option `queryType`
(`OPTION_KEYS`, `option-keys.json`; T22-020, T21-012). Implements
[T22-020](../../designs/technical/T22-value-categorical-and-table-panels.md) and the board side of
[T21-012](../../designs/technical/T21-time-and-distribution-panels.md); VIZ-090.

**The run.** `runsInstant(vis)` (`boards/options.ts`) is true for a panel of `INSTANT_KINDS` (stat,
table, gauge, bullet, bar chart, pie, bar gauge, histogram) with `queryType: 'instant'`.
`usePanelRun` runs such a PromQL panel as `instant`, and `refRanks` (`usePanelRuns`) gives every
ref no rank and no note: one instant query is one set (T07-032, ADR-0070).

| | `queryType` absent or `range` | `queryType: instant` |
|---|---|---|
| Request, key | `queryRange` through the scheduler; key `range` (with its rank) | `queryInstant(tenant, {query, atMs: toMs, vars, stepMs})` through the request share, as an instant stat; key `instant`, rank `null` |
| Value per series (bar chart, pie, bar gauge) | the reducer over the range | the answer's one sample (`reducedSeries`, `source: 'instant'`); the reducer stays in the spec, unused |
| Histogram | every sample pooled, `countBasis: 'samples'`, footer "Values pooled over …" | one value per series, `countBasis: 'series'`, footer "Values at HH:MM" (T21-012); `le` series give the bucket histogram at that instant (T21-060) |
| Bar chart baseline (ghost on, `baselineOffset`) | a shifted range request | one more instant request at `toMs − offset` |
| Stable top-k | `rank` for `topk`/`bottomk` (#549) | none: no `rank`, no rank or expression note; a saved `rankBy` is kept and applies again under Range |
| Comparison layers; refresh | offered; range refetch | none (as an instant stat); one instant query at the new `toMs` |
| Multi-query (refs A–D) | a range run per ref | an instant run per ref; an expression ref runs its expanded text instant |
| LogQL query | the log run | the same log (range) run, with the header note below |

Every instant request carries the panel's window length as `rangeMs` (`range_ms`, #563), so
`$__range`, `$__range_s` and `$__range_ms` are the board's window: `sum by (x) (increase(m[$__range]))`
draws one bar per `x`, the total over the window at its end. A query error shows as on an instant
stat.

**LogQL and language switches.** There is no LogQL instant route, so Instant is PromQL's.
`instantIgnored(vis, lang)` is true for a LogQL panel with `runsInstant(vis)`; such a panel runs
its range (log) query, and `PanelInstantNote` (`pages/board/PanelInstantNote.tsx`,
`[data-instant-note]`, the header badge's look) says "Over the time range: Instant is for PromQL"
beside the rank note, on the board and in the editor's preview. The note covers all eight
`INSTANT_KINDS`, so an instant stat, table, gauge or bullet on LogQL gets it too.

| Case | Editor | Run | Header |
|---|---|---|---|
| PromQL, instant | Instant enabled | instant | none |
| LogQL, absent or range | Instant disabled, LogQL hint | range (log path) | none |
| LogQL with a saved instant (or PromQL → LogQL in the editor) | Instant shown selected but disabled, LogQL hint; Range clears the key; the Reducer is editable; `queryType` is kept and saves | range (log path) | `data-instant-note` |
| LogQL → PromQL with `queryType: instant` kept | Instant enabled, the Reducer disabled again | instant again | none |

No rule checks the language, so a language switch never makes a save invalid.

**The editor.** `QueryTypeField` (`pages/board/QueryTypeField.tsx`, `[data-query-type-field]`) is
the first control of `BarchartOptionsField`, `PieOptionsField`, `BargaugeOptionsField` and
`HistogramOptionsField`: the "Query type" SegmentedControl (Range, Instant) and a hint. Instant
stores `options.queryType: 'instant'`; Range removes the key (and `options` when nothing else is
left). The panel editor passes the panel's primary language (`primaryQuery(panel).lang`); on LogQL
the Instant option is disabled (`SegmentedOption.isDisabled`) and the hint reads "Instant is for
PromQL queries; a LogQL query runs over the time range". On a bar chart and a pie, Instant
disables the Reducer (it is kept in the spec) only when the instant query runs: on a LogQL panel
with a saved instant the Reducer is what the range run uses, so it stays editable and
`queryType` is kept.

| Hint | Range | Instant |
|---|---|---|
| bar chart, pie, bar gauge | Each series reduced over the time range | Each series’ value at the end of the time range; the reducer is not used |
| histogram | Every sample over the time range, pooled | One value per series at the end of the time range |

**An older server.** A server before v29 refuses the key on these kinds with
`board.json.unknownKey` at `…/vis/options/queryType`; the board page (`saveFieldMessage`) and the
editor show "This server does not support instant bar charts, pies, bar gauges or histograms yet"
(`instantKindsUnsupported`, by the panel's kind, `INSTANT_V29_KINDS`). A v28 binary cannot read a
v29 head (503, `ErrSchemaTooNew`).

**Tests.** `unit:board-spec-instant-kinds` (`TestV29InstantKindsFixture`, `spec.test.ts`),
`unit:instant-kinds` and `unit:instant-ignored` (`options.test.ts`), `unit:query-type-field`,
the run tests in `usePanelRun.test.tsx` and `usePanelRuns.test.tsx`, `PanelFrame.instant.test.tsx`,
`PanelEditorKinds.test.tsx`, `itest:board-spec-old-binary` and `e2e:board-instant-kinds`
(`client/e2e/board-instant-kinds.spec.ts`, Chromium, on the `instant-bars` and `instant-pods`
transcripts).

### Grouped and stacked bar charts: the options (#434)

Board spec v30, the grouped-bars version ([the boards API](../server/boards-api.md#bar-chart-groups-v30)),
gives a bar chart the options `groupBy` and `groupMode` (`OPTION_KEYS.barchart`: `…, max,
groupBy, queryType, groupMode`; `option-keys.json`). Implements [T22
§4.9.2](../../designs/technical/T22-value-categorical-and-table-panels.md#492-board-spec-the-grouped-bars-version);
the model and the interim notice are in [grouped and stacked
bars](panels.md#grouped-and-stacked-bars-434).

**Values and defaults.** `barchartOptions` reads `groupBy` as a label name or `null` (absent,
`null` or `''`: ungrouped) and `groupMode` as `grouped` (the default), `stacked` or `percent`
(`OPTION_VALUES.barGroupMode`; any other value reads `grouped`). The histogram keeps its own
`groupMode` values (`OPTION_VALUES.groupMode`, `stack` and `overlay`), and `histogramOptions` reads
`overlay`, or else `stack`.

**Rules** (`barchartRules` in `boards/spec.ts`, the Go `barchartOptions`): `groupBy` `''`, not a
`FILTER_LABEL` name, or equal to a non-empty `categoryBy` is `board.options.groupBy.invalid`
("Use a label name other than the category label (a table: a column), or none."); `groupMode`
unlisted, or without `groupBy` (absent or `null`), is `board.options.groupMode.invalid` ("Choose a
listed mode; a bar chart needs Group by first."); a non-string `groupMode` is `board.json.type`.
`optionValueValid('barchart', 'groupMode', v)` checks a mode with a group label set, the key it
belongs to.

**Kind changes.** `withKind` and `keepOptions` keep valid values only: a change to a pie drops
both keys; to a histogram, `groupBy` stays and a bar `groupMode` goes; from a histogram, its `''`
and `stack` go. `keepOptions('barchart', …)` then drops a `groupBy` equal to a kept non-empty
`categoryBy`, and then a `groupMode` left without `groupBy`.

**An older server.** A server before v30 refuses either key on a bar chart with
`board.json.unknownKey` at `…/vis/options/groupBy` or `…/groupMode`; `saveFieldMessage` shows "This
server does not support grouped bars yet" (`groupedBarsUnsupported`, by the panel's kind: a
histogram's refusal keeps its own text). A v29 binary cannot read a v30 head (503,
`ErrSchemaTooNew`).

**Tests.** `unit:board-spec-grouped`: `TestV30GroupedBarsFixture` and `TestGroupedBarsRules`
(`server/internal/spec/validate_test.go`), the v30 fixture, its hash and the `grouped-bars-*` rows
(`boards/spec.test.ts`), the refusal text (`boards/fieldMessages.test.ts`), the kind changes and
`keepOptions` (`boards/options.test.ts`); `itest:board-spec-old-binary` (a stacked bar chart: the
old binary refuses `/panels/0/vis/options/groupBy board.json.unknownKey`, the new one saves).

### Field configuration: the spec (#421)

Board spec v31, the field-config version ([the boards API](../server/boards-api.md#field-configuration-v31)),
gives a line and a stat `vis.fields`: defaults and ordered overrides by name, regex, type or query.
Implements [T28 §6](../../designs/technical/T28-field-configuration-and-import.md#6-data--storage)
and T28-008; the resolver, the formats and the axes are in [Field configuration](fields.md).

**Shape and rules.** `visShape` (`boards/spec.ts`, the Go `fieldsShape`) types every member;
`checkFields` (`boards/fields.ts`, the Go `fieldConfig` in `server/internal/spec/fields.go`) runs
after the axes with the same order, pointers and keys: the kind (only `line` and `stat`), the
defaults (a stat refuses `min` and `max` there), the override count (at most 32), then per
override its matcher (`board.fields.match.invalid`, a member other than its `by`'s an unknown key,
a pattern refused by R1 to R7 `board.fields.regex.invalid`) and its properties (1 to 24;
`set.unit` by `vis.unit`'s rules; `decimals`, `min`/`max`, `noValue`, `displayName`,
`axisPlacement`, the last refused on a stat). `portableRegexIssue` runs the same rules in both
(`vis/fields.ts`, `fields.go`).

**Kind changes.** `withKind` keeps `fields` between line and stat through `keepFields`: on a
stat it drops `axisPlacement`, `defaults.min` and `max`, and any override left with no property;
any other kind drops `fields`.

**An older server.** A server before v31 refuses `vis.fields` with `board.json.unknownKey` at
`…/vis/fields`; `saveFieldMessage` shows "This server does not support field overrides yet"
(`fieldsUnsupported`). A later part's key inside `fields` keeps its own refusal. A v30 binary
cannot read a v31 head (503, `ErrSchemaTooNew`).

**Tests.** `unit:board-spec-fields`: `TestV31FieldsFixture`, `TestRegexCorpus` and
`TestFieldsRules` (`server/internal/spec/fields_test.go`), the v31 fixture, its hash and the
`fields-*` rows (`boards/spec.test.ts`), the refusal text (`boards/fieldMessages.test.ts`) and the
kind changes (`boards/options.test.ts`); `itest:board-spec-old-binary` (a line with field
overrides: the old binary refuses `/panels/0/vis/fields board.json.unknownKey`, the new one saves).

### A board of a newer server (#888)

A page that was open while the server was updated can get a board with keys it doesn't know. `BoardPage`
runs `isNewerBoard` (`boards/newer.ts`) on the head: a key it doesn't know, or a value that isn't in the list its rule asks, puts the bar
"This board uses settings of a newer version. Reload the page." above the panels. `NoWriting` then takes
`board.write` and `alert.rule.write` from what everything on the page may do (`HeldContext`), so Edit
board, the panel menu's edits, Shift+E, a link into Edit mode, Add alert, Promote thresholds, the
threshold handles and the linked rules' edits are off; Edit mode ends when such a head comes in. The
spec is kept as it came.

**A rule with a list asks `listed(values, v)`** (`boards/listed.ts`), never `includes`: that is what makes an unknown value a newer one, and
there is no other list of such members. `newer.test.ts` puts an unknown value in every member of the fixtures; a new free text goes to
`FREE` in `test/newerBoards.ts`, anything else fails there until its rule asks.

**What is drawn** is `drawnBoard(head)`: each panel without what this version's rules refuse, so nothing that draws ever meets an unknown
value. Such a panel has the note "Some settings need a newer version of the page" (`isCutPanel`). A threshold's unknown state becomes
`unknown`: its values are Unknown and no line, band or colour is drawn for it. So does the colour of a mapping that has something unknown in it. **What is left out
never makes a bad value a good one**: after a mapping whose match can't be read the later ones go too, and where a step, the reducer, the query type, the panel's unit or
a tile's own goes, or a limit that percents are of, the panel has no thresholds, nor a colour of a field that a state had hidden. **A cut panel judges nothing** (#423): where a key was unknown, anywhere in the panel, or anything under `vis.fields`
or `vis.thresholds`, `judgeNothing` takes out its thresholds, the colours, the value mappings and the thresholds of its fields and a state timeline's mappings, and a stat gets
`colourMode: 'none'`. The key may have changed what a value means, or say itself that one is bad. The figures and the note stay. Within a list of value mappings a match that nobody knows does the
same, an unknown colour is Unknown alone, and a key beside a mapping's members only goes. A line loses its mappings where anything of its fields is taken out: a text for all
would show for a series whose override went. A line and bars over time
keep their lines, whose values are what they are; so does a panel where only a value was unknown, such as a stat's `graphMode`. A new setting that gives a value a state or a
colour must be added to `judgeNothing`. This protects only pages loaded with it: a setting that judges is released after it, once open pages are reloaded. A panel of an unknown kind, with a query in an unknown
language, or that would lose a query, has `WidgetFrame` with the text of a pending kind and runs nothing (`isNewerPanel`). A variable of an
unknown kind is `failed` with `newer`, before its address and default are read; so is one whose list is in an unknown language or whose All
has an unknown meaning, when it needs them. Its chip's dialog has no list and no Retry, and a panel that uses it is `variableNewer`.

**The page learns of an update** (`app/serverVersion.ts`, #423). Each answer to a known user names the server's commit in `X-Pulsus-Version`; the gate
(`api/sessionGate.ts`) passes it on. The page has its own built in (`VITE_GIT_SHA`), and `make build` takes both from one checkout. When answers have come from
other commits for 2 minutes with none from its own, since servers are updated one after another, `UpdatedHint` shows under the header: "PulsusIX was
updated." with **Reload**, which asks first when there are unsaved changes. Once shown it stays while one server lags behind, and goes only after 2 minutes of answers of its own commit alone, as after a rollback. Its `role="status"` is always in the page, empty until then. A page without a commit, as on
the dev server, never shows it, and it makes no request of its own. Its code and texts are in the first chunk, because the server may no longer have the old page's others.

When a save meets such a version (409), `BoardConflict` offers **Keep editing** in place
of the overwrite, which would remove what this version doesn't know.

### Multi-query panels (#204)

Board spec v15, the multi-query version ([the boards API](../server/boards-api.md#multiple-queries-v15)),
lets a data panel hold 2 to 4 queries, refs `A` to `D`, in `queries` instead of its one `query`
(SRF-030). Each ref has its language, text and an optional legend name; a ref of language
`expression` is an expression over the others, such as `A / B`. `checkBoardSpec` checks them as the
server does (the `queries-` rows of `invalid.json`, `v15-queries.json`). A one-query panel keeps
`query`, so every older board loads unchanged; the editor writes `query` again when one query is
left.

`src/boards/panelQueries.ts` holds the helpers:

| Function | What it does |
|---|---|
| `panelQueries(panel)` | the refs in display order; a one-query panel is ref `A` |
| `primaryQuery(panel)` | the first ref that is not an expression: what Open in Query, Copy query and the language select use |
| `withQueries(panel, list)` | the editor's patch: `query` for one data ref (its legend name moves to `vis.legendFormat` when that is empty), else `queries` |
| `nextRef(list)` | the first free letter, or null at four |
| `expandExpression(expr, refs)` | T07 §4.14 v1: each reference to a ref becomes `"(" + text + "\n)"` |
| `refRuns(panel, texts)` | each ref with the text it runs (the run text, else the saved text; an expression expanded) |

**Expressions.** A reference is `A`, `B`, `C` or `D` as a whole word: not next to a letter, digit,
`_` or `:`, and not inside a `"…"`, `'…'` or `` `…` `` string or after `#` on its line. The newline
before each closing parenthesis ends any `#` comment at the end of the operand, so the rest of the
expression is never commented out: with A = `up # note` and B = `up`, `A / B` is sent as
`(up # note` + newline + `) / (up` + newline + `)` (`unit:expr-expand-line-comment`,
`wire/fixtures/expressions/expand.json`). An expression runs in the panel's language and is planned
by the server like any other query, so `A / B` beside A and B costs three requests
(`itest:planner-expressions`). An expression that names a ref the panel does not have, or another
expression, or no ref, does not run: the panel shows `Expression C: B is not a query of this
panel`, `Expression C: B is an expression; use queries only` or `Expression C names no query: use
A, B, C or D` (state `expression`). A label named `A` to `D` in `by (…)` would be read as a
reference; name such labels otherwise.

**The run.** `usePanelRuns` (`src/boards/usePanelRuns.ts`) calls `usePanelRun` for four fixed slots,
one per ref in the panel's order (a slot without a ref is inactive: it sends nothing and loads no
language), so each ref has its own key, placeholder, range store entry and request. `mergeRuns`
(`src/boards/mergeRuns.ts`) makes the panel's one run:

- one ref: its run, unchanged (every older panel runs exactly as before);
- a ref with a blank text is left out; with every ref blank, the first ref's run (Add a query);
- one ref left this way: its run unchanged (a scalar, a string, log lines, an error stay as they
  are); only a series answer takes that ref's own legend name;
- the first ref that is blocked or failed is the run shown (its message or error);
- otherwise, once every ref has an answer, one series result: each ref's series in ref order.
  Ref A keeps its series keys; B, C and D get theirs XOR a constant per ref, still 16 hex digits,
  so the same series from two refs is two series with two colours. Scalar and string answers are
  left out. A bar chart's baseline is merged the same way;
- an Auto panel of LogQL refs runs each on the stream path (the probe): their metric answers are
  merged the same way and drawn as a line; until each has answered the panel is Loading, and a
  ref that answers log lines makes the panel say `Log lines cannot be shown with other queries:
  use metric queries, such as count_over_time` (state `logLines`). The store's held span is not
  merged: the panel draws the merged result as it is.

**Names.** Each series of ref R is named by R's legend name, else the panel's `vis.legendFormat`,
else its label set; a name that two refs both give, a ref's own legend name included, gets ` · R`
(`{job="api"} · A`, `{job="api"} · B`). The name travels on the series (`SeriesFrame.name`),
so the legend rows, the tooltip and the crosshair text (`seriesNames`), a bar chart's marks
(`markNames`) and a map's rows read it.

**The editor.** Under Query language, `PanelQueriesField` (`pages/board/PanelQueriesField.tsx`)
shows today's Query field for one query, then **Add query** and **Add expression** (disabled at
four). With two or more, each ref is a block with its letter, **Move B up**, **Move B down** and
**Remove B** (the last data ref cannot be removed while an expression is left), its field (`Query
B`, the PromQL or LogQL editor, or `Expression C`, a text field that runs on Enter or when focus
leaves it) and its **Legend name B** (clearing it removes the key). Each ref runs on its own
field's Run rules; the dialog holds the run texts of every ref (`RunTexts`), so a run of B leaves A
as it ran. A new ref runs nothing until its first run. Removing refs down to one makes the ref
left ref A of the one-query form with the text it last ran, so a draft it has not run is not run. The language select changes every data ref.
With two or more queries the Logs visualisation is disabled (a log panel has one query). The
panel's own Legend name stays: it names the series of refs without one.

**Limits.** 2 to 4 refs per multi-query panel; one language per panel; an expression names only
data refs (no expression over an expression); expressions are evaluated by PulsusDB from the
expanded text (T07-030, operand reuse, comes with the parser design).

**An older server.** A server before the multi-query version refuses `queries` with
`board.json.unknownKey` at the panel's `…/queries`; the board page shows it as "This server does
not support multiple queries yet" (`queriesUnsupported`, `saveFieldMessage`). An older binary cannot
read a v15 head (`ErrSchemaTooNew`, 503).

**Tests.** `unit:board-spec-queries` (Go and TS, same fixture and hash), `unit:expr-expand-line-comment`
(`boards/panelQueries.test.ts`), `unit:panel-merge` (`boards/mergeRuns.test.ts`), the board and
editor cases of `pages/board/BoardPanelsQueries.test.tsx`, `itest:planner-expressions`
(`server/internal/gateway/expressions_test.go`) and `e2e:board-two-queries`
(`e2e/board-queries.spec.ts`, the `queries-*` transcripts).

## Thresholds, legends and stat tiles (#64 Part B)

Board spec version 2 adds two optional members to a panel's `vis`
([Boards API](../server/boards-api.md#board-spec)):

```json
"vis": {
  "kind": "line",
  "thresholds": { "direction": "above", "steps": [{ "value": 1.5, "state": "degraded", "label": "SLO" }] },
  "legend": { "mode": "hidden" }
}
```

`client/src/boards/spec.ts` checks them with the server's rules, order, pointers and keys: a
`number` shape kind (a finite number; the editor's draft can hold `NaN`, which is
`board.json.type`), then direction, 1–8 steps, a value of 0 or `MIN_THRESHOLD_ABS` (1e-9) ≤ |v| ≤
`MAX_THRESHOLD_ABS` (1e15), no duplicate value, state, label and legend mode.

### The evaluator (`vis/thresholds.ts`)

The one threshold evaluator of the client (T02-018 in the interim client): the legend highlight,
the stat chip and the threshold labels all use it.

| Function | Rule |
|---|---|
| `crosses(t, s, v)` | above: v ≥ s.value; below: v ≤ s.value; false for NaN; ±Inf compare normally |
| `crossed(t, v)` | the most severe step v crosses (watch < degraded < failing); ties go to the furthest (above: the largest value; below: the smallest) |
| `stateOf(t, v)` | null without thresholds; `unknown` for null or NaN; `ok` when nothing is crossed; else the crossed step's state |
| `nextStep(t, v)` | above: the smallest value > v; below: the largest value < v; for null or NaN, the first step in the direction; null when every step is crossed |
| `displayText(t, s, unit)` | the label when it has a non-space character, else `≥ <value>` (above) or `≤ <value>` (below) |
| `thresholdLines(t, unit)` | the seam lines: finite steps in spec order, labelled with `displayText` |

### The panel body

`PanelChart` renders by the drawn vis (`view.vis`):

| Vis | DOM |
|---|---|
| line, bars | `.frameStack[data-legend]`: the chart cell, then the legend when `legend` is `table` and there are rows: `[data-panel-legend="table"]` (`SeriesTable` with its columns, Mean, Max and Last by default, at most `LEGEND_ROWS` = 50; `data-placement="right"` [beside the chart](#the-legend-table-888)) or `LegendCompact` (`[data-panel-legend="compact"]`) |
| stat | `.statStack[data-stat-stack]`: the chart cell filling the body, and `[data-stat-threshold]` over it as the subline (with `data-crossed` when the value crossed a step). The chip is the header's tag, `[data-stat-chip][data-state]` (`StateGlyph` variant `tag`), when the panel has thresholds ([Panels › Stat tiles](panels.md#stat-tiles-282-part-2a)) |
| heatmap | the chart alone: no legend; thresholds are ignored |

- **Layout.** `useLegendLayout(legend)` observes the stack's content box (one `ResizeObserver`): the
  table from `size.board-legend-table-min` (240 px) and while not yet measured, compact below. The
  stack fills the body, so the legend's own height never changes the layout. A 4-row panel is
  compact; 6 rows and up have a table.
- **First frame (#90).** The stack is measured once when it attaches (in the commit), and a line
  or bars chart mounts only then, so the layout is final before the chart is sized. In the same
  commit the chart cell's size goes into the panel's size memo, which the chart pre-sizes from: a
  chart under a legend, or a stat's full-body chart, is sized once and draws in its first frame.
- **Compact.** One chip per series (`[data-legend-item]`, 24 px tall, `title` = the full name,
  `data-series` = its colour index + 1) with its swatch, name and last value; "Legend table"
  (`[data-legend-table]`) opens the same table in a popover dialog named by the caption. The chip's
  look is in [Panels › Legend chips](panels.md#legend-chips-282-part-2a).
- **Isolation and sort.** `isolatedKey` and the sort are `PanelChart` state: never saved, never in
  the URL, and no request (the frame is `panelFrame(view, key)`). The isolation applies only while
  the rows still have the key.
- **Highlights.** `cellState(v)` is `stateOf(thresholds, v)` limited to watch, degraded and failing;
  mean, max and last are highlighted: `td.stateCell[data-state]` with the glyph (`aria-hidden`) and
  the hidden state name.
- **Stat.** `v = statValue(view.data)` (finite, else null). The chip is `unknown` for no value, the
  crossed step's state, or `ok`; the text is the crossed step (in its state's colour, `data-crossed`)
  or the next step (muted), as `<glyph> <displayText>`. `panelHealth(view)` is that chip state for a
  stat frame with thresholds, else null.

## Panel chrome and the health status line (#282 Part 2a)

The board's look ([VL-004, VL-017 and VL-019 as amended](../../designs/product/08-visual-language.md),
[Visual design](visual-design.md)):

| Element | Look |
|---|---|
| Panel (`.panel`) | `surface-1`, 8 px corners, `elevation-card` (its ring replaces the border; the 1 px border is transparent and draws in `CanvasText` under forced colours) |
| Header | 36 px (`size.board-panel-header`): the title (13 px semibold), the unit, the stat tag, the completeness badge (4 px corners); the tools fade in over `motion.quick` on hover and focus |
| Failing stat panel | `data-stat-state="failing"` and the failing StateEncoding class: `elevation-state`, a ring and a glow in the failing colour (`failing-glow`). Under forced colours a 2 px `CanvasText` border. The ring encodes health together with the tag's glyph (VL-007); no other state has a ring |
| Edited panel (Edit mode, `data-selected`) | a 3 px `accent` outline at 1 px offset |
| Dragged panel | `elevation-3` |
| Grid | 12 columns of 40 px rows with 12 px gaps (`size.board-gap`; `GAP` in `boards/layout.ts`). Saved boards keep their grid units, so an 8-row panel is 404 px tall (was 432) |
| Page | 12 px between the bar, the status lines and the grids; notices are `surface-2` with 6 px corners, no dashed border |
| Edit toolbar (`[role=group][data-mode="edit"]`) | a `surface-2` tray, 8 px corners, 4 px padding and gap; the Tags chips have 3 px corners |

**The health status line.** In the bar, after the Context summary, `<span data-board-health>` shows
the failing glyph ■ (`aria-hidden`, the failing colour) and "1 panel failing" or "n panels failing"
in `text-muted` 12 px; nothing when none is failing. It is not a live region: each panel's tag
carries its own state.

Each mounted board panel (`DataPanelFrame`) calls `useReportHealth(panel.id, panelHealth(view) ===
'failing')`: it reports when the value changes and forgets the panel on unmount. `BoardPage` owns
`useBoardHealthStore()`: the reports are a `Map` in a ref, and the count is state that changes only
when the number of failing panels does. So the line counts the panels **in view**: a collapsed
section's panels are unmounted and do not count until it is expanded, and full screen and the
editor preview render the body without the frame, so they never report a second time. A
`PanelFrame` without the provider (outside a board) reports nothing.

**The quick presets.** The header's time control shows the 15m, 1h, 6h, 24h and 7d presets inline
from 1280 px wide (IA-020 as amended): a SegmentedControl named "Quick range", each option named by
its visible label, then its full range ("1h (Last 1 hour)", so the name starts with what is shown,
WCAG 2.5.3). The current range's preset is checked, none for any other range;
choosing one sets `from=now-<range>&to=now`. The trigger still opens the time range dialog.

### The editor's Thresholds and Legend

`ThresholdsField` and the Legend field ([list legends](#list-legends-295)) follow Visualisation (and the Unit field, #290). Every vis edit is one `updatePanel`
of a `vis` built from `panel.vis` by spread, so a kind change keeps the thresholds and the legend.
A kind change goes through `withKind(vis, kind)`, which also keeps only the `vis.options` keys the
new kind allows (`keepOptions`, the `OPTION_KEYS` table) and drops the `options` member when none
is left, so the draft stays valid. A stored pending kind (Bar chart, Pie) shows in the
Visualisation select as a disabled option: the select names it, and it cannot be chosen for another
panel;
Legend Table and the last threshold's removal delete their member (the saved spec has no key).
**Add threshold** starts at `{ direction: 'above', steps: [{ value: 0, state: 'degraded' }] }`, then
adds the largest finite value + 1 (above) or the smallest − 1 (below); it is disabled at 8.

Each Value field keeps its own text. On every change the trimmed text is matched against
`^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$` and stored as its number, or as `NaN` with the local
error "Enter a number"; a number outside the range is stored as typed and shows the range error at
once. Either local error replaces the save error under the field. The draft's `checkBoardSpec`
stops the save on `NaN` (`board.json.type`) or the range (`board.thresholds.value.range`), so
nothing invalid is sent. The text is re-seeded only when the value changes from outside and the text
does not already read as it. Rows are memoised by index, so a keystroke renders one row
(`bench:rooms-long-tasks` "board editor, 8 thresholds").

To keep opening the editor out of one long task, the Thresholds and Legend fields mount in the
animation frame after the dialog, and the threshold rows then appear two per frame; a row added
after that renders at once. `PanelChart` is memoised, so an edit to one panel, or opening the
editor, does not render the other panels' charts and legends again.

## Event markers

A board reads its event markers once per resolved window, for every panel (#64 Part C, INT-031,
[ADR-0023](../../designs/adr/0023-chart-event-markers.md)). The annotations come from Postgres
through `Api.listAnnotations` ([Annotations API](../server/annotations-api.md)); the chart draws
them ([Charts › Event markers](charts.md#event-markers)).

`useBoardEvents(tenant, enabled)` (`src/boards/boardEvents.ts`) is one `useQuery`:

| Option | Value |
|---|---|
| `queryKey` | `['data', 'events', tenant, fromMs, toMs]`: the resolved window, under the `['data']` prefix |
| `queryFn` | `api.listAnnotations(tenant, { fromMs, toMs }, signal)`: `GET /api/dash/v1/annotations?from&to` (no `limit`: the server's 500) |
| `enabled` | `timeReady && allPanels(spec).length > 0` in `BoardPage`: the top grid and every section, collapsed ones included |
| `staleTime`, `refetchOnWindowFocus`, `placeholderData` | `0`, `false`, `keepPreviousData` |

It returns `{ markers, truncated, failed }`. The items become `EventMarker`s
(`{ id, atMs: at, endMs: end_at, kind, title: text }`), sorted by `(atMs, id)` and memoised on the
data, so every panel gets the same array. `failed` is a rejection that is not an abort; it carries
no markers. Outside a board (`BoardEventsContext`'s default, `NO_EVENTS`) there are none.

| Trigger | Events request |
|---|---|
| Board open | One, once the board's time is ready |
| Window change | A new key; the old request is aborted, and the old markers stay until the new ones arrive |
| Refresh now, absolute window | `refreshNow` cancels the in-flight `['data']` queries, then invalidates `['data']`: the request is aborted and made again |
| Refresh now, relative window | A new key, as a window change |
| A panel scrolls in or out | None |
| Failure | The notice "Events could not be loaded."; no markers; the panels are unaffected |

The panel queries keep their own rules: the window epoch of `BoardRunProvider` marks only
`['data', 'panel', tenant]`, so the events query is not part of a panel's request count.

`BoardPage` provides the result through `BoardEventsContext` and shows
`<p role="status" data-board-events-notice>` above the grids: "Events could not be loaded." when
`failed`, "Showing the newest 500 events in this time range." when `truncated`, and empty
otherwise. `PanelChart` (`PanelFrame.tsx`) reads the context and passes `markers` to its
`ChartFrame` as `events`, on line, bars, heatmap and stat panels (stat draws none), and in the full
screen view and the editor's preview. The stub (`StubApi.listAnnotations`) has no annotations.

## Open in Query

`exploreHref(tenant, panel, search, run.expanded)`: for PromQL,
`/t/<tenant>/query/promql<board time>&q=<expanded>` plus `&vis=<kind>` unless the kind is Auto,
Logs or Pie (a bar chart opens `vis=barchart`, #173 Part 3b); for LogQL, `/t/<tenant>/query/logql<board time>&q=<expanded>`, and null without
`expanded` (a stream panel's is its pager's `planned`, `streamMeta`). For PromQL `run.expanded` is
`planned.expanded` of the **current key's own** response: the data the key was fetched under
(`PanelOutcome.key`, compared with `sameKey`) and not a placeholder, or, after an error, the
rejection's `detail.planned`. Without it (gated, blocked, a first fetch in flight, a placeholder
from a previous key, an error without `planned`) the link is null: the menu item is disabled and
the header tool is a disabled button with the same name. A same-key refetch (Refresh under an
absolute window) keeps the link.

## The panel menu

Edit panel, **Duplicate**, **Remove**, **Open in Query** (a React Aria `MenuItem` with `href`,
routed through the app's router) and Copy query; a bar chart adds its three toggles
([above](#the-panel-menu-toggles)). Duplicate and Remove dispatch `enterEdit`, then
`duplicatePanel` (the copy at `firstFree` of the same grid, title "`<title>` (copy)" cut to 200
code points, announced in the live region) or `removePanel` (focus then moves to Add panel); both
are disabled while a save is in flight.

A widget's menu has **Edit panel** when its kind has a registry def (Text, #198 Part 3a), then
**Duplicate** and **Remove** (T24-002): no Open in Query, Copy query or Full screen. A duplicated
widget keeps its `vis` and has no `query`.

## The panel editor's Query field (§3.8, §4.4)

For PromQL the Query field is `PanelQueryField`: the metric picker, the Run hint, **Run query**
(disabled while the editor chunk is loading, or while read-only; enabled with the fallback), Explore's `PromQLEditor` (label
"Query") and one status row (a field error, or "Press Shift+Enter or Run query to update the
preview."). Typing changes the draft (`updatePanel`) per change; the dialog's **run text**
(`BoardPage` state `editRun`) is what the preview and the panel behind run:

| Event | Run text | Requests |
|---|---|---|
| dialog opens on a panel | its saved text | none new (shared key) |
| typing | unchanged | none |
| Run, Shift+Enter, Mod+Enter, text differs | the text | one, shared |
| same, text equal | unchanged | `cancelQueries` then `invalidateQueries` on `['data', 'panel', tenant, id]`: abort and rerun |
| focus leaves the field, text differs | the text | one |
| dialog closes | cleared: the panel runs its draft text | one if the last text did not run |

Escape inside the editor is the editor's: it closes the completion list, or moves focus to Run
query; the field stops it from reaching the dialog, so a second Escape (on Run query) closes the
window (T09-004). The Run keys render the run synchronously (`flushSync`), so the preview shows it
in the next frame. The editor view mounts one animation frame after the field, so opening the
dialog, or switching a panel to PromQL, does not create it in the same task
(`bench:rooms-long-tasks`). Choosing a visualisation (#864) draws
the preview in the next frame; the chosen kind's fields and the panel behind the dialog follow, each
in a later render (`useDeferredValue`), and the query pane and the fields are memoised, so a run's
progress in the preview does not draw them. Until they follow, the old fields stay as they are, and
an edit of them is dropped. New run texts reach the panel behind at once. `PromQLEditor`'s inner host is a tab stop that delegates focus into
its shadow root and on to the text: the dialog's focus containment walks the light DOM only, so
without it Tab would skip the editor. For LogQL the field is
`PanelLogqlField`: the same layout without the picker, Query › LogQL's `LogQLEditor` from
`useLogqlModules` (placeholder `explore.logs.placeholder`), and a completion source made by
`editor.createLogSource({api, queryClient, tenant, window})` once per editor, api, query client and
tenant (T09-014; the window is read at each lookup). Both fields take their run rules (the draft
ref, the Run keys through `flushSync`, the run on leaving, the Escape guard) from
`useQueryFieldRun`. A language change keeps the text, so the field and the run follow it. A Run of
the same text also adds one to `editRun.seq`, which reaches the edited panel and the editor as
`runSeq`: a LogQL stream preview's new pager.

### When an import fails (#147)

If the editor chunk fails to load (`modules.editorFailed`), either field (PromQL and LogQL) is
`QueryFallback` (`pages/explore/QueryFallback.tsx`), a plain text area, with "The query editor
could not be loaded. Reload the page to try again." Run query stays enabled, and Shift+Enter or
Mod+Enter run it, unchanged text included; the field's other run rules (`useQueryFieldRun`) hold
too, and it is read-only while the board saves. A language-only failure (`modules.failed` without
`editorFailed`) shows the alert, never the text area: the editor that loads later keeps the text.

A field whose imports failed runs the edited panel (the preview and the panel behind) degraded:
`PanelQueryField` reports `modules.failed` through `onDegraded`, `BoardPage` keeps it as
`editRun.degraded`, and both runs get `PanelRunInput.degraded`. Without a loaded language a PromQL
query then goes to the range route (`runKind(text, null, true)`), so a scalar draws as a flat line
and a string literal gets the server's range error; errors carry no editor diagnostics. Other panels
keep their `langFailed` state. The 128 KB refusal (T09-015) and blank text still send nothing.
LogQL runs need no language, so `useLogPanelRun` ignores `degraded`.

| Field modules | Field | Alert | Run query | Edited panel's run |
|---|---|---|---|---|
| loading | loading placeholder | — | disabled | as before |
| editor mounted, nothing failed | editor | — | enabled unless read-only | as before |
| editor failed (language loaded, pending or failed) | `QueryFallback` | yes | enabled unless read-only | degraded |
| language failed, editor pending | empty placeholder | yes | disabled | degraded |
| language failed, editor mounted | editor | yes | enabled unless read-only | degraded |

Tests: `PanelEditorFallback.test.tsx` (B1: the editor fails, the PromQL text area runs on Run
query and the three Run keys), `PanelEditorFallback.bothFailed.test.tsx` (B2: both imports fail,
the edited panel runs degraded on the range route; the 128 KB refusal sends nothing) and
`PanelLogqlField.fallback.test.tsx` (the LogQL text area, Meta+Enter included).

While the board saves or discards (read-only), the editor is read-only (`EditorState.readOnly`
through a compartment, `aria-readonly`), the metric picker is disabled, and Run query, the Run keys
and the run on leaving the field do nothing, so nothing typed can be lost or run.

## LogQL panels (#67)

`usePanelRun(a)` calls both hooks on every render: `usePromPanelRun(a, !logql)` and
`useLogPanelRun(a, logql)`, and returns the active one's run. The inactive hook has an idle key,
starts no pager and loads no language (`useQueryLanguage(null)`), so a PromQL-only board never
imports LogQL. Nothing is planned in the browser (ADR-0021 §2): the panel sends its raw text and
`vars = Object.fromEntries(panelVars(text, vars))` (`{}` included). The saved vis picks the path
(`logPanelPath`):

| Vis | Path | Requests |
|---|---|---|
| Auto, Logs | stream | a `LogPager` (`useLogPager`): `queryLogs` pages of `limit` 1 000, the first without `cursor` |
| Bars | `logs-bars` | under the panel key: `queryLogs({...req, limit: 1})` (the kind probe) and `queryVolume(req)` in parallel |
| Line, Heatmap, Stat | `logs-frame` | under the panel key: the kind probe only |

`req` is `{query: text, fromMs, toMs, widthPx, vars}`.

### The stream path

The pager input is `{tenant, query, vars, fromMs, toMs, widthPx: step.widthPx, direction}`, with
the width held per grid step (`useStepWidth`), and its generation
`${refreshEpoch}.${runSeq}.${driftSeq}`. `streamInput(enabled, held, next)` is the run the panel
holds, set while rendering on every render: visible (or full screen, or the preview) → the next
run; scrolled out → the next run only when it has the held run's `logPagerKey` and generation
(T07-012: the pager and its lines are kept), else none. A null run disposes the pager (its
requests abort). So a new window, text, variable, direction, refresh (`refreshEpoch`), Run of the
same text (`runSeq`) or drift's Run again (`driftSeq`) is a new pager: at once on screen, on
scrolling in off screen. The panel behind its open editor (`editing`) holds none; the preview owns
one, and Done gives the panel a new one. The order, wrap and `driftSeq` are the hook's state, not
saved and not in the URL; the order, wrap, minimap, prettify and dedupe start from the saved
display below, and a changed saved value (a save, or the editor's draft) resets them.

### Saved log display (#298)

Board spec v12, the log-display version ([the boards API](../server/boards-api.md#log-display-v12)),
gives kind `logs` four `vis.options` keys (`OPTION_KEYS.logs`, `option-keys.json`):

| Key | Values | Absent means | Rule |
|---|---|---|---|
| `wrap` | bool | false | — |
| `order` | `newest`, `oldest` | `newest` | `board.options.order.invalid` |
| `rowLabels` | 1 to 8 (`MAX_ROW_LABELS`) unique label names (`FILTER_LABEL`) | none | `board.options.rowLabels.invalid`, at the list |
| `level` | `tag`, `none` | `tag` | `board.options.level.invalid` |

`logDisplay(options)` (`boards/logDisplay.ts`) is them with the defaults, `order` as the pager's
`direction` (`oldest` is `forward`). `useLogPanelRun` starts its `dir` and `wrap` state from it,
and resets both when the saved pair changes (the "seen" pattern while rendering); the panel's
toolbar changes only that state. The `PanelStream` also carries the saved `rowLabels` and `level`
to `LogStream`:

- `rowLabels` → `RowLabels`, after the timestamp: `name=value` for each name the row's stream
  has, in order (`[data-log-labels]`, muted, monospaced, at most 40 % of the row, each value cut
  with an ellipsis); nothing when none is present. Explore passes none.
- `level: 'none'` → no gutter and no tag; the level name stays as screen-reader text.

**The editor.** `LogDisplayField` (`pages/board/LogDisplayField.tsx`, `[data-log-display]`) is the
Logs panel's fieldset "Log display": the Order SegmentedControl (Newest first, Oldest first), the
checkboxes Wrap lines and Show level, and the text field "Row labels" (comma-separated; parts
trimmed, empty parts dropped) with its hint. Each stores only non-defaults; when none is left the
`options` member goes. A kind change keeps none of them (`withKind`, `keepOptions`).

**An older server.** A server before the log-display version refuses the keys with
`board.json.unknownKey` at `…/vis/options/<key>` of a Logs panel; the board page and the editor show
"This server does not support saved log display options yet" (`logDisplayUnsupported`,
`logDisplayRefused`, `saveFieldMessage`). A v11 binary cannot read a v12 head (`ErrSchemaTooNew`).

### Saved minimap and prettify (#370)

Board spec v16, the log-view version ([the boards API](../server/boards-api.md#log-view-v16)), adds
two bools to `OPTION_KEYS.logs`, without a rule (a wrong type is `board.json.type`):

| Key | Values | Absent means |
|---|---|---|
| `minimap` | bool | true: the minimap column (T26-001) |
| `prettify` | bool | false: Prettify JSON off (T26-009) |

`logDisplay` gains `minimap` and `prettify`; `useLogPanelRun` starts its `minimap` and `prettify`
state from them with the order and wrap (the same "seen" key), and `PanelStream` hands them and
`setMinimap`, `setPrettify` to `LogStream` (the Display menu's items). `LogDisplayField` adds the
checkboxes **Show minimap** (stores `false` only) and **Prettify JSON** (stores `true` only). A
server before v16 refuses either key with `board.json.unknownKey`, read as the saved log display
text above (`LOG_OPTION_POINTER`). A v15 binary cannot read a v16 head (`ErrSchemaTooNew`).

### Saved dedupe (#372)

Board spec v17, the log-dedupe version ([the boards API](../server/boards-api.md#log-dedupe-v17)),
adds `dedupe` to `OPTION_KEYS.logs`: `off`, `exact`, `numbers` or `signature` (`OPTION_VALUES.dedupe`;
absent means `off`); another value is `board.options.dedupe.invalid` ("Choose Off, Exact, Numbers or
Signature."). `logDisplay` gains `dedupe` (`dedupeModeOf`), `useLogPanelRun` starts its `dedupe`
state from it with the others, and `PanelStream` hands `dedupe` and `setDedupe` to `LogStream` (the
Display menu's Dedupe section). `LogDisplayField` adds the **Dedupe** select, storing only a value
other than Off. A server before v17 refuses the key with `board.json.unknownKey`, read as the saved
log display text above. A v16 binary cannot read a v17 head (`ErrSchemaTooNew`).

### Saved patterns view (#376)

Board spec v33, the log-patterns version ([the boards API](../server/boards-api.md#log-patterns-v33)),
adds `mode` and `patternBaseline` to `OPTION_KEYS.logs`: on a Logs panel `mode` takes
`OPTION_VALUES.logMode` (`lines`, `patterns`; absent means `lines`) in `widgetOptions`, so a text
widget's `markdown` is `board.options.mode.invalid` there; `patternBaseline` (after `dedupe` in
`OPTION_ORDER`, a string) takes `prev`, `1d` or `7d` (`OPTION_VALUES.patternBaseline`; absent means
`7d`), another value `board.options.patternBaseline.invalid` ("Choose a listed baseline.").
`logDisplay` gains `mode` (`logModeOf`: only `patterns` is Patterns) and `patternBaseline`
(`patternBaselineOf`: `prev` and `1d` kept, else `7d`); `useLogPanelRun` keeps both as session state
started from the saved display (a saved change resets them, as dedupe), and `PanelStream` hands
`mode`, `setMode`, `patternBaseline`, `setPatternBaseline` and `patternsApi` (the page's `Api`) to
`LogStream`. `LogDisplayField` adds **Show** (a segmented control) and **Baseline** (a select),
storing only a value other than Lines and 7 days earlier. A server before v33 refuses either key
with `board.json.unknownKey` (`LOG_OPTION_POINTER` knows `mode` and `patternBaseline`), read as the
saved log display text above. A v32 binary cannot read a v33 head (`ErrSchemaTooNew`).

While the panel shows Patterns, `PanelFrame` reads the shown baseline's entry of the pager's
`PatternCache` (`usePatternEntry(run.stream?.pager ?? null, run.stream?.patternBaseline ?? '7d')`,
called on every render) and the header badge is `patternsCompleteness(entry)` in place of the
pager's: it appears when the answer arrives, with no pager event, and there is none while it loads,
after an error or for the `pipeline` answer. Full screen mounts another `LogStream` over the same
pager, so its patterns are not asked for again.

The view (`PanelView` kind `stream`) is `LogStream` with `prefetchRows` `PANEL_PREFETCH_ROWS` (50),
so a board of log panels loads one page each until a reader scrolls near an end. While the panel's
full screen is open its body shows "Shown at full screen" (`streamHidden`), so one pager has one
list. A first page that fails is the panel's error (`firstPageError`); later pages and drift are
`LogStream`'s sentinels. The completeness badge reads `streamMeta(state).completeness` (the
merged notices of the pages), and `expanded` `streamMeta(state).planned?.expanded`.

### The frame path

One TanStack query under `panelRunKey(tenant, id, {text, vars: JSON.stringify(panelVars(…))},
path, stepMs, window)` (kind `logs-bars` or `logs-frame`), with PromQL's options: the window epoch,
the refresh, the placeholder across a window change, and the preview sharing the key. Its function
is `fetchLogFrame(api, tenant, req, path === 'logs-bars', signal)`:

1. One inner `AbortController` follows `signal` (a listener added once, removed when the fetch
   settles).
2. Bars: the volume starts at once; its rejection is always handled.
3. The probe; a rejection aborts the volume and rejects.
4. A metric answer (`kind: 'series'`) aborts the volume: `{result: fromRange(probe), logKind:
   'series'}`.
5. A log answer without volume: an empty series result, `logKind: 'streams'`.
6. A log answer with volume: `{result: fromRange(volume), logKind: 'streams', volume}`; the
   volume's rejection rejects.

Every outcome has `planned: fromLogqlPlanned(probe.planned)` (the LogQL facts, `valueType`
`unknown`, no rate or histogram facts).

### Panel views

After the blocked and error rows (`empty`, `variable`, `refused` as PromQL's):

| Path | Answer | View | `data-panel-vis` |
|---|---|---|---|
| stream | no pager, or pending | `loading` | |
| stream | `streams` | `stream` | |
| stream | `series`, Auto | frame `line` of `fromRange(state.series)` (cached per answer) | `line` |
| stream | `series`, Logs | message `logs`: "A metric query has no log lines. Choose Auto or a chart." | |
| `logs-bars` | `streams` | frame `volumePlan(volume)`, thresholds, legend, `volume: true` | `bars` |
| `logs-bars`, `logs-frame` | `series` | frame of the saved vis (PromQL's code) | the vis |
| `logs-frame` (Bar chart), stream `series` (Bar chart) | `series` | `category` of the answer, no baseline; the menu has no ghost item | `barchart` |
| `logs-frame` | `streams` | message `notMetric`: "Line, Heatmap and Stat draw metric queries. Choose Auto, Logs or Bars for log lines." | |
| frame | no outcome | `loading` | |

`panelFrame(view, key)` on a volume frame keeps its spec (the level stack, `VOLUME_STACK`) and
draws only the series of `key` (cached per data and key). The editor's Auto option reads
"Auto (Logs)" for a stream answer, "Auto (Line)" for any metric answer, else "Auto".

### Tests

`unit:log-panel-path`, `unit:stream-input`, `unit:fetch-log-frame`, `unit:stream-meta` and
`unit:logql-planned` (`boards/logPanel.test.ts`), the LogQL rows of `unit:panel-view`,
`unit:explore-link`, `unit:query-language`, `unit:from-range-frame` and
`unit:log-stream-prefetch`; `unit:board-log-panels` (`pages/board/BoardLogPanels.test.tsx`,
cases BL1–BL29 on `test/boardLogKit.tsx`: a `StubApi` whose `queryLogs` and `queryVolume` return
deferreds the test settles, the fake LogQL editor, panel bodies of 1000 × 240). The e2e specs are
`e2e:board-logql-save`, `-brush` and `-paging` (`e2e/board-logql.spec.ts`, on the fake through the
http-mode BFF; [Build and CI](../development/build-and-ci.md)), and the board rows of
`e2e:a11y-rooms`, `e2e:csp-violations` and the keyboard loop L34.

## The stub

`StubApi.queryRange` and `queryInstant` plan through the stub's planning mirror and honour the test
hooks `pulsus-dash.stub.queryDelayMs` and `pulsus-dash.stub.failQuery` (they replace #90's
`panelDelayMs` and `failPanelData`), leaving a `stub:query` mark per call
([Client application › StubApi](README.md#stubapi)). `Api.panelData`, `PanelData` and
`stubPanels.ts` are removed: panels have one query path per language (ADR-0018). On b-1, Request
rate has two thresholds (watch 1500, degraded 2500 "Capacity") and Error ratio two (degraded 0.01,
failing 0.05 "SLO breach").

## Design references

- [ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md): query planning on the server.
- [ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md): threshold lines and the
  stat sparkline on the seam.
- [ADR-0023](../../designs/adr/0023-chart-event-markers.md): event markers on the seam;
  [03 Interaction model](../../designs/product/03-interaction-model.md): INT-031 (subset: markers on
  board time panels; click-to-compare is INT-030).
- [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md): VIZ-057 and
  VIZ-011 (subsets: thresholds, legends), VIZ-067 (state glyphs);
  [08 Visual language](../../designs/product/08-visual-language.md): VL-003, VL-007 (the tile);
  [T11](../../designs/technical/T11-postgres-schema.md) T11-016 (the v1 upcast).
- [04 Surfaces](../../designs/product/04-surfaces.md): SRF-030 (auto-vis on panels; multiple
  queries and expressions on boards, #204), SRF-017 (subset: variables re-query only their panels).
- Multi-query panels (#204): [T22](../../designs/technical/T22-value-categorical-and-table-panels.md)
  §6.6 (board spec v15); [T07](../../designs/technical/T07-scene-query-planner.md) §4.14 (the v1
  expression form), §0.
- [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md): VIZ-065,
  Table 5-13 rows 5, 6, 7, 14.
- [02 Information architecture](../../designs/product/02-information-architecture.md): IA-002,
  IA-003, IA-020.
- [T07 Scene and query planner](../../designs/technical/T07-scene-query-planner.md): T07-012,
  T07-013.
- [T09 Query editors](../../designs/technical/T09-query-editors.md): T09-001, T09-004, T09-009,
  T09-010, T09-014, T09-015.
- LogQL panels (#67): [04 Surfaces](../../designs/product/04-surfaces.md) SRF-033, SRF-036 (board
  subsets); [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md)
  VIZ-034, VIZ-065; [T03](../../designs/technical/T03-browser-runtime.md) T03-016 (the volume
  brush); [T08](../../designs/technical/T08-dom-component-kit.md) T08-007, T08-010;
  [ADR-0018](../../designs/adr/0018-query-language-modules.md) §5 (languages through `LANGUAGES`).
- [09 Performance contract](../../designs/product/09-performance-contract.md): PRF-030, PRF-031
  (board subsets); [08 Visual language](../../designs/product/08-visual-language.md): VL-015 (the
  shimmer).
- Widgets and the panel union (#198 Part 1):
  [T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md) T24-002, T24-003, §5.1;
  [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md) VIZ-053
  (staged), VIZ-057.
- Text widgets, Add widget and the widget editor (#198 Part 3a):
  [T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md) T24-008, T24-014, §5.2a;
  [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md) VIZ-053 (the
  Text row); [T08](../../designs/technical/T08-dom-component-kit.md) T08-011.
- Panel units (#290): [T22](../../designs/technical/T22-value-categorical-and-table-panels.md)
  T22-015, T22-016, T22-017 and §6.2; [08 Visual language](../../designs/product/08-visual-language.md)
  VL-012; [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md) VIZ-057
  (the units subset of Table 5-10); [T08](../../designs/technical/T08-dom-component-kit.md) T08-007,
  T08-008, T08-027; [T11](../../designs/technical/T11-postgres-schema.md) T11-016 (the v7 upcast).
- Board tags (#215): [T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md) T24-029
  and §5.5; [T11](../../designs/technical/T11-postgres-schema.md) T11-016 (the v3 upcast).
- The tags field and Save blocked by an invalid editor field (#216 Part 2b):
  [T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md) T24-029 (the field,
  `setTags`, the older server's text), T24-021 (the editor's search text), §5.2a;
  [T08](../../designs/technical/T08-dom-component-kit.md) T08-007, T08-008.
- Board spec v3 and the pending kinds (#173 Parts 1 and 2):
  [T22](../../designs/technical/T22-value-categorical-and-table-panels.md) §6.1 (`vis.options`),
  T22-002 and §4.5 (row 11 is not in the boards' set);
  [T11](../../designs/technical/T11-postgres-schema.md) T11-016 (the v2 upcast); the categorical
  transforms are on [the panels page](panels.md).
- Bar chart panels (#173 Part 3b):
  [T22](../../designs/technical/T22-value-categorical-and-table-panels.md) T22-006 (the meter's
  Narrow), T22-007 (the board filter, interim until #193), T22-008 (selection and brush), T22-011
  (the toggles), T22-012 (the baseline run), T22-013 (the table view), §4.5 (board auto keeps the
  default set); [T25](../../designs/technical/T25-inspector-and-pivots.md) T25-006, T25-012;
  [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md) VIZ-003,
  VIZ-027, VIZ-037, VIZ-066;
  [ADR-0028](../../designs/adr/0028-chart-seam-bar-chart.md),
  [ADR-0029](../../designs/adr/0029-bar-chart-keys-and-brush.md).
