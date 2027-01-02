# Boards

A board is a page of panels laid out on a grid. Boards belong to the **organisation**: everyone
sees the same boards, whichever tenant they are in. The tenant in the address only chooses the data
source the panels query. This page is for people who use and edit boards; the API behind them is
in [Boards API](../server/boards-api.md).

## Folders in the menu

Under **Boards** in the sidebar are all folders and boards, as a tree. Folders can hold folders, up to five
levels, and come first; both are in name order. The arrow at the right of **Boards** closes and opens the tree, and
a click on a folder opens or closes it. What you leave open is open again next time, in this browser. When
you go to a board, the folders around it open and its row is marked. If you then close one of them, that folder keeps a
lighter mark.

A folder with nothing in it is drawn as an outline.

**Names that don't fit.** Drag the right edge of the sidebar to make it wider or narrower. **↔** at its foot (or a double click
on the edge) switches between your width and one that shows every name in the list whole; press it again to go back.
While names are whole, the sidebar widens by itself when you open a folder with longer names. It takes at most half of the
window. Dragged almost to the left, it collapses. With the keyboard, go to the edge with Tab: the arrow keys move it, and Enter
switches. The width is kept in this browser.

**More room for the boards.** Drag the line under the list of boards, above **Service map**, down or up. The boards then keep that height, and
the entries below them scroll in what is left; **Admin**, the data source and **Collapse sidebar** stay where they are. A double click on the line
goes back to the usual height. With the keyboard, go to the line with Tab: **↑** and **↓** move it (with Shift in bigger steps), **Home** and
**End** make the list as low or as high as it can be, and **Enter** goes back. The height is kept in this browser. A lower window shows less of it, and
all of it again once it is higher. The collapsed sidebar, the phone's menu and very low windows have no such line.

**On a phone** the page has the whole screen. The button at the top left opens the menu over it; choosing a page, a tap beside the
menu or its **✕** closes it.

The boards are in two areas, **Shared** and **Personal** ([below](#shared-and-personal)). An area opens and closes as a folder does.

**+** beside **Boards** makes a **New board** or a **New folder** in Shared; **Folder** in the dialog chooses another place. **Import
dashboards…** makes boards of dashboard files from another tool: see [Importing dashboards](import.md). Everything else is in the menu of
a row: point at the row and press **…**, right-click it, or hold it on a touch screen.

| Row | Menu |
|---|---|
| Shared, Personal | **New board here**, **New folder here**, **Import dashboards here…**, **Show on the Boards page** |
| Folder | **New board here**, **New folder here**, **Import dashboards here…**, **Show on the Boards page**, **Rename**, **Move to…**, **Delete…** |
| Board | **Open in new tab**, **Star** or **Unstar**, [**History**](#the-history-of-a-board), **Rename**, **Move to…**, **Make a copy…**, **Delete…**; **Import report** if it was imported |

- **Moving** a board keeps its link, its versions, its stars and its alert rules. **Move to…** shows all folders of both areas; one that
  can't take it says why ("Too deep", "Name in use"). **Undo** shows for 8 seconds after a move, longer while you point at it.
- **Make a copy…** asks for a name and a folder in either area, and opens the copy. The copy is of the board as it was last saved. It has
  a link of its own, no alert rules and no stars, and doesn't follow the original.
- **Deleting a folder deletes no board.** What is in it moves to the folder around it, and the dialog says how much
  that is. If that folder already has a folder with the same name as one inside, rename or move one of the two first.
- Folder names have at most 100 characters and are unique within their folder, whatever the case. There can be
  500 folders in each area. An alert rule has a folder name of its own, which these folders don't change.

**Dragging.** Drag a board or a folder with the mouse onto a folder, or onto **Shared** or **Personal** for the top level. On a
board, it goes to that board's folder. The folder that would take it has a blue ring; those that can't are faint, and tell why when you
rest on them. Rest on a closed folder and it opens; near the top or bottom the list scrolls. Escape cancels. **Undo** and the rules are those of **Move to…**,
which does the same from the keyboard and on a touch screen. If a move is refused, the row goes back and the line under the list says why.

**Finding a board.** The magnifier on the **Boards** row opens a field. Type any part of a name; capitals and accents don't matter. You see the
matching boards and folders of both areas inside the folders they are in, with the matching part marked and their number in the field. **↓** goes to the first match, **Enter** opens it,
**Escape** or **×** closes the field, and your folders are open or closed as before. A folder that matches can be opened to see what is in it. With very many matches
only the first 100 of each area are listed; type more letters. **Move to…** has the same field when there are many folders.

**With the sidebar collapsed,** press the **Boards** icon: the same tree opens beside it, ready for you to type part of a name. **Enter** opens the
first match, **Boards ↗** at the top goes to the Boards page, and Escape goes back to the icon. Choosing a board closes it.

**With the keyboard** the tree is one Tab stop:

| Key | What it does |
|---|---|
| **↑** **↓**, **Home**, **End** | The row above or below, the first, the last |
| **→** | Opens an area or a folder; on an open one, goes to its first row |
| **←** | Closes an area or a folder; else goes to the folder or area around the row |
| **Enter** | Opens the board, or opens or closes the folder. With Ctrl (⌘), the board opens in a new tab |
| **Space** | As Enter |
| A letter, or several | The next row whose name starts so; a space typed right after a letter is part of the name |
| **\*** | Opens all folders beside this one |
| **F2**, **Delete** | Rename, delete |
| **↑** on the first row, **Escape** | While you filter: back to the field; closes the filter |
| **Shift+F10** or the menu key | The row's menu |

In **Move to…**, the arrows choose a folder and **Enter** moves.

## The Boards page

**Boards** in the sidebar opens a page with what is in **Shared**: folders first, each with the number of boards in it and in its subfolders, then the boards, by name.
**Shared** and **Personal** at the top switch the area. A folder opens on the same page, with the way to it above the table
(**Shared / Infrastructure / Kafka**); each step is a link, and the address can be bookmarked or sent.

For each board the table says when it was last updated (in your time zone) and by whom. **…** at the end of a row, and beside the name of the
open folder, has the [menu of the tree](#folders-in-the-menu).

**Finding a board.** Just type: the letters go to the search field, wherever you are on the page (**/** goes there too). It looks in both areas, for any part of a
name of a board or a folder, whatever the capitals and accents, and for boards with exactly that tag. Folders come first, then the boards, the most recently updated first, each with the
folder it is in, as a link. **Enter** opens the first row, which is highlighted; **↓** and **↑** go from row to row, **Home** and **End** to the first and the last, and **↑** on the first
goes back to the field. **Escape** clears the search. The boards that the page knows show at once, and those that others have made since follow a moment later.

**New board** asks for a **Name** and a **Folder** in either area, and **Create**s an empty board, which opens in
Edit mode. A name is required and can be at most 200 characters. **New folder** and **Import dashboards…** are beside it. All three start with the folder on the page.

**Rename** in a row's menu is saved against the latest version of the board, so it never undoes someone else's change. If the board changed while the dialog was open,
the dialog says so; **Save** again renames the latest version. **Delete…** takes the board with its versions out of the list, and asks again if the board changed meanwhile. It can be [brought back](#deleted-boards).

- In a narrow window a row has below the name where the board is, if you search, then when it was changed and by whom.
- After **Move to…**, **Undo** shows at the foot of the page for 8 seconds.
- An address of a folder that isn't there for you says **This folder can't be opened**. If it was deleted, what was in it is in the folder that was around it. Choose
  **Shared** or **Personal** to go on; until then, and while the folders can't be read, nothing new can be made there.
- With more than 2 000 boards in an area the page says "Not all boards are shown"; the search finds the others too. In their names an accented letter has to be typed as it is written: "cafe" doesn't find "Café". A search shows at most the 1 000 newest matches.
- If the folders can't be read, the page lists all boards without them, and **Retry** tries again.

Any dialog keeps what you typed when something fails ("The change could not be saved. Try again."),
and its main button is disabled while the request runs.

## Where a board is

On a board's own page the header shows the way to it: **Boards / Infrastructure / Kafka /** before the board's name, and **Boards / Personal / Drafts /** for a personal one. Each step
opens the Boards page there. With more than two folders those in the middle are behind **…**. In a narrower window more of them go there, so that the board's name has room, and on a phone only the last one shows.

The folder beside the star says where the board is when you point at it. Press it for **Move to…**, **Make a copy…** and **Show on the Boards page**.

## Shared and Personal

Boards and their folders are in one of two areas. **Shared** is for everyone in the organisation. **Personal** is
your own, for drafts and copies. Both are in the menu under **Boards**: Shared with two people beside its name, Personal with one person
and violet folders. While you scroll, the row of the area you are in stays at the top, and Personal at the bottom until you reach it;
click it to go there. Personal opens by itself once something is in it.

**Who sees Personal** depends on whether people sign in on your server:

- **You sign in:** only you. Nobody else finds, opens or links to your personal boards, administrators included; they see how many you have.
  What you do in them is in the [audit log](audit-log.md), with names and what you changed: administrators read it there, and nothing else of them opens to them.
  **An administrator can't open it, but can get in as you:** by giving you a new temporary password and signing in with it, or can
  disable you and move your boards to Shared. Both are in the audit log, and you notice, since you are signed out.
  Moving a shared board to Personal takes it from everybody else, so you are asked first.
- **Nobody signs in:** everyone who can open this site sees the same Personal area. The ⓘ beside Personal says so, and so does every dialog
  that puts something there.

**When signing in is turned on,** the Personal area that everybody shared until then becomes a folder in Shared, **Personal, before sign-in**.
Nothing is lost and every link holds. Move what is yours from there to your own Personal area; everybody else then loses sight of it.
Stars and recent boards start empty.

- Move a board or a folder between the areas at any time with **Move to…** or by dragging. Its link and its versions stay.
- What you saved while a board was in your Personal area stays yours when you move it to Shared: others can't read those versions, only the one that was there when you
  moved it, without your note. What was saved in Shared stays everyone's, also after the board was in somebody's Personal area.
- A board that you deleted in your Personal area stays in Personal when you move its folder to Shared.
- A small person after a board's name marks a personal board in Starred, Recent and board list panels.
- Alerts link to shared boards only. When you move a board to Personal, alert rules on it go on firing but lose their
  link; it returns when you move the board back. Alert rules kept in a folder you move go to the top level of Shared, and stay
  there. You are asked first, with the number of rules; rules you can't see are mentioned without a number.
- A board or folder that only you see is not shown to others by a slip of the mouse: when you drag it to Shared, **Move to…** opens with the place already
  chosen and says how many boards everyone will see. **Move** does it. If a board came into the folder
  meanwhile, from another device say, nothing moves yet: you see the new number first. When nobody signs in, it moves at once.
- **Undo** takes a move back in both directions, and asks what a move in that direction asks. Alert rules that went to the top level of Shared stay there. If someone has moved the
  board on in the meantime, it stays where they put it, and the menu says so.
- If the folder you chose for a new board or folder is deleted while the dialog is open, the area stays: something meant for Personal
  doesn't go to Shared unless you choose that.
- **Add alert…** on a personal board asks: **Create without a link** makes a rule with the panel's queries that stands alone, and
  **Move the board to Shared…** moves the board first and then links the rule to the panel.
- If a board goes to Personal while its alert window is open, the window stays with what you typed, and says that the rule will have no link.

## Deleted boards

**Deleted boards** on the Boards page lists the boards that were deleted, the last one first, for everyone who may edit boards. Each row says where the board was, when it was deleted and by whom, if that is known. Its name opens [its history](#the-history-of-a-board).
Type a part of a name to find one, without its accents if you like; where not every deleted board is on the page yet, type accented letters as they are written. **Show older** at the end brings more. In a narrow window a row has where, when and by whom below the name.

**Bring back** puts a board into the folder it was in, with its versions, its stars, its link and its links to alert rules. The row stays and says where the board is now, with **Open**.

- **Folder is gone**: the folder was deleted too. **Bring back…** asks where the board should go; the folder around the old one is chosen. You can have the old folder made again in the one you choose. If the board doesn't come back then, or you choose another place for it after that, the folder that was made stays where it is, and the page says so; delete it if you don't need it. If a folder of that name is there already, choose that one.
- **Link is taken by “…”**: another board has the old link by now. This one gets a new link, and the old one stays with the other board.
- **Only you can open it**: you deleted the board in your Personal area, and its folder came to Shared since. **Bring back…** says that everyone in the organisation will see it, and waits for **Bring back and show it**.
- A board comes back into the area it was in, Shared or Personal. To change that, move it afterwards. What somebody else deleted in their Personal area isn't in your list.
- If somebody else has brought it back meanwhile, the page says that it isn't deleted any more. If no answer comes, it says that this isn't known; you can press again, nothing happens twice.

## The history of a board

**History**, beside **Share** on a board and in the menu of a board in the lists, shows who changed it, when, and what, the newest first and by day. Everyone who can open the board can read it.
**Open board**, or the board's name in the header, goes back. Of a board in Shared administrators also have **Show in the audit log**, which has [who moved, deleted or changed it](audit-log.md).

Each save is a version with a number, the person, the time and what it changed in words: "Changed the query of CPU usage", "Added 2 panels: Errors, Queue". **and 3 more** opens the rest. The note that
somebody wrote when saving stands beside it; press a long one to read it whole. **Live** marks the version that everybody sees on the board now.

| Mark | What it is |
|---|---|
| Blue circle with a pencil | A save |
| Blue circle with a number | So many saves of one person in a row, each at most five minutes after the one before and one hour in all. Press the arrow for the single ones |
| Violet square | An earlier version was restored |
| Cyan hexagon | A file was imported, with its name |
| Yellow arrow | The board went to another folder, or to the other area |
| Red octagon, green house | It was deleted, and brought back |

A save with a note, the first version and the live one always have a row of their own. What a row says of several saves together is what came of them: a panel that one added and a later one removed isn't there, and "Removed CPU and added it again" is one that was taken away and made anew under its name. A query, a look or the tags that were changed and changed back still count as changed. Where it isn't known what one of the saves changed, the row says so.

- **Show older** at the end brings the next 50 versions. **Refresh** in the header looks for new ones. If that fails, a line above the list says that what you see may be old, with **Try again**.
- What was written while the board was in somebody's Personal area only its author sees; a line at the end says which versions those are. The one that was there when the board came to Shared everybody
  sees, as "The board as it was when it was shared".
- "Changed the board" stands where it isn't known what a save changed, "Changed. The version before can't be read." where that one was made by a newer release or is broken.

### Restore an earlier version

If you may edit boards, each version but the live one has a clock with an arrow at its end: **Restore version 3…**. The versions of several saves in one row have it once you open the row. It opens a window that says what would become of the board before
anything happens: which panels go away or come back, which get an earlier query or look back, and what else changes.

- **Alert rules** that were made from a panel that goes away, or whose panel gets another query, are named with it. They go on checking with their own queries. Rules that you can't see are mentioned without names.
- **Why? (optional)** is the note of the new version in the history.
- **Restore** saves the board as it was then, as a new version: nothing is taken out of the history. The line at the foot of the page then offers **Undo**, which makes the version before live again and links the alert rules to their panels again. Later you can restore that version from the list.
- If somebody saves the board while the window is open, nothing is restored yet: the window says who it was and shows what would change now. The button then reads **Restore over version 15** and takes a press of its own, a moment later: a second click that was meant for the first question does nothing.
- A version written in your Personal area, on a board that is in Shared now: the window says that everyone who can open the board will see it, and the button reads **Restore and show it**.
- If no answer comes, the window says that it isn't known whether the version was restored; the list behind it is read again and shows it. Pressing again never restores it twice.
- A version that was made by a newer release, or that breaks today's rules for boards, can't be restored; the window says which it is.

## Viewing a board

A board opens in **View** mode. Under the page header:

- on the left, the time window the panels show ("Showing …") and its length in days, hours, minutes
  and seconds ("1h 17m 35s"), the same as the time range picker, then the [filter bar](#the-filter-bar);
- on the right, **Updated `n` s ago** (since the panels were last refreshed; after an hour, "Updated
  at `HH:mm`"), [**History**](#the-history-of-a-board), **Share** and **Edit board**.

Panels sit on a grid of **12 columns** with rows of 40 px and gaps of 16 px.
[Sections](#sections) group panels under a heading, each with its own grid. Each panel has a header with its title and, when the data
has a unit, a subtitle such as "in rps". The panel tools appear when you point at the panel or move
the keyboard focus into it (they are always reachable with Tab):

| Tool | What it does |
|---|---|
| **Open in Query: `<panel>`** | Opens PromQL or LogQL, under **Query**, with the same time range and the panel's query (see [Open in Query](#open-in-query)) |
| **Full screen: `<panel>`** | Shows the panel over most of the window; **Close** or Escape returns to the board |
| **Panel menu: `<panel>`** | **Edit panel** (opens the panel editor on that panel; from View mode the board stays in View mode, see [The panel editor](#the-panel-editor)), **Duplicate**, **Remove**, **Open in Query** and **Copy query** (copies the query to the clipboard) |

**What a panel shows.** A panel whose maker described it has an **ⓘ** at the end of its header (**About: `<panel>`**).
Point at it, or move the keyboard focus to it, for the text; press it for the text with its formatting and links. Escape or a
press outside closes it. It is there on a narrow panel and at full screen too, and on a phone a tap opens it. Write one under
**Description** in [the panel editor](#the-panel-editor).

**Duplicate** adds a copy of the panel ("`<title>` (copy)") in the first free place of the same
grid, and **Remove** removes it. Both switch the board to Edit mode, because the change needs a
save; focus moves to **Add panel** after a removal. While a save is in flight both are unavailable.

Charts have a keyboard crosshair: focus the chart (**Crosshair: `<panel>`**) and use the arrow keys
to read values ([Charts](../client/charts.md#accessibility-t01-007)).

**Copy the values you point at.** While a chart's tooltip shows, press **C**, as its last line says. While the cursor is in a text field, such as a
query, C is a letter: press **Ctrl+C** (⌘C) there. A window opens with
its values as plain text, already selected: Ctrl+C (⌘C) or **Copy** takes them, just as you see them.

- **JSON**, chosen at the start: the time in UTC, the value in full with its unit, and each label on a line of its own, in the
  tooltip's order, with the metric's name as `__name__`. Several series are a list under one time. A missing value is `null`, an infinite one
  `"+Inf"` or `"-Inf"`. A share from 0 to 1 that the chart shows in per cent has the unit `ratio`.
- **Text**: the value in full and as the chart shows it, and a label on each line. For several series, the labels they all share
  come once, followed by a table of what tells them apart, or by one block for each series if the table would be too wide.
- **CSV**: a line for each series, with the time in UTC.

A bar of a bar chart and a wedge of a pie come with their name, without labels. The total of a stack is no series: in JSON it stands
under `totals`, in Text below the series. A label called `series`, `value`, `shown` or `total` is written `value (label)` in Text, for example. In
a narrow window, as on a phone, Text has a block for each series in place of the table.

The format you choose last is the one chosen next time. With several series in the tooltip every one is there, also those the tooltip has no
room for. The values are those of the moment you
pressed the key. It works on every chart with a tooltip, under Query too, and from the keyboard
crosshair.

### Panels without data

A panel whose query has nothing to show says **No data**, whatever its kind:

- **Nothing in this time range**: the query gave no series, rows or log lines. Try a wider range, or
  check the query's labels.
- **The series have no values in this time range**: a line, bars or histogram panel found series, but no
  number in them.

While a first answer is out the panel says **Loading**, and a query that fails shows its error, so
**No data** always is the answer. A refresh leaves it as it is until data come. Another time range or
another value of a variable shows **Loading** until its answer. If the panel has a text for **No value**
([Overrides per series](#overrides-per-series)), that text shows instead when there are no series.

### A panel that could not be drawn

"This panel could not be drawn." is a fault of the app in one panel; the others go on. It is drawn again by itself when
its next data are in, or at once with **Try again**, and its menu still has **Edit panel** and **Remove**. Please report it.

### Boards of a newer version

"This board uses settings of a newer version. Reload the page." shows when the server was updated while the
page was open and the board has a setting the page doesn't know. The panels show what they can. Editing the
board, **Add alert** and **Promote thresholds to alerts** are off until you reload, so no setting is lost.

A panel with such a setting is drawn without it and says "Some settings need a newer version of the page": its numbers may be reduced or
shown otherwise until you reload. It may also have no colours: what the page doesn't know could change which values are good or bad, so it judges none. A threshold with a state the page doesn't know reads **Unknown**. A panel of a kind the page doesn't know says that it isn't available yet. So does a variable, in its list, and each panel that uses
it: "The variable … needs a newer version of the page. Reload the page."

**"PulsusIX was updated."** shows as a line under the header, on any page, a few minutes after the server was updated while your page stayed open. Press
**Reload** when it suits you: nothing reloads by itself, and you are asked first if you have unsaved changes. A screen that
always shows a board needs this too, since an open page keeps its old version until it is reloaded.

### Inspect and select

**Click** (or tap) a point on a line, a bar segment, a heatmap cell or a log line, or **Inspect `<panel>`**
on a stat tile, and the **Inspector** opens over the right of the board: a floating sheet that
never moves the panels. It shows, in order:

- the panel's title and the time of what you clicked, to the millisecond, in your time zone;
- the **value** in the panel's unit (a log line shows the line itself), with **Copy value**;
- **Details**: the raw value, the exact time (a log line also gives its time in nanoseconds), a
  bucket's range, a stat's threshold state;
- **Labels** (or "No labels"); a log line also shows its metadata and parsed fields;
- **Pivots** (below);
- **Query**: the panel's query as it ran, with **Copy query** and **Edit query** (✎, which opens
  the panel editor), or "No query: run the panel first";
- **Actions**: **Pin**, **Create alert** and **Ask AI ✦**, which arrive later; each says why.

What you clicked is also the board's **selection**, which every panel shows at once: on line and
bar panels the selected series stands out over a focus-coloured outline and the others fade; a time
(a heatmap cell, a log line) shows as a highlighted band; matching log lines are highlighted with a
bar in the gutter, and the other lines of the same stream go grey. A click on an empty part of a
chart clears the selection. The panel you inspected has a focus-coloured outline.

In a legend table below its chart, the round **Select `<series>`** toggle before each name selects that series
on every panel without opening the Inspector; choose it again to clear it. The name itself still
isolates the series in its own panel.

**Collapse Inspector** shrinks the sheet to a small tab at the right edge (**Expand Inspector**
brings it back); **Close Inspector** closes it. Clicking something else replaces what it shows,
with a short crossfade. The Inspector keeps what you clicked while the board refreshes or you change
the time; it closes when that panel is removed or its query or visualisation changes. Nothing of
the selection or the Inspector is saved or shared.

**Keyboard:** on a chart's crosshair, move to a time with the arrow keys, choose a row with ↑ and
↓, then press **Enter** (or **Space**): the Inspector opens and its heading takes the focus. In a
log panel, press **Enter** on the list to focus its first visible line, move with ↑ and ↓, and
press **Enter** to inspect the line. **Escape** steps back one thing at a time: first the crosshair
(if shown), then the selection, then the Inspector (focus returns to where you were).

**Pivots** take what you clicked elsewhere, with the board's time and filters, and say what they
carry under each chip:

- **Query** opens the panel's query in Query › PromQL (or Query › LogQL) with the board's
  time range and filters. The page applies the filters to every selector of the query (see
  [Label filters](explore-metrics.md#label-filters)), so it can show fewer series than the panel:
  board panels do not apply the filters yet.
- **Logs ±1 min** opens Query › LogQL one minute either side of the point (of a bar over time: of the step it covers), for the series'
  service: its `service_name` label, or its `job` label's part after the last `/`; a log line uses
  its stream labels. Board filters are added to the selector (`instance` is not carried, and is
  named). When a filter contradicts the series (`job=shop/web` on a `checkout` series), both stay and
  the line warns that no logs can match. Without any label to go on, the chip is disabled and says
  why.
- **Label filter** has one chip per label of what you clicked (`job=shop/checkout`): it opens the
  panel's query in Query › PromQL (or LogQL) with that label added to the board's filters (replacing a filter on
  the same label). Without any label to add, the chip is disabled.
- **Traces**, **Profiles** and **Entity** are listed but not available yet; their reasons are
  written under the chips.

A plain click or Shift-click on a chip opens the page in place (Back returns to the board); ⌘-click,
Ctrl-click or a middle click opens it in a new tab.

### Inspect a map

A **Map** panel places each series on a world map by its labels: a cloud region, a country, an
airport code, a geohash or `lat`/`lon` coordinates. Add one in the panel editor: choose **Map** as
the visualisation. Its options keep their defaults for now (each series sized by its value, one
colour per series, close marks gathered into clusters); you can set thresholds.

- **Marks.** A marker is one series; a grey disc with a number is a **cluster** of series that sit
  close together at this zoom. With thresholds, each marker shows its state with a coloured ring
  and a glyph, and a cluster shows its worst state.
- **Move the map.** Scroll to zoom about the pointer, drag to pan (it glides to a stop), drag with
  the right button to zoom to a box, and double-click to zoom in, or into a cluster. **Alt**-drag
  selects the series in a box.
- **Inspect.** Click a marker or a cluster: the Inspector shows the series (its value, place,
  where its location came from and whether it is drawn) or the cluster (its series and their
  spread). Click empty map to clear the selection.
- **Legend.** With several groups, the legend under the map lists them; choose one to select its
  series, or the **other (n)** entry to inspect the groups gathered there.
- **Step in and back.** In the Inspector, the series of a cluster or a group and the groups of
  **other (n)** are buttons: choose one to step into it (a group lists its series; a series shows
  its value, place and pivots). The map selects what you are looking at. **Back to …** and the path
  above the title step back out. **Esc** steps back one view at a time; at the first view it
  clears the selection, then closes the Inspector. Each step keeps what you saw when you opened
  it, even if the panel refreshes, and a screen reader hears the level ("Level 2: e18, 12
  series").
- **Keyboard.** Tab to the map and use **+**, **-**, **0** (fit) and **Shift**+arrows to zoom and
  pan. Tab again to reach the list of marks in view: move with the arrows, Home, End, Page Up and
  Page Down, and press **Enter** to inspect one. "No marks in view · Fit" means the map shows none:
  press Enter to fit the map to the marks. Then Tab reaches the legend and the coverage line.
- **Table and CSV.** Press **Shift+T**, or **Show table** when the map cannot be drawn, for every
  series in a table: its value, state, location, where it came from and whether it is on the map.
  The round toggle before a name selects the series; **Inspect** opens it in the Inspector, drawn or
  not. **Export CSV** downloads the table.
- **Statuses.** The line under the map counts what could not be shown: series not placed (no
  location label, or one PulsusIX does not know), ambiguous places, series outside the map and
  series without a usable value. The map also tells you when there is nothing in the window, when
  no series could be placed, when the panel is too small, when the map data could not load and when
  a refresh failed (the map stays, marked stale).
- **If the map cannot load,** the panel says "Map couldn't load" with **Retry**. If it fails
  again, choose **Reload** to reload the page. The other panels keep working.

### Zoom and pan a chart

Point at a chart's plot (the area with the lines or bars) and:

| Do this | What happens |
|---|---|
| Scroll the wheel, or pinch on a trackpad | Zoom the time range in or out around the pointer |
| **Shift** + wheel | Zoom the value (Y) axis around the pointer |
| **Alt** + wheel, or **⌘** + wheel | Zoom both axes around the pointer |
| Swipe sideways with two fingers | Move the time range earlier or later |
| Drag (left or middle button) | Move the time range; the chart follows the pointer |
| Right drag, or **Alt** + drag | Zoom into the time span you dragged across; over bars, into whole bars |
| Drag on the time axis (below the plot) | Move the time range |
| Drag on the value axis (left of the plot) | Move the value range |
| Double-click the plot | Zoom out: twice the time range, around its centre |
| Double-click the value axis | Return the value axis to automatic |
| **Reset Y axis** (top left of the plot) | Return the value axis to automatic |

- **Time changes apply to the whole board.** When you stop scrolling (after about a third of a
  second) or let go of the mouse, the new time range is set for every panel and the time range
  picker, and it goes into the browser history: **Back** returns to the previous range.
- **The value axis is per chart.** A zoomed or moved value axis stays on that chart until you reset
  it. It is not in the address, so a reload, a shared link, or changing the panel's visualisation
  or unit starts it automatic again (and it stays automatic if you change back). While it is fixed,
  the chart's description ends "Y axis fixed at … to …".
- **The page still scrolls.** The wheel zooms a chart only over its plot. Over the axes, titles, gaps
  between panels and the rest of the page it scrolls the page, and a scroll that is already going
  keeps scrolling when it passes over a chart.
- **No browser menu on a plot.** Right-clicking or right-dragging on a plot opens no browser menu;
  elsewhere right-click works as usual.
- **Short labels while you zoom.** While you work a chart, a value label that would not fit is shown
  in short form (`15µ`, `-1.23k`), and a very long one inside the chart on a small background. On a
  chart too narrow for either form, that label is left out (its gridline stays). The full labels
  return when the pointer leaves the chart.
- A trackpad pinch zooms time only, and **Alt** or **⌘** + wheel zooms both axes. A mouse whose
  wheel moves in fractional steps acts like a pinch.

### PromQL panels

A PromQL panel runs its query against the board's time range and draws the result. What it sends,
and what the server makes of it:

- **The query as you wrote it**, with the values of the board variables it uses (see
  [the filter bar](#the-filter-bar)). The server puts the values in, expands the macros and sends
  the result to the data source: `$__interval` is the panel's step (about two points per pixel of
  its width, never under 15 s: 30 s for 6 h on a 400 px panel, so bursts under a minute still
  show; a **Bars** panel of a query that uses it has longer steps, [below](#bars-over-time)), `$__rate_interval` the rate
  window for that step (the step plus 15 s, at least 1 minute: `1m` at 30 s), and `$__range` the
  board's time range (`$__range_s` and `$__range_ms` the same in seconds and milliseconds), so
  `sum(increase(x_total[$__range]))` is the total over the board's window. This holds for
  instant queries too (a panel set to Instant, or a query whose result is a scalar or a string):
  they are evaluated once at the window's end, with `$__range` still the board's time range, so an
  Instant bar chart of `sum by (pod) (increase(x_total[$__range]))` shows one bar per pod, the
  total over the window.
- **A counter is drawn as a rate.** A bare counter such as `http_requests_total` is sent as
  `rate(http_requests_total[<window>])` with the window for the panel's step, and the header reads
  "in /s".
- **Auto-vis.** With the visualisation **Auto**, histogram buckets (`sum by (le) (rate(…_bucket…))`)
  draw as a heatmap, a scalar (for example `scalar(vector(1)) / 0`) as a stat, and everything else
  as a line. A visualisation you choose in the panel editor is saved with the panel and always
  wins; changing it redraws the result without asking the server again.
- **Top-k over the range.** `topk(10, …)` and `bottomk(10, …)` pick one set of series over the
  whole time range, not a new set at every step, so a line panel draws ten continuous lines
  instead of many broken fragments. See [Top-k over the range](#top-k-over-the-range).

What a panel shows:

| State | What you see |
|---|---|
| no query | "Add a query" |
| a variable it uses has no value | "Set a value for `$name` to run this panel" (no request is made) |
| waiting for its first result, or for the values of a variable it uses | "Loading" |
| fetching again (new time range, refresh, a resize) | the previous chart stays, and a thin bar moves along the top of the panel after 300 ms |
| an error | "Something went wrong" and the error; a query error adds where it is, "(line 1, column 7)"; when the time range is too wide, **Narrow the time range** halves it around its centre |
| the server is busy | the panel's request is sent again up to three times while the panel is on screen, usually within a few seconds; only then is it an error. On a board with many panels, or when the server asks for longer waits, it can take a minute or more. A comparison with an earlier time is asked for again the same way while the panel already shows its value |
| partial data | a **Partial data** badge in the header (or **Warnings** when the result is complete but the data source warned); pressing it lists the notices and, for partial data, offers **Narrow the time range** |
| visualisation **Logs** | "A metric query has no log lines. Choose Auto or a chart." (Logs draws [LogQL panels](#logql-panels)) |
| PromQL support failed to load | "PromQL support could not be loaded. Reload the page." |

**Only panels on screen query.** A panel queries when it scrolls into view, and panels in a
collapsed section do not query at all. A panel that has shown a result for the current time range
shows it again at once when you scroll back to it. When the time range changes, the panels on
screen query again (even for a range they showed before), and the others when they scroll in.

**Refresh.** **Refresh now**, and each auto-refresh tick, reruns every panel on screen: under a
relative range ("Last 1 hour") with the range moved to now, under an absolute range with the same
range. A query still running is cancelled first, so each panel makes one request. Panels off
screen refresh when they scroll in. An auto-refresh tick never cancels a panel that is still loading:
that panel finishes and shows its answer, and refreshes at the next tick, while the other panels
refresh on time. A request that gets no answer within a minute stops with "The query timed out"
and is tried again at the next tick. **Refresh now** always fetches everything again. Panels that ask exactly the same question at the same time share one
request. A line chart refreshes only its newest data; what it holds outside the window for pans
and zooms is fetched again when you move to it, or after a couple of minutes.

**Saved refresh and time zone.** A board can save an auto-refresh interval and a time zone (**Save
refresh and time zone** in Edit mode). Opened from a link without a time, or from a board link, it
starts with them: a board saved with 1m and UTC refreshes every minute and shows every time in UTC
(the header, "Showing … (UTC)", the axes, tooltips and log lines). You can still change the
interval in the header and the zone in the time range dialog (**Time zone**: your browser's, UTC,
or the board's); that change is yours for this visit, kept in the address, and never saved. A server
that does not know these settings yet refuses the save with "This server does not support a saved
refresh or time zone yet", and a zone the server does not know is refused with "Use a time zone
such as UTC or Europe/London."

In the development build (`npm run dev`) the panels run against the in-app stub, which plans the
query as the server does and answers with seeded synthetic series.

**Long ranges end a little before now.** The database leaves the newest part out of an answer over a long range: about 5
minutes at 24 hours, 2 to 3 hours at 30 days. Use 6 hours or less for the current value. A panel that shows only its last
value says "2 h behind" in its header when that is clearly out of date: 2 hours before the end of the time range. Hover it for the
exact time.

### Data that arrives less often

Rates need at least two samples in their window. The step follows the width of the panel, and the window follows the step as if data
arrived every 15 seconds. If yours arrives once a minute, a chart of one hour has gaps or stays empty. Two settings in the panel editor
help:

| Setting | What it does |
|---|---|
| **Data interval**, on a query | How often this data arrives, for example `1m`. The panel's points are never closer than that, and `$__rate_interval` spans at least four of it (`4m`) |
| **Minimum step**, on a panel | The points are never closer than this. The rate windows only follow the step |

Enter a time from `15s` to `1d` (`30s`, `1m`, `1h`), or a variable such as `$res`. Leave the field empty for the automatic step. All queries
of a panel have one step, the longest that any of them asks for. It is taken from a fixed list, so `45s` gives one point per minute; beside
**Minimum step** you see which one the panel has now: "Now one point per 1m". On long time ranges the step of the width is longer, and the
settings change nothing.

With a variable the panel waits for its value. If that is not such a time, the panel says "$res isn't a duration from 15 s to 1 d: the step
follows the width" in its header. An alert rule made on the panel keeps the panel's step and data interval of that moment.

The PromQL page doesn't take the two settings: a panel opened there has the step of that page's own chart.

### Bars over time

A panel with the visualisation **Bars** shows its query's values as bars over time. A bar stands over the time that its value is about: the
step that ends at the value. So the newest bar reaches up to now. The tooltip, the keyboard's crosshair and the Inspector name that
time, as **12:00:00 – 14:00:00**; the newest bar's step can end a little after now.

| Query | Bars |
|---|---|
| All its windows are `$__interval` or `$__rate_interval`, in a function that reads all of them, as `rate(x_total[$__rate_interval])` or `max_over_time(temperature[$__interval])` | one bar per time step. The steps are long enough for bars that can be told apart (15 minutes over 24 hours on a half-width panel), and the window covers the whole step, so nothing is skipped |
| Any other: a gauge such as `temperature`, a window of your own as `[5m]`, a bare counter, several queries of both kinds, and functions that read only a sample or two of their window or compare its ends (`irate`, `idelta`, `delta`, `last_over_time`, `first_over_time`) | the time steps of a line, and each bar is the **highest** of the steps it covers. The panel's header says so after the title, for example **Each bar is the highest of 14 steps** (on the PromQL page, the row above the chart). So a short peak is seen, as on a line. In a narrow panel the header says **highest of 14**, with the sentence in its tooltip |
| The log volume | one bar per time step, with the lines counted in it |

A bar that is the highest of several steps is the value as it was at that moment, with all its series, never a mixture; low values
between can't be seen, so use a line for those. The tooltip has the step of that value.
The legend's numbers come from all steps.

While you zoom out, steps can be too narrow to draw until the new answer is in. Then bars are merged the same way; only the log volume adds
up, because it counts lines: **Each bar adds up 4 steps**. The note comes only when a merge stays, not while a zoom goes on. The tooltip, a click, the thresholds and an alert line agree with the bars.

### Heatmaps over time

A column stands over the time in which its values were counted, the step that ends at the sample, so the newest column reaches up to now. The tooltip, the
keyboard's crosshair and the Inspector name that time, and **Logs ±1 min** opens it. Over a long range several steps share a pixel: the cell is
the **highest** of them, and the column's time covers them all. The tooltip and the Inspector then say **highest of 4 steps**.

### Top-k over the range

In PromQL, `topk(10, X)` keeps the ten highest series at each step on its own, so over 6 h a chart
of it shows many pods, each in pieces. Dash instead picks the ten series of `X` that rank highest
over the whole range and draws each of them in full. The [button](#how-many-series-show) in the panel header says so: **Top 10 by mean
over the range** (or **Bottom 3 per group by last value** for `bottomk by (…)`).

Choose how to rank in the panel editor, under the query: **Rank series by**

| Choice | Ranks each series by |
|---|---|
| Mean over the range (default) | its average over the range |
| Max over the range | its highest value |
| p95 over the range | its 95th percentile |
| Last value | its latest value |
| Per step (raw PromQL) | nothing: the query runs exactly as written, a new top k at every step |

It applies to line, bar, heatmap, state timeline and Auto panels. The query you wrote is saved
unchanged; the choice is saved with the panel (Mean is the default and is not stored).

Panels that show one value per series (bar charts, pies, bullets, gauges, bar gauges, and stats
and tables over a time range) rank by the value they show: their **Reducer**. Last ranks by the
last value, Mean by the mean over the range and Max by the highest value; any other reducer ranks
by the last value. So a bar chart of `topk(10, …)` shows exactly ten bars, and the header says
**Top 10 by last value**. A `rankBy` saved in the board's JSON (including `step`, per step) still
wins. Panels set to **Instant** (stats, tables, gauges, bullets, bar charts, pies, bar gauges and
histograms) and range histograms always run the query as written: one instant query is already one
set.

The top-k may sit under `sort(…)`, `sort_desc(…)`, a minus sign or arithmetic with a number (for
example `100 - topk(5, …)` or `topk(5, …) / 1e3`). When Dash cannot rank, the query runs per step
and the note says why:

| Note | Why |
|---|---|
| Per step: k must be a number from 1 to 1000 | `k` is a variable expression, a fraction or over 1000 |
| Per step: this query shape is ranked at each step | the top-k is inside another function, compared or combined with another query |
| Too many series to rank over this range (577+); showing per step | the series behind the top-k did not fit in one answer; narrow the range |
| A: Per step: used by expression B | the query is used by an expression ref, which is computed per step, so its source is too |

On a refresh the set is chosen again for the new window; when it changes, the old lines fade out
as the new ones come in, and a series that stays keeps its colour. Alert rules and their backtests
always evaluate `topk` per step, as PromQL does.

### How many series show

A panel of several series has a small button at the end of its header that says how many of them show, such as **All 412**. With ten series
or fewer it comes with the panel's other tools, when you point at the panel. Press it to choose:

- **Top 10**, **20**, **50** or **100**: the highest over the whole time range, by their average. Bar charts, bar gauges, tables and pies go by
  the value that they show. Each series keeps its colour. Where the values are stacked, in bars, stacked lines and a pie's parts, the
  others are one last part, **Other (402)**, and the total stays right. A chart of several stacks, on two axes, up and down, or in groups by
  override, has one for each, such as **Other (20), right axis**, and values below zero have their own, **Other (30), negative**. Lines that
  an override takes out of the stack are left out without one. A table goes by its first column of values.
- **All**: a chart draws 500 at most, and the button then says **500 of 1,200**. Bar gauges and tables have them all, and a bar chart draws as many as fit and says so
  below it.
- **Range**, on lines that aren't stacked: a band from the highest to the lowest value of all series at each moment, with their average as the
  strong line in it. The card, the legend and the table have those three. Lines of two axes, and lines drawn upside down, have bands of their
  own. Where the panel or an override stacks any lines there is no Range: a panel saved with it shows all.

In a narrow panel the button says less, **Top 10** or only its sign, so that the title can be read.

It happens at once: nothing is asked of the data source. It is your own view, on this page, until you leave it, as when you isolate a series in
the legend; the board stays as it is. What everybody sees at first is **Series shown at first** in the [panel editor](#the-panel-editor).

A pie of six parts or fewer shows them all. With several queries, each has a top or a band of its own. Where a query [chooses a top itself](#top-k-over-the-range) the button says
which, and **All that the query gives** is what it has without a choice of yours. Bars in groups, a table with several queries or with a
row for each time, stats, gauges, heatmaps, state timelines, maps and logs always show what they have.

### LogQL panels

A LogQL panel runs its query against the board's time range, as a PromQL panel does: the query as
you wrote it, with the values of the board variables it uses, which the server puts in. What it
draws depends on its **visualisation** and on the answer, a log query (such as
`{app="checkout"} |= "error"`) or a metric query (such as `rate({app="checkout"}[1m])`):

| Visualisation | A log query | A metric query |
|---|---|---|
| **Auto** | the log lines | a line chart, one line per series |
| **Logs** | the log lines | "A metric query has no log lines. Choose Auto or a chart." |
| **Bars** | the log volume: lines per time step, stacked by level | a bar chart of the series |
| **Line**, **Heatmap**, **Stat** | "Line, Heatmap and Stat draw metric queries. Choose Auto, Logs or Bars for log lines." | that chart of the series |

**The log lines** are the list of Query › LogQL ([Query: LogQL](explore-logs.md#the-log-lines)),
named "Log lines: `<panel>`", **newest first**:

- **Newest first** and **Oldest first** set the order. A new order loads the lines again.
- **Wrap lines** wraps long lines onto several rows; nothing is loaded again.
- **Filter lines** narrows the panel's list to the loaded lines that contain the text, ignoring
  case, without changing the panel's query ([Query: LogQL](explore-logs.md#the-log-lines)).
  **Load more lines** under the matches loads the next page; **×** or **Escape** clears it.
- **The minimap** at the right of the list marks where the loaded lines' errors are, with
  **Previous error** and **Next error** above it ([Query: LogQL](explore-logs.md#the-log-lines)).
  **Display** › **Minimap** hides or shows it, and **Display** › **Prettify JSON** lays each JSON
  line out over several rows, and **Display** › **Dedupe** folds runs of the same line into one row
  with a count ([Query: LogQL](explore-logs.md#the-log-lines)), for you on this page.
  Both start from the panel's saved display each time the board opens. With a filter typed,
  **Display** › **Context lines** shows 2, 5 or 10 lines around each match; it is never saved and
  goes back to **None** when the filter is cleared.
- **Show** › **Patterns** lists the panel's lines grouped by pattern, with **NEW** for a pattern
  absent from the baseline window, its count and a small chart of when it happened, and **Baseline**
  and **Sort** in place of the line controls ([Query: LogQL](explore-logs.md#patterns)). It works
  for a query that is only a stream selector; **Lines** shows the lines where you left them. While
  Patterns is shown the header's **Partial data** or **Warnings** badge is the patterns' own (none
  while they load), and the lines' again in Lines. Full screen shows the same patterns without
  loading them again.
- **Expanding a line.** A JSON or logfmt line has a **›** after its level: press it (or **→** on
  the focused line) to show its fields under it, with values exactly as written; it never opens the
  Inspector ([Query: LogQL](explore-logs.md#the-log-lines)). Open lines are not saved.
- **Paging.** The lines arrive in pages of 1 000. The next page loads when you scroll within 50
  lines of the end, so a board of log panels loads one page each until you read on. **End of
  results** marks the last line. When lines loaded again differ from the first time, the list says
  "These lines changed since they were loaded." with **Run again**.
- **Saved display.** In the panel editor, a **Logs** panel has **Log display**: **Order**, **Wrap
  lines**, **Show level** (the level tag before each line; cleared, the tag is not drawn and the
  level is still read out to screen readers), **Show minimap** (on unless cleared), **Prettify
  JSON** (off unless set), **Dedupe** (Off, Exact, Numbers or Signature), **Show** (Lines unless
  set to Patterns), **Baseline** (7 days earlier unless set to Previous window or 1 day earlier) and
  **Row labels**, label names separated by commas
  (up to 8, such as `app, pod`), shown as `name=value` before each line's text. They are saved with
  the board, and the panel starts from them each time the board opens. A server that does not know
  them yet refuses the save with "This server does not support saved log display options yet".
- The order, wrap, **Display** items, **Show** and **Baseline** in the panel's own toolbar belong to
  you on this page (**Sort** always starts at Care): they
  start from the saved display, are not saved with the board and not in its address, and go back to the saved
  display when the board opens again or someone saves a new one. **Filter lines** is never saved:
  the panel starts unfiltered each time the board opens, and full screen has its own filter.
- **Full screen** shows the same list, larger; the panel says "Shown at full screen" until you
  close it. Nothing is loaded again.

**The log volume** (Bars on a log query) is the bar chart of Query › LogQL's Volume card: critical,
error, warning, info, debug, trace and lines without a level, from the bottom up, in "lines". Its
legend isolates a level as other legends do (see [Legends](#legends)), and its thresholds are drawn
on the stacked value axis. A **brush** across it (drag with the right mouse button, or **Alt** and
drag) sets the board's time range to that span, and every panel runs again for it.

**When it runs.** A log-lines panel loads its first page when it scrolls into view. Scrolled out,
it keeps its lines; when you scroll back with nothing changed, they show at once without a request.
A new time range (the picker, the window keys, a brush, **Narrow the time range**), **Refresh
now** and a change to a variable it uses load the first page again: at once on screen, and when it
scrolls in off screen. A panel with another visualisation asks the server what the query returns
(one line at most) and, for **Bars**, the volume at the same time, so it shows one chart; a new
time range cancels both. A variable the panel does not use changes nothing. While a log-lines
panel's editor is open, the preview loads the lines and the panel behind waits; **Done** loads them
again for the panel. A panel with another visualisation shares the preview's request instead, as a
PromQL panel does: the panel behind shows the same answer, and **Done** asks for nothing new.

The panel's states are those of [PromQL panels](#promql-panels): "Add a query", "Set a value for
`$name` to run this panel", "Loading", the error with "(line 1, column 7)" and **Narrow the time
range**, and the **Partial data** badge (the notices of every page loaded so far). **Open in
Query** opens Query › LogQL once the panel has its answer (see [Open in Query](#open-in-query)).

### Legends

A line or bars panel shows a **legend** under its chart, or [beside it](#beside-the-chart): one row per series, at most 50, in the
order the data source returned them (the footer says "Showing the first 50 of N series" when there
are more).

- **Columns:** a colour swatch and the series name, then **Mean**, **Max** and **Last**, in tabular
  numbers in the panel's unit. Choose a column header to sort by it (descending first; choose it
  again to flip). That sort is yours alone and isn't saved.
- **Values.** Under **Legend** in the panel editor choose any of **Min**, **Mean**, **Max** and **Last**, at least one. They
  always stand in this order.
- **Sort by.** The order that the legend, a list too, has for everybody: by **Name** or by a value, shown or not, **High first** or
  **Low first**. A header that you choose goes before it until the board's own sort changes. **As answered** is the order in
  which the data source returned the series. While the pointer or the keyboard is in the legend the rows keep their
  places through a refresh, so none moves away under a press; they take their order when you leave.
- **Select.** The round toggle before a name selects the series on every panel
  ([Inspect and select](#inspect-and-select)).
- **Click to isolate.** Choose a series name to draw that series alone; choose it again to show all
  of them. The legend is local to the panel: isolating or sorting never makes a new request, and is
  never saved. When a refresh no longer returns the isolated series, all series show again.
- **Threshold highlights.** With [thresholds](#thresholds), a mean, max or last value beyond a
  threshold shows in the threshold's state: its colour, its glyph (◐ Watch, ◉ Degraded, ■ Failing)
  and, for screen readers, its name.
- **Short panels.** Below 240 px of panel body (a panel 5 rows high or less), the legend is
  **compact**: the swatch, name and last value of each series, which isolate as the table rows do,
  and **Legend table**, which opens the full table (sort, isolation and highlights) in a popover.
  Escape closes it.
- **Follows the cursor.** While you hover the chart, the **Last** column (and the compact legend's
  values) shows each series' value at the crosshair, under a "Value at hh:mm" header; it returns to
  Last when you move off the chart.
- **Hidden.** Set **Legend** to **Hidden** in the panel editor to show the chart alone.
- **List.** Set **Legend** to **List** for a compact legend that leaves the chart its height: each
  series is one short item (its colour dot, its name and its last value) and the items wrap. Under
  the chart (**Legend placement** **Bottom**, the default) the list takes at most two lines and
  scrolls past them, so a 12-series panel 6 rows high keeps a full-height plot; at the **Right**
  it is one column, always a third of the panel's width; a longer name ends in "…". In a panel under 360 px wide a third is too narrow
  to read, so there the list is at the bottom. Clear **Last value** to show the names
  only. A list item isolates its series as a table row does, and shows the value at the crosshair
  while you hover the chart; the list has no Mean and Max columns. A server that
  does not know list legends yet refuses the save with "This server does not support list legends
  yet".

#### Beside the chart

Set **Legend placement** to **Right** to have the table beside the chart, at the full height of the panel. The chart gets lower
panels to itself this way: one value fits beside it from a panel about 580 px wide, half a board on a laptop.

- **When it fits.** Each value takes 96 px and a name at least 120 px; the chart keeps at least 280 px, and the values and names take
  at most 56 % of the width. So one value needs 552 px of chart and legend, two need 648, three 793 and four 965. In a
  narrower panel, and always on a phone, the legend is below the chart, as if you had chosen **Bottom**; the editor then
  says "Shown below on the board: beside the chart it needs a wider panel." A panel of three rows is too low for a table beside. Full screen decides by its own size.
- **Nothing moves.** Only the panel's size and the number of values decide the place and the widths, never a name or a value. So
  the chart keeps its size when the board refreshes, when you hover, and when a series comes or goes.
- **Long texts.** A name or value that is too long ends in "…"; hover the row to read it whole.
- **While you hover the chart** the header over **Last** is the time at the crosshair.
- **Selecting a series on every panel.** The table beside has no **Select** toggles, so that the names have their room. Click the line in
  the chart instead, or press Enter at the crosshair ([Inspect and select](#inspect-and-select)). A selected series is
  highlighted in the table.

A server that does not know these settings yet refuses the save with "This server does not support this legend setting yet".

#### Legend names

By default a series is named by all its labels, such as `up{instance="n1:9000", job="clickhouse"}`.
Set **Legend name** in the panel editor to name it by a template instead: each `{{label}}` is
replaced by that series' value of the label.

| Legend name | Series `{instance="n1:9000", job="clickhouse"}` reads |
|---|---|
| `{{instance}}` | `n1:9000` |
| `{{instance}} select` | `n1:9000 select` |
| `{{ job }} / {{instance}}` | `clickhouse / n1:9000` |
| `{{pod}} select` (no such label) | ` select` |
| `{instance}` or `{{}}` | written as it is |

- The name is used everywhere the panel names a series: the legend table and compact legend, the
  tooltip, the crosshair's spoken text, the Inspector, a bar chart's or map's names, bar list,
  table view and CSV, and a state timeline's row names and its table view. A series with a legend
  name of its own query (a multi-query panel) keeps that name.
- Only the name changes. Two series that read the same name are still two rows that sort, isolate
  and select apart; a bar chart adds the label that tells them apart (`n1 select · job="a"`).
- Under the field, the editor lists the labels of the preview's result ("Labels: instance, job").
- At most 256 characters. Clear the field to name series by their labels again.
- A server that does not know legend names yet refuses the save with "This server does not
  support legend names yet".

### Thresholds

A panel can have up to 8 **thresholds**: values that mark a state, set in the panel editor.

- **Direction.** **Worse when: Above the value** means a value at or above a threshold is in its
  state; **Below the value**, at or below it.
- **Steps.** Each threshold has a value, a state (**Watch**, **Degraded** or **Failing**) and an
  optional label. A value is 0, or a number between 1e-9 and 1e15 in size (for example `1.5e9` or
  `-0.25`); two thresholds cannot have the same value. A value beyond several thresholds takes the
  most severe state it crosses.
- **Values or percent.** On a **Stat**, **Gauge**, **Bullet** or **Bar gauge**, **Steps in** chooses **Values** or **Percent**. A
  percent is of the range from **Min** to **Max**: with 0 and 500 GB, 80 % is 400 GB. A tile with a Min or Max [of its
  own](#a-unit-or-a-range-per-tile) is judged by its own range, so one rule fits disks of every size. A unit in percent has its
  range already, 0 to 100. Otherwise set both; until then nothing is judged: a gauge or a bar is grey and says **No thresholds**, a stat has no colour, and the editor says **Percent needs Min and Max**. The
  range is never taken from the data, or a tile would change its state because its neighbour did. Switching converts the numbers.
- **Its own for some.** Under [Overrides](#overrides-per-series), the property **Thresholds** gives chosen tiles, bars of a bar gauge or columns of a table
  thresholds of their own, in their own unit, in place of the panel's. It starts with a copy of the panel's. A column's are values.
- **On line and bars charts**, each threshold is a dashed line in its state's colour across the
  plot, with its label (or `≥ value` / `≤ value` when it has none) after the state glyph. Labels
  that would overlap are stacked, a long label is cut with "…", and labels that do not fit are
  gathered in a "+N" chip; Tab reaches a cut label or the chip, and its tooltip shows the full text.
  The value axis stretches to show every threshold; when you have fixed the axis (zoom), a threshold
  outside it shows only its label, at the edge of the plot. The chart's description lists every
  threshold for screen readers.
- **On stat panels** (see [Stat tiles](#stat-tiles)).
- Thresholds on a heatmap or logs panel are kept but not shown.

### Stat tiles

A stat panel shows one number: the scalar, or the last value of the first series. With a range
query, a **sparkline** of that series runs under the number when the panel is tall enough (104 px
of chart). The sparkline shows the trend: it joins the points across gaps in the data, and a
single point shows as a dot. A panel whose graph mode is **none** (`options.graphMode: "none"`, for
example from an imported dashboard) shows the number alone, with no sparkline. The number is centred and
grows with the tile. **Query
type** in the panel editor chooses how the number is found: **Range** (the default) runs a range
query over the time range and takes its last value, with the sparkline; **Instant** runs one
instant query at the end of the time range and shows its value alone, with no sparkline: cheaper,
and the meaning of a single number. A refresh runs that one instant query again. A server that
does not know the option yet refuses the save with "This server does not support instant stat
panels yet". A tile
draws its number and sparkline again each time it scrolls back into view, so a browser that
discarded the drawing while the tile was off screen does not leave it blank. With thresholds, the tile also shows:

- a **state chip** in the panel's header: the state of the value (OK when it crosses no threshold,
  Unknown when there is no value);
- the **threshold text** under it: the threshold the value crossed, in its state's colour, or else
  the next threshold it would reach, muted. A tile too low for it leaves it out.

The number and its trend shine in one colour: the state's with thresholds, else the panel's own. **Colour**
in the panel editor's stat options chooses how it is used:

| Colour | A healthy value | Watch, Degraded, Failing |
|---|---|---|
| **Value** | coloured number and trend | the same, in the state's colour |
| **Background** (the default) | the whole tile is filled with the colour, header included | the same: yellow, orange or red |
| **None** | plain number, coloured trend | plain number with the state's glyph |

### Pies

A **Pie** panel shows how up to six parts make a whole: each slice is its share of the total, with
its percent on it when it fits, and a legend beside it with each part's value and percent. No two
slices of a pie have the same colour (but parts of one log level, which keep the level's colour, parts whose colour you chose, and parts
coloured by thresholds). A slice too thin to see joins one **other (n)** slice; the legend lists its parts, and each
of them can be clicked on its own. A pie with more than six parts, a negative or missing part, or
nothing but zeros cannot show a whole, so it is drawn as bars instead and says why under the chart
(`9 parts: shown as bars`). Point at a slice for its details, or Tab to the pie and use the arrow
keys; click a slice (or press Enter) to select it, open it in the Inspector and filter the board on
its label. **other (n)** selects all its parts and never filters: pick one of them in the legend or
the table. Shift+T shows the table, with a **shown as** column naming the slice each part is drawn
in. In the panel editor, **Style** sets how the pie looks: **Dial** (the default), a thin bright ring
with a scale around it; **Clean**, flat slices with fine gaps; **Raised**, one ring that stands off the
panel; and **3D**, a solid ring seen from above. A 3D pie looks good on a wall, but the tilt makes
slices at the front look larger than they are, so read its percents. **Donut** cuts a hole with the
total in it (on by default; a 3D donut's hole is empty), **Labels** puts the percent, the value, the name or nothing on the slices, and **Values are parts of a whole** lets
Auto choose a pie for such a query. **Query type** comes first
([Range or Instant](#query-type-range-or-instant)).
**Several series.** A stat whose query returns more than one series shows a **grid of tiles**, one
per series (at most 64; the largest, the smallest and the worst are always kept, and the line under
the grid says how many are shown). Every tile shows its series' name and value, sorted largest
first. Tiles too small for both show the value alone (a
percentage without its decimals, if they have no room), and still smaller ones only their colour and, with a
problem, its glyph: point at a tile, or tab to it, to read its name and value. A stat set to **Single** that gets several series says so under the grid (`3 series: shown
as a grid`). A tile whose value crosses a threshold shows its state's glyph and colour, so a
failing tile stands out from the healthy ones, and the panel header counts them (`■ 1 failing · ◐
1 watch`). In the panel editor:

- **Layout**: Single or Grid. **Text**: Auto (the value alone for one tile, name and value in a
  grid), Value (a single tile only), Value and name, or Name. **Orientation**: Auto (a square-ish
  grid), Horizontal (one row) or Vertical (one column).
- **Colour**: Value colours a value that crosses a threshold; Background tints the whole tile in
  its state's colour; None keeps the tiles plain. The state glyph shows in every mode.
- **Graph**: Sparkline or None. **Min** and **Max** fix the sparklines' scale (values beyond it are
  counted under the tile).
- **Baseline**: 1 h, 1 d, 7 d or 28 d runs the same query that long before and shows the change
  under each value, `▲ 20 %`, `▼ 50 %` or `= 0 %`. Point at a tile (or tab to it) to read its name,
  value, state, change and the earlier value (`100 /s 1 d ago`), or why there is no change (no
  earlier value, or an earlier value of 0). The value doesn't wait for the earlier one: when that
  takes longer, the change appears under the value once it is there, and until then the tile reads
  "Comparing with 1 d ago…". On a refresh the earlier value and its change stay until both new
  ones are there, for at most 5 seconds; then the new value shows alone until its change comes. If the earlier query fails, the values stay and the
  panel says `Baseline unavailable: the shifted query failed.`

Click a tile, or press Enter on it, to open it in the Inspector. Tab reaches the grid once; the
arrow keys, Home and End move between tiles.

### State timelines

A state timeline shows one row per series, with time across: when each target was up, degraded
or down, or which value (a version, a mode) it had. Choose **State timeline** in the panel editor.
Missing data is never shown as healthy: a gap longer than the query step, a missing sample and a
series with no data are **Unknown**, drawn with diagonal hatching, and read "no data" (or the text
of a no-data mapping). A series the query stopped returning stays as "no longer returned" until it
comes back or the query changes; the line under the chart counts them. The ⓘ button explains that
values are as evaluated at each step, so a stopped source can persist up to the query's lookback.

A value read at a moment, such as `up`, holds from its time until the next one. A rate or a count over `$__interval` or `$__rate_interval` is
about the time before it, so it is drawn over that.

**Value mappings** (in the panel editor) name values: a **Value**, a **Range** (from, and below a
second number) or **No data**, each with a text and a colour. A state colour (OK, Watch, Degraded,
Failing, Unknown) makes it a health state, drawn in that colour with its glyph; a numbered colour
makes it a category, drawn with its colour and a pattern, so it is told apart even in greyscale.
The first mapping that matches a value names it; an unmapped value shows as a category with the
value itself. Past seven categories, the rest are drawn together as "other (n)". No data is
always Unknown: its mapping can rename it, not recolour it. **Show values** draws each value's
text in its segment (Auto when the rows are tall enough, Always, or Never), **Row height** is the
bar's share of a row (0.5 to 1) and **Rows per page** pages long lists (a row is never shorter
than 16 px).

Failing, degraded and watch stand out: healthy segments are drawn quieter, a row with a problem
shows its worst state's glyph beside its name, and the pager under the chart shows the glyph of a
problem on another page. Changes shorter than 6 px merge into one grey "n states" mark; a watch,
degraded or failing state inside it is drawn over it in its colour, so no problem
disappears. On a long range such a problem is drawn wider than it lasted, one or two pixels, or it couldn't be seen: a row with
many short problems looks worse than it was. The line under the chart says so; hover for the real time, or zoom in.
A state that has just begun shows at the right edge, however long the range. The line under the chart says how many such marks there are; hover, or zoom in, to
see them. The legend lists every state, category and the merged mark.

Hover a segment to see its value and what is drawn there. Click it (or focus the chart, move with
the arrow keys and press Enter) to open the Inspector with the value at that instant, "Shown as"
for what is drawn (with "(reduced: n parts)" on a merged mark, and its members), and the run's
time range selected on every chart of the board. While a segment has the keyboard's focus the chart waits with a refresh
until the segment is older than the time range; Escape lets it go on at once. **Shift+T** shows every part as a table, with
**Export CSV**. At most 500 series are drawn ("Showing 500 of N series").

### Table panels

A **Table** panel shows a query's result as rows and columns.

- **Rows.** By default there is one row per series. Each label is a column, followed by the last
  value; Reducers in the panel editor add Mean, Max and the others. **Rows: Time** gives one row
  per timestamp instead, with a column per series.
- **Query type.** **Range** (the default) reads the series over the whole time range and reduces
  each to its values. **Instant** sends one instant query at the end of the time range instead:
  each series' value now, one row per series. A server that does not know instant tables yet
  refuses the save with "This server does not support instant table panels yet".
- **Several queries.** With two to four queries, each query's rows follow one another after a
  **Query** column. **Join by** a label (for example `instance`) puts every query's value for that
  label on one row, as `Last #A`, `Last #B` and so on. A query without a value for a row leaves its
  cell empty.

The caption above the grid reads `<shown> of <n> rows`.

- **Sort.** Choose a column's name to sort by it: ascending, then descending, then not sorted.
  Shift+click adds a second or third sort column.
- **Column menu.** Open it with the menu button next to the name, or press Enter on a focused
  header. It sorts, filters (`Filter…`: contains, regex, comparison, between or an expression such
  as `Value > 5 and not job = "api"`), hides, freezes the columns up to that one, and moves the
  column left or right. A filtered column shows a funnel. An expression names a renamed column as it was
  before (`` `Last #B` ``, in back quotes); the filter window says which.
- **Name, unit and decimals.** In Edit mode, and in the panel editor's preview, the column menu starts with
  **Rename…**, on a column of numbers **Unit…** and **Decimals…**, and **Values…** ([value mappings](#value-mappings)). They open a small window at the
  column: give it a **Name** (`Memory` instead of `Last #B`), a **Unit** of its own (or **As the table**),
  **Decimals**, and a text to show **When empty**. The table changes as you type; **Reset** gives back what the
  column had. Only the header changes with the name: sorting, filters, links and the column's place stay.
- **Dates.** For a column whose numbers are times, choose the unit **Date from milliseconds** or **Date from
  seconds**: the cells read as `2025-12-27 12:00:00` in the board's time zone. Sorting, filters and the export
  use the number.
- **Resize.** Drag a column's right edge, or focus it and use the arrow keys (8 px, or 32 px with
  Shift). Double-click the edge to fit the column to its contents. Columns you have not resized share
  the panel's width.
- **Reorder.** Drag a header onto another, or press Alt+Shift+← or → on a focused header.
- **Columns.** The Columns button lists every column with a checkbox to show or hide it, and
  Alt+↑ and Alt+↓ move the focused one.
- **Copy and export.** The table actions menu (⋯) has **Copy as TSV** and **Export CSV**. Both
  hold the filtered rows and the visible columns, in their shown order, under the names shown. The values are
  the raw ones, without units.
- **Keys.** Move between cells with the arrow keys, Home and End, Ctrl+Home and Ctrl+End, and
  PageUp and PageDown. Ctrl+C (Cmd+C on a Mac) copies the selected rows.

**Saving your changes.** In Edit mode, the sort, filters, widths, order, hidden columns and frozen
columns are saved with the board, as are names, units and decimals. In View mode they last until you leave the board.

**Rows select across the board.** Choose a row, or press Enter on it, to select its series on
every panel and open the Inspector with the row's values and labels. A joined row selects every
query's series for it, and a time row selects its time. Shift+click or Shift+↑/↓ selects a range
of rows, and Ctrl+click (Cmd+click) adds or removes one row. Esc clears the selection.

**Problems stand out.** With thresholds, a chip above the grid counts the rows by their worst
state, for example `■ 3 failing · ◐ 2 watch`. Choose it to go to the first of the worst rows.
**Show issues only** hides the rows that are OK.

In the panel editor, the Table card has **Rows**, **Labels** (a column per label, or one Series
name), **Reducers**, **Join by** (with two or more queries), **Frozen columns** and **Columns**.
Columns sets each column's visibility, order (Alt+↑/↓ on its handle), **Cell** (Auto, Coloured
text, State, or Link with a URL template such as `/t/demo/query/promql?q=${instance}`) and **Width**. Coloured
text and State need thresholds, the panel's or the column's own, and say so otherwise. **Name and format…** under a column goes to its card under
[Overrides](#overrides-per-series), where a rule can also cover several columns at once: **Columns with** a name, a
pattern such as `^Last.*`, a type or a query.

A server that does not know tables yet refuses the save with "This server does not support table
panels yet". It refuses a bar gauge the same way.

### Bar gauge panels

A **Bar gauge** panel draws one bar per series, all on one scale, with the unfilled part of each
track showing the headroom to the maximum. It suits many values against one limit: disk usage per
host, quota per tenant.

- **Scale.** Every row shares one scale, unless [an override](#a-unit-or-a-range-per-tile) gives it its own. It starts at 0 (or at the lowest value, when a value is
  negative) and ends at 100 % for percent, 1 for a 0–1 ratio, or otherwise a round number just
  above the largest value or threshold. Min and Max in the panel editor fix either end.
- **Modes.** **Basic** fills each bar in its threshold state's colour (or its series colour without
  thresholds). **Gradient** shades each bar through the thresholds' colours along the scale, so a
  colour always means the same value. **LCD** draws segments; each lit segment takes the colour of
  its own place on the scale, so a 95 % bar with a failing threshold at 90 turns failing past 90.
- **By value.** Without thresholds the bars can take the colour of their value, from low to high on one scale of colours: under **Overrides**, **All bars**, choose **By value**
  ahead of the colours ([a colour of its own](#a-colour-of-its-own)). **Gradient** then runs through the whole scale along each bar, and **LCD** gives each segment the colour of its place. The colours say how high a value is, not whether it is good or bad; for
  that, set thresholds, which win.
- **Thresholds.** Each threshold is a tick across every track. A row that is not OK shows its
  state's glyph (■ failing, ◉ degraded, ◐ watch) before its value.
- **Many rows.** Up to 2 000 rows scroll inside the panel with the mouse wheel. Past 2 000, the
  panel keeps the highest, the lowest and the worst rows, and a line under the panel says how
  many it shows. The line is there only when something is missing. A vertical gauge shows as many columns as fit.
- **Problems stand out.** With thresholds, a chip above the bars counts the rows by state, for
  example `■ 3 failing · ◉ 1 degraded`. Choose it to go to the first of the worst rows: it scrolls
  into view and takes the keyboard focus. **Show issues only** hides the rows that are OK until you
  leave the board.
- **Rows act like bars.** Hover a row for its value and the window it was reduced over. Choose a
  row to select its series on every panel, open the Inspector and set the board filter of its label
  (choose it again to remove the filter). Drag across rows, or use Shift with the arrow keys, to
  select several.
- **Keys.** Tab to the gauge, then use ↑ and ↓, Home and End to move between rows (the gauge
  scrolls with you), Enter to choose one and Shift+T for the table view.
- **Table view.** Shift+T or the panel menu's **Show as table** lists every row with its name,
  value, the scale's min and max, its state and whether it is drawn; **Export CSV** saves them.

In the panel editor, the Bar gauge card has **Query type** ([Range or
Instant](#query-type-range-or-instant)), **Mode**, **Orientation**, **Sort** (including **Worst
first**: failing rows, then degraded, then watch, each by value), **Min**, **Max** and **Track**
(show the headroom).

### Histograms

A **histogram** panel shows how a query's values are spread: bars over value bins, with no time
axis (the time range only chooses which values). Choose **Histogram** as the kind in the panel
editor. Its options:

- **Query type**: **Range** (the default) pools every sample over the time range; **Instant** bins
  each series' value at the end of the time range, one value per series, which is a much smaller
  download on a large estate ([Range or Instant](#query-type-range-or-instant)).
- **Bins**: Auto, a **Bin count** (1 to 200), or a **Bin width** (on a linear axis).
- **Value axis**: Linear or Log. A log axis leaves out values at or below 0, and says how many.
- **Group by label**: one bar colour and pattern per value of that label. The 7 largest groups are
  drawn; the rest are merged into **other (n)**. **Groups**: Stack or Overlay.
- **Cumulative**: None, a **CDF** or an exact **ECDF**, on a 0–100 % axis on the right.

Hover a bar for its range, count and shares. Click it, or press Enter on it, to select its series
and open the Inspector on that bin. Drag across bins to select the series of a value range; Esc
clears the range, then the selection. Values that cannot be drawn (infinite, out of range, or
at or below 0 on a log axis) are counted under the chart; click a count to see which groups they
came from. Bins cut off from the main distribution carry a small marker, so outliers stand out.
**Show table** (or Shift+T) lists every bin per group, with Export CSV. More in
[the histogram panel](../client/histogram.md).

### Query type: Range or Instant

Bar charts, pies, bar gauges and histograms have a **Query type**, first in their card in the panel
editor, as stats, tables, gauges and bullets do:

- **Range** (the default) reads each series over the whole time range. A bar chart or pie reduces
  it to one value with its **Reducer**, and a bar gauge with its saved reducer (the last value by
  default; its card has no Reducer field); a histogram pools every sample.
- **Instant** sends one instant query at the end of the time range: each series' value at that
  moment. A bar chart, pie or bar gauge shows that value. On a bar chart or pie the **Reducer** is
  greyed out and not used, but kept for when you switch back; a histogram bins one value per series, and its tooltip
  says "Values at 13:00". A refresh runs that one instant query again. A bar chart's baseline
  compares with the value one offset earlier. Top-k is not ranked over the range: one instant
  query is already one set.

Instant is for PromQL. On a LogQL query the **Instant** button is disabled, and a panel saved as
Instant that runs a LogQL query runs over the time range and says "Over the time range: Instant is
for PromQL" in its header; its **Reducer** stays editable, since the range run uses it. Switching
the query language keeps the choice, so switching back to
PromQL makes the panel instant again. A server that does not know instant bar charts, pies, bar
gauges or histograms yet refuses the save with "This server does not support instant bar charts,
pies, bar gauges or histograms yet".

### Gauge and bullet panels

A **Bullet** panel draws each value as a bar against its thresholds and an optional target: the
best way to read "where is it, and how far from where it should be". A **Gauge** panel draws the
same values as arcs, for boards that want the familiar dial. Both work like stat tiles: one tile
per series, reduced over the time range by the panel's reducer, in a grid when there are several.

- **Scale.** Every tile shares one scale. It starts at 0 (or at the lowest value, when a value is
  negative) and ends at a round number above the largest value, threshold or target; a percent
  panel stays at 100 % unless a value or the target is above it. Min and Max fix either end.
- **Gauge.** A 240° arc: the grey track, the value arc in its threshold state's colour (or its
  series colour without thresholds), and, with **Bands** on, a thin ring outside it with each
  threshold band; the band the value is in is drawn at full strength. The value is in the middle
  with its state's glyph (■ failing, ◉ degraded, ◐ watch) when it is not OK, and min and max sit at
  the ends. A tile smaller than 64 px keeps the value and glyph and says **Arc hidden: tile too
  small**.
- **Bullet.** The threshold bands are faint ranges behind a narrower bar for the value; the target
  is an upright line. Beside the value, `▼ 12 % vs target` says how far it is from the target: the
  arrow takes the state colour only when the miss is on the bad side of the thresholds. A single
  bullet has a value axis; several share one scale and stack, one per row (or per column when
  vertical).
- **Baseline.** With **Baseline** set, a dashed tick marks the value at that offset (for example
  a day before), and the change shows under the value.
- **Problems stand out.** In a grid with thresholds, a chip above the tiles counts them by state,
  for example `■ 3 failing · ◐ 2 watch`. Choose it to go to the first of the worst tiles.
- **Keys and choosing.** Tab to the tiles, then use the arrow keys, Home and End to move between
  them. Enter, Space or a click opens the Inspector with the value, the target, the scale and the
  state. Shift with the arrow keys selects several tiles on every panel; Esc clears the selection.
  There is no crosshair: the values are reduced over the time range.
- **Table view.** Shift+T lists every tile with its name, value, target, the scale's min and max,
  its state, its baseline, the change and whether it is drawn; **Export CSV** saves them.
- **Auto.** A panel on **Auto** stays as it was saved: the editor's preview shows a bullet when a
  single value has a threshold or a target, with the note **Auto shows a bullet: the panel has a
  threshold**, so you can choose Bullet.

In the panel editor, the Gauge card has **Query type**, **Reducer**, **Layout**, **Baseline**,
**Min**, **Max** (the scale the preview drew shows as the placeholder) and **Bands**. The Bullet
card has the same, then **Target** (in the panel's unit) and **Orientation**. The 3D view of these
panels comes with their 3D form.

### Event markers

Deploys, configuration changes, feature flag changes and notes show on a board's time charts as
**event markers**: a thin vertical line at the event's time across the plot, with a label above it
(INT-031). They are the organisation's annotations: a CI pipeline or a script posts them through
the [Annotations API](../server/annotations-api.md), and every board of every tenant shows the ones
in its time range. There is no way to add or edit a note on the board yet.

- **Where.** On line, stacked bars and heatmap panels, in the full screen view and in the panel
  editor's preview. Stat and logs panels show none. A chart reserves the label strip above its plot
  as soon as the board has any marker, in view or not, so zooming and panning never move the plot.
- **Labels.** A label is the kind's glyph and the text: ◆ for a deploy, ⚙ for a config change, ⚑ for
  a feature flag; a note has no glyph. A label that does not fit before the next one is cut with
  "…" or shortened to its glyph; near the right edge it sits to the left of its line. Markers less
  than 24 px apart share one **+N** chip. A marker is never dropped: on a very narrow chart all the
  markers share one target with no text.
- **Reading them.** Tab reaches each label or chip after the chart's crosshair; hover or focus
  shows a tooltip with each event's kind, text and time, and its end time for an event with one,
  for example `Deploy · v2.31 · 00:15:00`. The chart's description ends "Events in view: N." for
  screen readers. Clicking a marker does nothing yet.
- **Time range and refresh.** The markers follow the board's time range, including a zoom or pan
  while you drag; a new range keeps the old markers until the new ones arrive. **Refresh now**
  reads them again.
- **Notices.** Above the panels, "Showing the newest 500 events in this time range." means the range
  holds more than 500 (zoom in to see the rest), and "Events could not be loaded." means the
  server did not answer; the panels still load.

### Widgets

A board can hold **widgets**: Text panels (notes, runbooks, a code snippet), Board lists (links to
other boards, [below](#board-lists)) and Clock panels (the time in several zones, with a countdown).
A widget has no query: it never runs a metrics or logs query, has no chart, and offers no Open
in Query, Copy query or Full screen. Text and Clock panels load nothing; a Board list loads the
board metadata it lists (titles, tags and update times).

**Text panels** show their content under the title:

- **Markdown**: headings, paragraphs, emphasis, lists, block quotes, code, links and images. A
  heading in the text sits below the panel's own title. Every link opens in a new tab and says so
  ("(opens in a new tab)").
- **Code**: the text exactly as written, in a monospaced face, labelled with its language.
- An empty Text panel says **This text panel is empty** (**Write Markdown** in Edit mode).
- A long text scrolls inside its panel. While it does, the panel's text area is a Tab stop, so you
  can reach it and scroll it with the keyboard.

Some Markdown is never shown, for your safety: HTML (including embedded pages), links with an
address that is not a web or mail link, and images from another site. A link is shown as its text,
an embedded page as nothing (add a link instead), and an image from another site as a link to it.
The panel editor lists what is not shown ([below](#editing-a-text-panel)).

A Text panel whose settings the server would refuse (for example content over 65 536 bytes) shows
**This text can't be shown:** and the reason, and draws nothing.

**Clock panels** show the time in up to 12 time zones, one row each: the time, the city (or the
row's label), the date, the offset from UTC and, when the zone is already on another day than the
board, `+1 day` or `−1 day`. A sun or a moon tells day (06:00 to 18:00 in that zone) from night,
and night rows are slightly shaded. A clock can also count down to a time, such as a maintenance
window: `in 2 h 15 min`, then `since 21:35 (12 min)` once it has passed (or the countdown hides
itself, if you choose). A screen reader hears each row as one line (`Tokyo, 21:34, Thu 26 Nov,
night, UTC+09:00`) and is told when the countdown reaches 15, 5 and 1 minute and its time. Add one
from **Add widget** → **Clock** in Edit mode; **Edit panel** sets its zones (a blank zone is the
board's time zone), 12 or 24 hours, seconds, the date and the countdown. You can arrange any widget
like a panel:

- **Move and resize** it in Edit mode, with the pointer or with **Move or resize** and the arrow
  keys ([moving and resizing panels](#moving-and-resizing-panels)).
- **Duplicate** or **Remove** it from the **Panel menu**. A copy keeps the widget's content and
  options. A Text panel's, a Clock's and a Board list's menus also have **Edit panel**.
- **Save** the board as usual: the widgets are kept exactly as they were.

A `$name` or `${name}` in a Markdown Text panel is a board variable: it gets a chip in the
[filter bar](#the-filter-bar), and the text shows the value you set. A reference without a value
stays as written. Code-mode text is never filled in, and Clock panels have no variables. A Clock
zone must be a time zone the server knows when you save a board that adds it; a zone already on the
board stays valid. If the server refuses a widget's settings, the save lists the problem under the
status line, as for any panel.

### Board lists

A **Board list** lists other boards as links, so a board can be the place a team starts from. Its
**Show** setting picks what it lists:

| Show | Lists |
|---|---|
| **Starred** | your starred boards, by title ("No starred boards. Star a board with ☆ in its header" when none) |
| **Recent** | the boards you opened most recently, newest first |
| **Search** | the boards whose title contains the search text, or that carry it as a tag; a search field on the list lets you change it |
| **Tag** | the boards with one tag, such as `team:payments` ([board tags](#board-tags)) |

Each row opens its board with the current time range; with ⌘ or Ctrl it opens in a new tab. The
board you are on says ", this board". Search and Tag rows also show up to three of the board's tags
and when it was last updated. The list shows **Rows** boards (10 unless set) and **Show more** adds
as many again. On the search field, Escape clears it first.

A line under the list says how complete it is, for example "showing 10 of 12", or "coverage
unknown" from an older server. **Shift+T** on the list, or **Show as table** in the Panel menu,
shows the rows as a table, with an **Export** to CSV; **Show list (Shift+T)** goes back. When the
boards cannot be loaded the list says so, with **Retry**; when a refresh fails the rows stay, with
the time they are from.

### Open in Query

**Open in Query** (the header tool or the panel menu) opens Query › PromQL with the board's
time range and the panel's query **as the server ran it**: the variables filled in and the
`$__interval` / `$__rate_interval` macros replaced by the panel's values, before the counter rate
is added (the PromQL page adds its own). It is available once the panel has its answer for the current
time range: while the panel is loading, before its first result, or after an error that the server
gave no query for, the tool and the menu item are unavailable. A LogQL panel opens Query › LogQL
the same way: with its query as the server ran it (the variables filled in), once it has an answer.
A PromQL panel's visualisation other than Auto is carried over.

### Saved time range

A board can save a time range (for example the last 6 hours). It applies when you open the board
**from a link in the app** (the board list, the sidebar's Starred and Recent links, or New board),
and when a link has no time range in it (`/t/<tenant>/board/<uid>` alone); a board without a saved
range then opens on the last hour. It does not apply to a shared link, a bookmark or a reload that
carries a time range: those keep the time in the address, so a link always shows what its sender
saw. Panels wait until the board's time is set, so they never query the default range first.

### Sections

A section groups panels under a heading. The heading is a button that collapses or expands the
section (screen readers hear it as expanded or collapsed), and next to it is the number of panels
("No panels", "1 panel", "`n` panels").

Each section sits on its own tinted surface with its panels inside it, and takes a colour of its
own, in turn from a fixed set: the colour tints the section and marks its heading (the arrow and a
small square by the title). A collapsed section is a slim bar in its colour. While you scroll
through a long section, its heading stays at the top of the page.

- A **collapsed section loads nothing**: its panels are not drawn and their queries do not run
  until you expand it.
- In **View** mode, collapsing or expanding is **not saved** with the board. It is kept in the
  address instead (`collapse=<section>` or `expand=<section>`, only where it differs from the saved
  state), so a reload, Back and a copied link show the same sections. It does not add a step to
  the browser history. Entering Edit mode drops it: Edit always starts from the saved state.
- In **Edit** mode, collapsing or expanding changes the board and is saved with it.

### The filter bar

The filter bar (**Board filters**) sits left of the toolbar, in both modes:

- **Board variables.** A board can define its variables (they come with the board, and you edit
  them in Edit mode under **Variables**, [below](#board-variables-in-edit-mode)). Each has a chip, in the board's order, showing its
  label and value: "Node: All", "Node: n1 +2". Pressing it opens a list of the values with a
  search: pick a value to use it; on a variable that takes several values, tick them and press
  **Apply** (or ⌘/Ctrl+Enter). **All** uses every value: by a pattern, or, if the variable is
  set so, [the values in the list](#what-all-means). Picking a value
  clears All, and All clears the values. A value you picked that the list no longer has stays,
  marked **custom**; when the search finds nothing, **Use ‹text›** picks what you typed. At most
  200 values can be picked at once (fewer when they are long), and a value can be at most 200
  characters: values that would break a limit, typed ones too, are greyed out with "Selection too
  large; use All or narrow the search". **Reset to default** goes back to the
  board's saved choice, Escape closes without changing anything, and **Retry** asks again when the
  values could not be loaded ("Values unavailable"). When the server is busy the values are asked for
  again by themselves first, up to three times, and the panels that need them say "Loading". A variable whose values depend on another one
  reads "Waiting for ‹label›" until that one has a value. Panels do not wait for the value lists
  when they do not need them: a variable on **All**, on its default or on a value from the address
  is used at once while its list loads for the picker; only a variable with no default and no
  value in the address waits for its list, to take the first value, and one whose All means the values in the list. Picked values match exactly, including
  case, even where the query ignores case. A board variable may appear in a query in a label
  matcher's value (`{instance=~"$node"}`, `{job="$job"}`), in a LogQL line or label filter
  (`|= "$x"`, `| level=~"$x"`), and in PromQL as a number or duration (`offset $d`); a variable with
  several values needs a regex (`=~`). Anywhere else the panel says the value cannot be written
  where it is referenced, and nothing is sent. In the address the values are `var-<name>`, one per
  value; `var-node=$__all` is All.
- **Text fields.** A board variable of the kind **Text** is a field in the bar: type, then press **Enter** or leave the field. Nothing is
  asked for while you type, and **Escape** puts back what applies. The `×` in the field empties it. A field marked `.*` takes a
  [regular expression](#text-variables). At most 200 characters. On a phone the field has a row of its own.
- **One chip per other variable.** Each `$name` or `${name}` in the board's queries, and then in its
  Markdown Text panels, is a variable (one that stands in a title only has no chip; the `$__…` macros, such as `$__rate_interval`, are not). Its chip reads "Variable `name`: `value`", or
  "not set". Pressing it opens **Variable `name`** with a **Value** field: **Apply** sets the value
  (an empty value clears it), **Clear** removes it. The value is kept in the address as
  `var-<name>=<value>`. A chip follows the queries as you edit them; a value stays in the address
  when its last reference goes, and returns with the chip.
- **Variables in titles.** `$name` or `${name}` in the title of a panel or section shows what is picked: "Memory of $service"
  reads "Memory of checkout", with several values "Memory of checkout, payments, web +4", with All "Memory of All". While the
  variable's list loads it is "…", and without a value the title stays as written. Every place that names the panel says the
  same: tooltips, the Inspector, full screen, its alert windows, copied values and the names of exported files. A long
  value is cut at 60 characters, a title at 200. Another value changes the titles at once, and nothing in the saved board. The
  Inspector keeps the title it was opened with, since it shows the values of that moment. The board's own title takes no
  variables. An alert's page and the board list know no picked value: they show the title as written.
- **`+ Filter`** opens **Add filter** with a **Label** and a **Value**: **Add** adds the filter
  `label=value` (adding a label that is already there replaces its value), **Cancel** closes. Each
  filter is a chip "Filter `label`: `value`"; pressing it lets you change the value (**Apply**) or
  **Remove filter**. Filters are kept in the address as `f=<label>=<value>`, one per filter.

Labels start with a letter or `_` and contain letters, digits, `_` and `.` ("Use a label name:
letters, digits, _ and ., not starting with a digit"). A value is required ("Enter a value") and
can be at most 200 characters ("Use at most 200 characters"). A board can have at most 20 filters
("A board can have at most 20 filters"). A message shows under its field and the dialog stays open;
closing a dialog changes nothing.

A board variable's definition (its values or query, whether it takes several values or All, and
its default) is saved with the board; the values you pick are not, and neither are the other
variables' values or the filters. Those are part of the address, so each
change is a step in the browser history (Back undoes it), a reload keeps them, and **Copy link**
carries them. Changing them never asks about unsaved changes. A variable's value goes into the
PromQL panels that use it: changing it reruns only those panels. A Text panel that uses it shows
the new value; other Text panels do not change. Filters do not change the queries yet.

The board's address (path and parameters) is limited to **4 096 bytes**. A value that would make it
longer is refused: "This would make the board link too long. Remove a filter or use a shorter
value." Removing a value is always accepted. Characters outside ASCII take more room in the
address than they look (up to 12 bytes each).

### Share

**Share** opens **Share board** with **Copy link**. The copied link opens this board with the
current time window, its variables and filters, and the sections you collapsed or expanded. By
default relative times are pinned to absolute times (the link shows the same window later); check
**Keep relative** to share "last hour" as it is. If the browser refuses the clipboard, the link
appears in a field to copy by hand. A hand-made link longer than 4 096 bytes is not copied: "This
link is too long to share. Remove filters or shorten values."

## Zoom and pan

Panning and zooming a line panel paints at once and sharpens:

- **Pan** (the `[` and `]` keys, or dragging the time axis) by up to one window shows the new
  range at full resolution in its first frame: the board keeps one window either side of every
  line panel loaded.
- **Zoom out** (`-`, or the time range picker) about the centre shows data at once: the board
  keeps 3× and 9× the window loaded in the background, at a coarser step, where that takes only a few
  requests.
- **Zoom in** (`=`) shows the data already loaded at once, then sharpens it in a short fade (a cut
  when the system asks for reduced motion).
- **One level of detail.** All parts of a line chart have the same level of detail, whatever you
  loaded first, refreshed or moved to. It changes only when the chart's step does, as when you zoom.
  For long ranges the database keeps averages over fixed blocks of time, and a block can be a little
  longer than the step: a chart with a point every 10 minutes may show blocks of 12 minutes.
- After a refresh, data being checked again is shown under a light hatch until the new data lands.

Data a panel loaded is reused for 5 minutes at most without the server confirming your access; if
your access changes, the board drops what it holds and loads again.

## Starred and Recent

The sidebar's **Starred** and **Recent** groups list boards for you:

- **Star board** (☆ next to the board's title) adds the board to Starred; press it again to remove
  it. Starred lists boards by name. If the change fails, "Could not update Starred. Try again."
  shows next to the star, and the star goes back to what it was.
- **Recent** lists the last five boards you opened, the most recent first, in the order you opened
  them in one browser tab's app. Across browsers or tabs, the order follows each one's clock, so it
  is approximate when the clocks differ. If a computer's clock is more than five minutes fast or a
  day slow, its views are ordered by when the server started handling them, which is also
  approximate.

Both are stored for you on the server, so they are the same after a reload, in every browser and
under every tenant. Another tab of the same browser updates at once; another browser updates when
you return to its tab. A list that cannot be loaded says "Could not load starred boards" or "Could
not load recent boards". A deleted board drops out of both lists.

## Editing a board

**Edit board** or **Shift+E** switches to **Edit** mode. The page title shows "(editing)" and the
toolbar becomes:

| Control | What it does |
|---|---|
| **Add panel** | Adds an empty 6 × 8 panel in the first free place (top to bottom, left to right) and opens it in the panel editor |
| **Add widget** | A menu of the widgets you can add: **Text** and **Board list**. A Text panel is 6 × 6 and starts empty in Markdown; a Board list is 4 × 8 and starts on Starred. Each goes in the first free place and opens in its editor |
| **Add section** | Adds an empty, expanded section at the end, named "Untitled section" until you give it a title |
| **Tags** ("Tags (2)" with two) | The board's tags ([below](#board-tags)) |
| **Variables** ("Variables (2)" with two) | The board's variable definitions ([below](#board-variables-in-edit-mode)) |
| **Save current time range** | Checked when the board has a saved time range. Checking saves the current one with the board; unchecking removes it |
| **Save refresh and time zone** | Checked when the board has a saved auto-refresh interval and time zone. Checking saves the current interval and zone with the board (the browser's zone is saved as "the viewer's own"); unchecking removes them |
| **Discard** | Throws away the unsaved changes: reloads the board and returns to View mode. While it reloads, the board cannot be edited or saved |
| **What changed? (optional)** | There once something has changed: a note for [the history](#the-history-of-a-board), at most 500 characters. **Enter** in it saves. It waits while there is nothing to save, and goes with **Discard** |
| **Save** (**⌘S** on macOS, **Ctrl+S** elsewhere) | Saves the changes as a new version. Disabled when there is nothing to save |
| **Done** (or **Shift+E**) | Returns to View mode; with unsaved changes it asks first |

A line under the toolbar says how the save went: "Saving", "Saved", "Could not save. Your changes
are kept." (try **Save** again), "This board was deleted elsewhere. Your changes are not saved.",
"Could not discard: the saved version did not load. Your changes are kept." (**Discard** could not
reload the board; you can keep editing, save, or try again), or "Problems to fix before saving:
`n`" with the problem shown under its field.

### Sections in Edit mode

Each section's heading row adds:

| Control | What it does |
|---|---|
| **Section `n` title** | The section's title, at most 200 characters. A `$name` in it [shows what is picked](#the-filter-bar) |
| **Add panel** (**Add panel to `<section>`**) | Adds a 6 × 8 panel in the section's first free place, opens it in the panel editor, and expands the section if it was collapsed |
| **Add widget** (**Add widget to `<section>`**) | The same widget menu; the widget goes into the section, which expands if it was collapsed |
| **Remove section** (**Remove section `<section>`**) | Removes the section and its panels |

The heading button collapses or expands the section; this is saved with the board. A board can have
at most 50 sections ("A board can have at most 50 sections").

### Moving and resizing panels

- **With a pointer:** drag a panel by its header; resize it with the handle at its bottom-right
  corner.
- **With the keyboard:** each panel has a **Move or resize: `<panel>`** button. With it focused, the
  arrow keys move the panel one cell, and **Shift** with the arrow keys makes it narrower (←),
  wider (→), shorter (↑) or taller (↓). The new position is announced ("Pods: column 7, row 9,
  6 × 10").

Panels never push each other and gaps are kept: a move onto another panel, or off the grid, is
refused and announced ("… blocked at column …"), and the panel stays where it was. A panel is 1 to
12 columns wide and 1 to 100 rows high; its top row is at most 10 000.

### The panel editor

**Edit panel** in a panel's menu, or **Add panel**, opens the **Edit panel** window over the
dimmed board. It fills the screen less a 24 px margin (16 px on a small screen), up to 1600 px
wide. It cannot be moved or resized, and Tab stays inside it while it is open.

A live **Preview** draws the panel as the board will: the same chart, from the same query and the
current time range. On a screen at least 1200 px wide the window has two columns:

- **Left:** the preview over **Query language** and the queries. Drag the bar under the preview,
  or focus it and press the arrow keys, to make the preview taller or shorter.
- **Right:** **Title**, **Description**, **Visualisation** and its options. Drag the line between the columns, or
  focus it and press the arrow keys, to widen one column.

The queries and the options scroll on their own, and the window keeps your splits until you close
the browser tab. On a narrower screen everything is one column that scrolls under the preview.

Each query editor starts 3 lines tall and grows as you type, up to about 40 % of the column, and
then scrolls. Long lines wrap. Drag the editor's bottom-right corner to make it taller.

The fields:

| Field | Values |
|---|---|
| **Title** | at most 200 characters; empty shows "Untitled panel". A `$name` in it [shows what is picked](#the-filter-bar): the field keeps the text, with "Shows: …" under it |
| **Description** | what the panel shows, at most 2,000 characters, or nothing: the **ⓘ** in its header. Markdown as in a text panel (bold, lists, links), without images; a `$name` in it shows what is picked. A count shows from 1,800 characters on |
| **Query language** | PromQL or LogQL |
| **Query** | the query text, at most 16 384 bytes; the PromQL editor of Query › PromQL, or the LogQL editor of Query › LogQL (below) |
| **Minimum step** | the points are never closer than this, `15s` to `1d` or a variable ([data that arrives less often](#data-that-arrives-less-often)); beside it the step that the panel has now |
| **Data interval** | how often the query's data arrives, the same times; one field per query |
| **Visualisation** | **Auto (`<vis>`)**, naming what auto-vis picked for the current result (see [PromQL panels](#promql-panels); a LogQL panel's reads **Auto (Logs)** for log lines and **Auto (Line)** for a metric query), Line, Bars, Heatmap, Stat or Logs |
| **Unit** | **Auto** or a unit of the catalogue, and **Suffix** for **Custom** (see [Choosing a unit](#choosing-a-unit)); not on a Logs panel |
| **Thresholds** | **Add threshold** (up to 8; "Up to 8 thresholds" when full), then per threshold **Value**, **State** and **Label**, and **Remove threshold n**; **Worse when** sets the direction, and **Steps in** whether they are values or percent, on a panel with a Min and a Max (see [Thresholds](#thresholds)) |
| **Legend** | **Table** (the default), **List** with its **Legend placement** (Bottom or Right) and **Last value**, or **Hidden** (see [Legends](#legends)) |
| **Legend name** | a template such as `{{instance}} select` that names each series (see [Legend names](#legend-names)); not on a Heatmap or Logs panel |

For PromQL the **Query** field is the editor of Query › PromQL, with highlighting, completion
and the **Metric** picker above it ([Query: PromQL](explore-metrics.md)). What you type goes into
the board draft at once, but the query **runs** only when you ask:

- **Shift+Enter** or **⌘/Ctrl+Enter** in the editor, or **Run query**;
- or when you leave the field (Tab, or a click elsewhere in the window) with a query that has not
  run.

Until then the field says "Press Shift+Enter or Run query to update the preview." A run shows
**Loading** in the preview and on the panel behind until the result arrives (a query you ran before
for the same time range shows at once); running the same query again reruns it, and a newer run
cancels an older one. A query error underlines its place in the editor. **Escape** in the editor
moves to **Run query** (closing the completion list first, if it is open); a second **Escape**
closes the window. If the query editor cannot load, the query box is plain text with a message to
reload. Run and Shift+Enter (or Ctrl/⌘+Enter) still run the query. Without query support, the panel
you are editing is drawn over time (other panels say "PromQL support could not be loaded. Reload the
page."): a single value shows as a flat line, and a text value (a string) cannot be shown and
reports the server's error.

For LogQL the **Query** field is the editor of Query › LogQL, with highlighting and completion of
label names and values, and no Metric picker; it runs the same way. Changing **Query language**
keeps the text and runs it in the new language. Running the same query again on a log-lines panel
loads its first page again.

Every other change applies to the draft at once, and the preview follows it: a title shows at
once, and a visualisation, threshold or legend change redraws the result without a new request. Only a change to or from **Bars** can run the query again, when its bars have [longer time steps](#bars-over-time).
Changing the visualisation keeps the thresholds and the legend setting. Thresholds in percent have no meaning on a line, a table or a bar chart: they wait, as
other settings do, and come back with a visualisation that has a range. A threshold **Value** that
is not a number shows "Enter a number", and one outside the range shows "Use 0 or a value between
1e-9 and 1e15 in size."; either stops the save until it is fixed. The panel on the board
behind shows the same chart or message.

**Remove panel** removes the panel from the board. **Done**, Escape or a click outside the window
closes it; focus returns to the panel's menu button (to **Add panel** if the panel was removed).
In Edit mode, closing never undoes anything: your changes stay in the board draft until you save
or discard. **⌘S** / **Ctrl+S** saves from inside the editor, and the save status shows at its
foot.

**Edit panel** from View mode edits that one panel: the board keeps its View chrome (no Edit
toolbar, no **Move or resize** and no drag handles on the other panels). Closing the window with a
change saves it: the window stays open, showing **Saving**, until the save lands, then closes and
the board is in View mode with the change. Closing without a change just closes it. If the save
fails, is refused or meets a newer version, the window stays open with the status (or the conflict
choice), and your change is kept. **Remove panel** in the window, **Duplicate** or **Remove** in a
panel menu, **Edit board** and **Shift+E** switch to the full Edit mode. After a
save with problems, the editor opens on the first panel with one, and each error shows under its
field.

### Overrides per series

**Line**, **Stat**, **Gauge**, **Bullet**, **Bar gauge**, **Bar chart**, **Pie** and **Table** panels have an **Overrides**
section in the editor. It changes how chosen series (or tiles, bars, slices, a table's columns) read, for example one
series in bits on the right axis beside two in bytes.

**All series** (**All tiles**, **All bars**, **All slices** or **All columns** on the other panels) holds what applies where no override says otherwise:
**Decimals** and **No value**, the text shown for a missing value, and on a line **Min** and
**Max**. An empty field is automatic.

**Add override** adds a card. A card says which series it changes, then what it sets:

1. **Series with** (**Tiles with**, **Bars with**, **Slices with** or **Columns with** on the other panels) chooses how to select: by **Name** (pick one of the preview's series or type
   any name), **Regex** (a pattern that fits the whole name), **Type** or **Query** (`A` to `D`).
   The card then says how many series of the preview it matches, in their chart colours.
   **matches 0 series** is not an error: the override waits for such a series. Selecting always uses the
   series' own name, not one an override gives it.
2. **Add property** adds a control for **Unit**, **Decimals**, **Min**, **Max**, **No value**,
   **Display name**, **Colour** ([a colour of its own](#a-colour-of-its-own)), **Mappings** ([value mappings](#value-mappings)) and, on a line, **Axis** (Left, Right or Hidden) and **Style** ([a style per
   series](#a-style-per-series)). A property changes nothing until you
   give it a value; the cross beside it removes it.

Where two cards set the same property for a series, the lower card wins. The card's menu has
**Move up**, **Move down**, **Duplicate** and **Remove**; after Remove an **Undo** takes the card's
place until your next change to the list. A panel holds up to 32 overrides.

A refused value, such as a **Min** above **Max**, shows why in red under its field and waits: it is
applied when another edit allows it, for example once you raise **Max**.

A card with a dashed edge is not saved yet: it says what it still needs. If you close the editor
with such a card, the editor stays open once and points at it; close again to drop the card.
Changing the visualisation keeps the overrides. What the new one does not have
(only a line has an axis and a style, only a table has dates, a gauge, a bullet and a table have no colour of their own, a table, a bar chart and a pie have no limits, a bar chart and a pie
no unit of a series' own, and other visualisations have no overrides) is set aside, and the editor
says so: change back before you save, and it returns. Saving the board drops it.

The other visualisations have no Overrides section, and the server refuses a board that has overrides on one of them:

- **State timeline**: a value has one colour and one text in the legend for all rows, so it can't read differently in each. Name
  the values with its mappings.
- **Histogram**: all series are counted on one axis, so no series has a value of its own to format.
- **Auto**: what it draws depends on the answer. Choose **Line** or another visualisation first.
- **Bars**: the bars share one axis and unit. A **Line** panel with the **Bars** draw style takes overrides.
- **Heatmap**: a cell counts all series together.
- **Map** and **Logs**: a map has one unit and names its marks as the legend does, and log lines have no values.

### A colour of its own

Every series gets one of eight colours by itself, mostly the same on every board. In one chart no two series look alike while there are at most eight (five tiles on a **Stat**, which has fewer colours): where two would
have the same colour, one of them takes the next free one. Which one depends only on the series that the chart has, so everybody sees the same colours, also after a
refresh or a reload, and sorting the legend, showing one series alone or going to 3D changes none. A colour can change when a series that clashes with it comes or goes, for example as you
zoom to a time when fewer series were there. Log levels keep their colours, and with more than eight series colours repeat.

On a **Line**, **Stat**, **Bar gauge**, **Bar chart** or **Pie** panel you
can choose another of the eight for a series, tile, bar or slice: Blue, Ochre, Green, Magenta, Teal, Coral, Violet or Olive. The choice holds in this panel
only; other panels keep the series' usual colour. The colours you choose never move, and you can give two series the same one; the other series take what is left.

- **From the legend.** In Edit mode the small squares in the legend of a line chart have a fine ring. Press one, choose a colour, and the chart, the legend and
  the tooltip change at once. **Undo** goes back to how it was when you opened the choice, and **Automatic** takes the colour away. With the
  keyboard, press the left arrow on a row of the legend. It works in the table, in the list and on the chips, and in the preview of the panel editor.
- **In the panel editor.** Under [Overrides](#overrides-per-series), **Add property**, **Colour**, for one series or for all that a pattern matches. A **Stat**
  also has it under **All tiles**, a **Bar gauge** under **All bars**, where **By value** comes first: each bar is then in the colour of its value. One bar can still have a colour of its own, in an override.

A choice from the legend is an override of that series by its name. Where two series have the same name, it goes by their labels.

**Thresholds win.** With thresholds a tile, bar or slice has the colour of its state, green when it is healthy, so its own colour doesn't show. On a stat whose
colour is **None** only the trend line shows it. The editor says so
under the colours. A line keeps its colour. When you set a line chart to be coloured by value or by thresholds, the lines follow that; only
those on a second axis keep their colour.

**On a Stat** there are five of the eight: Ochre, Coral and Olive would read as a warning over a whole tile. When you change a line panel to a stat, such
a colour is set aside and comes back if you change back before you save.

A server that does not know colours yet refuses the save with "This server does not support a colour of its own yet".

### Value mappings

A value can show as words: `0` as **DOWN** in red, `1` as **UP** in green, everything from 90 % as **Overloaded**. **Line**, **Stat**, **Gauge**, **Bullet**,
**Bar gauge**, **Bar chart**, **Pie** and **Table** panels can have such mappings, for all their values or, in an [override](#overrides-per-series), for some.

**Set them** in the panel editor under **Mappings**, one row each. For "0 is DOWN in red" go to the empty field under **When** and type `0`, Tab, `DOWN`, Tab, and press
the right arrow once: the first colour after **No colour** is **Failing**. There is always one empty row, which becomes a mapping as soon as it has a **When** and a text or a
colour. On an empty list **Up / down** makes both rows at once: `1` is UP and OK, `0` is DOWN and Failing.

**When** is one field for everything:

| You type | It takes |
|---|---|
| `0`, `-1.5`, `1e3` | this number |
| `1 to 5`, `1..5` or `1 - 5` | from 1 to 5, both included |
| `1 to <5` | from 1, below 5 |
| `>= 80`, `> 80`, `< 5`, `<= 5` | everything on that side |
| `error`, in a table | this text; a text that begins as a number does is shown as one: "The text 1,5" |
| `/err.*/`, in a table | texts that the pattern fits as a whole |
| `""`, in a table | an empty cell |
| `"200"`, in a table | the text 200: in quotes everything is a text |

- **Values that are there now** stand under the rows. Press one to get a row for it. You see the whole number, `0.99999`, where the panel shows `100 %`. One that a row
  already takes shows the glyph of its state, and a press goes to that row. With more than 12 different values there are none to choose from.
- **Colours**: none, the five states by their glyphs, and five other colours. The arrow keys choose, and the name stands at the end. With a unit, the same line says how the number reads: "0.8 is 80 %".
- **Order.** The first row that fits counts. Alt+↑ and Alt+↓ move a row; its menu also has **Duplicate** and **Remove**, which leaves an **Undo**. Enter goes on to the next row.
- **No value shows as** is the text of a value that isn't there. It is the same setting as **No value** under **Overrides**.
- **In a column of labels** every value is a text, so a range takes nothing there and is refused: write `"5-10"` in quotes for that text, or a pattern such as `/5\d\d/` for all codes from 500.
  `200` takes the cell `200`, and `007` the cell `007`. Where numbers count, write `7`, without zeros in front.
- What isn't valid says why when you leave the field, and the row keeps what it had. A panel, an override and a column have up to 32 mappings each.
- **Something typed and not finished** isn't lost without a word: **Done** or Escape stays open once, goes to the field and says what it lacks; close again to drop it. Folding a section keeps it, and so does choosing another
  visualisation: under one without mappings it waits, isn't asked about, and is there again when you change back.

The editor also says where a list may mislead: a row that an earlier one makes useless, a row that shows as healthy what your thresholds call failing, numbers between 0
and 1 that a mean can have, and a gap between two ranges.

**For some series, tiles or columns**, add the property **Mappings** to their [override](#overrides-per-series). Its list replaces the panel's whole; **None here** leaves them without any.
**For one column of a table**, choose **Values…** in the column's menu.

A mapping says when, and what then:

- **When**: a number or a range; in a text column of a table also a text, an empty cell or a pattern. The first mapping that fits counts.
- **What**: a text, a state (OK, Watch, Degraded, Failing or Unknown) or one of five colours, or a text with one of them.

**The number itself is compared, not what you read.** 0.99999 may read as `100 %` and is not `1`. A panel that shows a mean of zeros and ones has 0.5 at
times: neither "up" nor "down", so the number shows. **No data is never matched**: it shows the text under **No value**, whatever the mappings say. A row of a table
without the label counts as empty: no pattern fits it, not even one for "everything else", and only a mapping for the empty cell does.

**In a table, mappings of numbers for all columns are for the columns of numbers.** With "0 is DOWN" for all, a shard named `0` stays `0`. Mappings of texts and patterns
for all columns do go for the labels. To map a label's numbers, such as a status code `200`, use **Values…** in that column's menu: a column's own list counts whole there.

**What wins over what:**

| The mapping has | The value shows |
|---|---|
| a state | that state, also where the [thresholds](#thresholds) say another one, for better or worse |
| one of the five colours | that colour, unless a threshold says Watch, Degraded or Failing: a problem is never hidden |
| only a text | the text, in the state and colour that the number has without it |

A mapped state counts as any other: in the panel's header, under **Worst first**, in **Show issues only**, and on the board's health. A panel of several tiles
says OK only when every tile that has a value is OK. When one of the five colours stands in for an OK, the header says nothing: the value is known, but it isn't
judged.

The text stands wherever the value does: on the tile, bar or slice, in the cell, the legend, the tooltip and the Inspector. The Inspector and the tooltip of a tile, bar or slice have the
number beside it: `DOWN · 0`. The Inspector of a table's row names the worst state of all its cells. Axes, targets and totals keep their numbers, and a line keeps its colour. A text too long for its place ends in "…"; its tooltip has it whole.
Sorting and filtering go by the number. The table view and its CSV have the number under `value` and the words in a last column, `text`; a table exports its numbers.

An alert knows nothing of mappings: its message says `0`, which is what its rule compares ([Alerting](alerting.md)).

### A unit or a range per tile

On a **Gauge**, **Bullet** or **Bar gauge** panel a tile can have a **Unit**, a **Min** and a **Max** of its own: CPU in percent
beside memory in bytes, or one disk against its own size. That tile then has a scale of its own, and the others share theirs as
before.

The panel's thresholds, target, Min and Max are numbers in the panel's unit. A threshold of 80 % says nothing about 2 GiB, so
they do not apply to a tile of another kind of unit: it is grey, says **No thresholds** (or **No target**), and its card in the editor
says why. Give it [thresholds of its own](#thresholds) there; it then stays as long as before on the shared scale, if it is on it. Thresholds in percent do apply to
such a tile, once it has a Min and a Max. When the panel has no unit of its own (**Auto**, **None** or **Count (SI)**), they apply to every tile, whatever its unit. Alert
rules are not touched by any of this.

The bars of a **Bar chart** share one axis and the slices of a **Pie** one whole, so they have one unit, the panel's; each can still have
**Decimals**, a **No value** text and a **Display name**. A new name moves no bar and changes no colour.

### A style per series

In a **Line** panel, a series can look different from the rest: requests as bars with the latency as
a line over them, a limit as a dashed line, last week thin and unfilled beside a filled today.

1. Add an override for the series, for example **Regex** `^errors`.
2. **Add property**, then **Style**. The card shows the groups of the [Style
   section](#styling-line-panels), one at a time: **Graph**, **Line**, **Fill**, **Stack**,
   **Points** and **Missing data**. Choose a group by its name; a dot marks one that sets something.
3. Change what should differ. Everything else stays as the panel's Style has it, also when you change
   that later. The outlined choice, or the grey text of a field, is what the series has without this
   card; **Mixed** means the matched series differ. **Reset** clears a group.

For **bars with a line on the right axis**: give the panel the **Bars** draw style, then add an override
for the other series with **Axis** Right. A series on the right beside others on the left is a plain
line in the panel's width; its **Style** can change that too.

However the styles mix, fills lie at the back, then bars, then all lines, so nothing covers a line. A fill runs from its
line to zero, from below too; where zero is not on the axis, to the edge nearest to it. Charts whose axis doesn't go below
zero are filled down to the bottom; a minimum or a threshold below zero counts too. In a stack it runs to the series under it.
Series stack with the others of the same axis, stacking and stack group. Once a series has a
style of its own, the legend and the tooltip draw each series' colour in its shape: a short line,
dashes, dots, a disc for points or a square for bars. **3D** shows the same styles in its lanes.

A series you take out of a **100 %** stack moves to the right axis, and the rest of the stack stays as it
was. A series you put into a **100 %** stack moves to the right axis too, and the others stay. Set its
**Axis** to choose yourself. With both axes in use the series stays on its axis, where the scale may not
suit it, and the header says that some series use other units than their axis.
**Min** and **Max** of **All series** do not apply to such a series, unless its unit is percent as well:
set them on the series itself, or on the right axis.

The tooltip has a **Stacked total** for each stack of two or more series, named by axis or stack group when
there are several.

A server older than this version refuses such a board with "This server does not support a style per
series yet", and the board keeps its last saved form.

### Styling line panels

A **Line** panel has a **Style** section in the editor, after **Unit**. Its header opens and
closes it (Enter or Space on the header). Every change draws in the preview at once; a number or a
duration you type redraws a moment after your last key. The draft is updated on every key, so
**⌘S** / **Ctrl+S**, or closing a View-mode edit, saves what you typed even straight after typing.
The section stores only what differs from the defaults.

**Shape** sets several keys at once:

| Shape | Sets |
|---|---|
| **Line** | the defaults (clears the keys the other shapes set) |
| **Area** | fill opacity 35 and an opacity gradient |
| **Stacked** | fill opacity 60, stacked |
| **100 %** | fill opacity 70, stacked as shares of 100 % |
| **Bars** | the bars draw style |
| **Points** | the points draw style |
| **Step** | step-after interpolation |

The selected shape shows as long as you change nothing else; any other change deselects it.

The groups:

| Group | Controls |
|---|---|
| **Graph** | **Draw style** (Line, Bars, Points); with Bars, **Bar width** (0.1–1) and **Bar alignment** (Before, Centre, After); **Negative Y** draws the values below the axis |
| **Line** | **Interpolation** (Linear, Smooth, Step before, Step after); **Width** (0–10 in steps of 0.5); with the line draw style, **Line style** (Solid, Dash, Dot), and with Dash its **Dash** and **Gap** lengths (1–64 px; 8 and 4 when blank). Not shown for Points |
| **Fill** | **Fill opacity** (0–100) as a number or a slider; blank is **Auto**, the standard area under a single line. **Gradient** (None, Opacity, Hue, Scheme) needs an opacity first |
| **Stack** | **Stacking** (None, Normal, 100 %); **Stack group** names the stack a panel's series join (A when blank) |
| **Points** | **Show points** (Auto, Always, Never) and **Point size** (1–40). Not shown for Bars |
| **Missing data** | **Missing values**: **Gaps** leaves a gap, **Connect** joins across it, **Connect below** joins only gaps shorter than its duration, **Zero** draws 0. **Break above** always breaks the line across a gap longer than its duration (blank: never) |
| **Axes** | **Scale** (Linear, Log 2, Log 10, Symlog with its **Symlog threshold**), **Soft min** and **Soft max** (widen the range only), **Min** and **Max** (fix it), **Placement** (Auto or Hidden), **Axis label** (up to 64 characters) and **Decimals** (0–10; an axis whose steps are finer than that shows as many more as it needs) |
| **Tooltip** | **Mode**: **All** (the default) lists every series at the crosshair's time; **Single** shows only the series under the pointer, or the one drawn nearest it, with its labels; **Hidden** shows no card. **Sort**: **Descending** (the default) puts the highest value first, **Ascending** the lowest, **None** keeps the legend's order |

Each group's name shows a dot while it holds a change, and its **Reset** returns it to the
defaults: its fields show the defaults again and lose their messages, while the other groups keep
what you typed in them. A value that would not save is not applied: its message shows under the
field, and the panel keeps its last valid style. Clearing **Dash** or **Gap** alone uses that
field's default length (8 or 4); clearing both removes the dash pattern.

Durations are whole numbers with a unit, without spaces, and can be combined: `250ms`, `90s`,
`5m`, `1h30m`, `2d`. The editor shows them in that form (90 000 ms reads `1m30s`).

**Missing data** shows the query's own default while nothing is stored: Gaps, or **Zero** for a
LogQL count of log lines, with the note "Log line counts draw a missing step as 0". Choosing any
option stores it, so it stays when you change the query; **Reset** goes back to the query's
default.

**Axes** edits the left axis. With nothing stored, **Scale** reads **Auto (Linear)**, or **Auto
(Log 10)** when the values are all above 0 and span more than 3 decades; choosing **Linear**
keeps a linear axis even then. **Add right axis** adds a right axis and the **Axis** choice (Left,
Right) to edit it; **Remove right axis** removes it. Place a series on the right axis under
[**Overrides**](#overrides-per-series); while none is there, the editor says so. An override that
places one, or gives it another kind of unit, draws the right axis by itself, and the button then
reads **Edit right axis**: opening it moves no series.

Keys: the shapes and each choice row are one tab stop: the arrow keys move and Space chooses. In a
number field, the Up and Down arrows step it (from its placeholder when blank). On the opacity
slider, the arrows move by 1, Page Up and Page Down by 10, Home and End to the ends.

**Tooltip.** With many series the card lists them in up to four columns, as far as there is room beside the chart, and says how many
more there are; **C** opens them all as a list. The list doesn't move while you move the mouse up and down. The line you
point at is marked in it, or stands under it when it isn't among those listed. When
labels tell the series apart, such as `namespace` and `pod`, the card says them once and lists only their values; what is the same for all is left out. The sort also orders the rows the keyboard steps through: on the crosshair, **↑** and
**↓** move through the series in the order the card shows (and **Enter** inspects the selected
one). In **Single** the card stands beside the pointer: the value, then the labels in rows, those that tell this series from the others first and up to 14 of them; only this series has
a dot on the crosshair, and more than about 40 pixels away from every line there is no card. **Hidden** hides only the card: the crosshair, the time under it, the highlighted series and
its legend row stay, and a screen reader still reads each value as you move. The **Mode** and
**Sort** choices are presets-proof (a **Shape** never changes them); the group's **Reset** returns
to All and Descending. A server older than this version refuses a saved tooltip with "This server
does not support these style options yet", and the board keeps its last saved style.

The style applies to the panel's series; [Overrides](#a-style-per-series) can give some of them their
own.

Not yet here: threshold areas, time regions and cursor sync (#409), Colour by (#486), importing a style, and a Style section for **Bars** panels (with #69). Changing a panel
to Bars drops its line style keys.

### Choosing a unit

The **Unit** field sets how a panel's numbers read: on the value axis, in the legend, on a stat
tile, in tooltips, in the Inspector and in the "in …" chip under the title. Each option shows an
example in its unit:

| Group | Units |
|---|---|
| General | **Count (SI)** · 1.2k, **None** · 2026 (no prefix), **Custom** (your own suffix) |
| Time | **Seconds** · 7.77 d, **Milliseconds** · 2.84 s, **Microseconds** · 1.5 ms, **Nanoseconds** · 2.5 µs |
| Data | **Bytes (IEC)** · 1.5 MiB, **Bytes (SI)** · 1.5 MB, **Bits (SI)** · 1.25 Gb, **Bits (IEC)** · 1 Mib |
| Rate | **Per second** · 12.5 /s, **Requests/s** · 1.2k req/s, **Bytes/s (IEC)** · 1.5 KiB/s, **Bytes/s (SI)** · 1.5 kB/s, **Bits/s (SI)** · 1.25 Gb/s, **Bits/s (IEC)** · 1 Mib/s |
| Percent | **Percent (0–100)** · 38 %, **Percent (0–1)** · 38 % |

Pick the unit the query's values are in: a counter of bytes is **Bytes**, a duration in seconds is
**Seconds**. The panel then scales the numbers for you (`671000` seconds reads `7.77 d`,
`3145728` bytes per second `3 MiB/s`, with axis ticks on whole MiB).

- **Auto** stores no unit: plain numbers with SI prefixes, or `/s` when the query was turned into
  a rate.
- **Rated queries.** When Pulsus Dash turns a counter into a rate (`rate(…[5m])`, see
  [PromQL panels](#promql-panels)), a data or count unit is shown per second: **Bytes** reads as
  bytes per second, **Count** as `/s`, a custom `req` as `req/s`. The field says so: "Shown per
  second (B/s): the query is rated". Time and percent units are not changed. A heatmap's bucket
  bounds keep the unit and its counts are per second; on a heatmap the field says "Bucket bounds in
  B, counts per second: the query is rated".
- **Custom** asks for a **Suffix** of 1 to 16 characters with no spaces (`rps`, `µs/op`); until it
  has one the field says "Suffix: 1 to 16 characters, no spaces" and the board cannot be saved.
- **Thresholds** are always in the query's own unit: a stat in **Seconds** with a threshold at one
  week takes `604800`.

Changing the visualisation keeps the unit. A server that does not know units yet refuses the save
with "This server does not support panel units yet".

### Several queries in one panel

A chart can draw up to four queries together, lettered **A** to **D**. In the panel editor, under
the query, **Add query** adds the next letter with an empty query, and **Add expression** adds an
expression over the others, such as `A / B` (the error ratio of an errors query A and a total
query B) or `(A - B) / A`. Each query has its own block with **Move up**, **Move down** and
**Remove**, and its own **Legend name** for its series (`selects`, `{{instance}} errors`). A query
runs when you run it (**Run query**, **Shift+Enter**, or leaving the field; an expression on
**Enter** or leaving it); the others keep what they last ran.

- Every query of a panel uses the panel's language (PromQL or LogQL); an expression uses it too.
- The series are drawn in the order of the queries. A series with no legend name of its own takes
  the panel's **Legend name**, else its labels; when two queries give a series the same name, each
  name ends with its letter (`{job="api"} · A`), even when the two names are legend names you set.
- An expression names only queries: `B / C` where C is an expression does not run, and neither
  does a letter the panel has no query for. The panel says which (`Expression C: B is not a query of
  this panel`).
- An expression is sent as one more query: a panel with A, B and `A / B` makes three requests.
- A log panel has one query, so **Logs** is not offered with two or more.
- With LogQL on **Auto**, several metric queries (`count_over_time`, `rate`) draw one line chart;
  a query that returns log lines cannot be shown with others, and the panel says so.
- Removing queries down to one makes it an ordinary one-query panel again; its legend name moves to
  the panel's **Legend name**.

A server that does not know several queries yet refuses the save with "This server does not
support multiple queries yet".

### Editing a text panel

**Edit panel** on a Text panel, or adding one, opens the **Edit text panel** window: the same
size as the panel editor. It has:

| Field | What it does |
|---|---|
| **Title** | at most 200 characters; empty shows "Untitled panel"; `$name` as in any panel |
| **Description** | as in any panel |
| **Preview** ("Preview: `<title>`") | the panel as the board will show it, updated as you type |
| **Format** | **Markdown** or **Code**. Switching to Code starts at Plain text; switching back to Markdown drops the language |
| **Language** | in Code only: Plain text, JSON, YAML, SQL, PromQL, LogQL, Go or Shell |
| **Content** | the text, at most 65 536 bytes |
| **Not shown in the panel** | what the panel leaves out, one line each, by kind and line number only, for example "Line 1: a link with an unsupported address is shown as text." or "Line 3: HTML isn't shown." |

Every change goes into the board draft at once, and the panel behind follows. A Content value the
save would refuse shows its reason under **Content** ("Use at most 65 536 bytes."), and the preview
shows **Preview unavailable:** with the same reason instead of drawing it. Typing a change back
makes the board unchanged again, so **Save** is disabled once more.

**Remove panel** removes the panel. **Done**, Escape or a click outside closes the window; focus
returns to the panel's menu button (to **Add panel** if the panel was removed). If the text's
renderer cannot load, the panel says "This text couldn't be shown. Reload the page."

### Adding a Board list

**Add widget → Board list**, or **Edit panel** on a Board list, opens the **Edit board list**
window. At the top, **Preview** shows the list as the board will, about a quarter of a second after
you stop typing; it is only a picture: its rows are not links and take no keys. Below it:

| Field | What it does |
|---|---|
| **Show** | **Starred**, **Recent**, **Search** or **Tag** ([what each lists](#board-lists)). Leaving Search drops the search text; leaving Tag drops the tag |
| **Search text** | in Search only: the text to look for in titles and tags, at most 100 characters, no control characters. Empty lists every board |
| **Tag** | in Tag only: one tag, such as `team:payments`. Until you enter one, the field says "Use one valid tag, in tag mode only." |
| **Rows** | how many boards the list shows before **Show more**: a whole number from 1 to 50 |
| **Order** | **Default**, or **Use during incidents**. Ranking by use during incidents comes with investigations (M-UI4), so for now the list keeps the default order and says so under the field and on the list |

Every valid change goes into the board draft at once. A Search text with a control character, or
over 100 characters, and a Rows value that is not a whole number from 1 to 50, stay in their field
with the reason, and the draft keeps the last valid value. While such a field is shown, **Done** is
disabled and saving says "Fix the highlighted field in the panel editor first". Fix the field, or
close the window with Escape to drop the text. **Remove panel** removes the list.

### Board tags

Tags name what a board is about (`team:payments`, `noc`), so a [Board list](#board-lists) in Tag
mode, or a search for the tag, can find it. In Edit mode, **Tags** in the toolbar ("Tags (2)" for a
board with two) opens **Board tags**:

- Type a tag in **Add a tag** and press **Return** (or type a comma or a space). You can paste
  several at once, separated by commas or spaces. Capitals are made lower case.
- Each tag shows with a **×** to remove it; **Backspace** in the empty field removes the last one.
- A tag is lower-case letters, digits and `_ . : / -`, starting with a letter or digit, at most 64
  characters; a board has at most 16 tags, each once. A tag that breaks a rule stays in the field
  with the reason.
- Escape closes the popover. **Save** saves the tags with the board.

A server older than board tags refuses them: the save says "This server does not accept board tags
yet", on the status line and under the tags, and nothing else changes. Remove the tags to save.

### Board variables in Edit mode

In Edit mode, **Variables** in the toolbar ("Variables (2)" for a board with two) opens **Board
variables**. On the left are the board's variables in their order, each as its label and
`$name`; a variable with a problem is marked "!" (read out as "has problems"). Under the list:

- **Add variable** adds a query variable named `var1` (or the next free number) at the end.
- **Duplicate** adds a copy of the selected variable after it, named `<name>_copy`, labelled
  "`<label>` (copy)".
- **Delete** removes the selected variable. Panels that use it keep their `$name`, which becomes a
  plain variable chip again.
- **Move up** and **Move down**, or **Alt+↑** and **Alt+↓** on a variable in the list, change its
  place. A variable's query can use only the variables before it, so a move that would put a
  variable before one it uses is refused: "‹label› would use a later variable: not moved".

On the right is the selected variable's form. Only the fields its kind takes are shown:

| Field | Kinds | What it is |
|---|---|---|
| **Name** | all | The `$name` the queries use: a letter or `_`, then letters, digits and `_`, at most 64 characters, not starting with `__`, used once on the board |
| **Label** | all | The chip's text, at most 100 characters; empty shows the name |
| **Kind** | all | **Query** (values from a query), **Custom** (values you type), **Constant** (one fixed value; it has no chip) or **Text** ([a field to type in](#text-variables)) |
| **Query language** and **Values query** | Query | PromQL or LogQL, and `label_values(label)` or `label_values(selector, label)`, such as `label_values(up{job="node"}, instance)`. The selector can use earlier variables |
| **Values** | Custom | One value per line, each at most 200 characters, at most 200, each once |
| **Value** | Constant | The one value |
| **Several values** | Query, Custom | The chip takes several values (a query then needs `=~`) |
| **Include All** and **All value** | Query, Custom | Offer **All**, sent as the **All value** regex; empty sends `.*` |
| **All means** | Query, Custom | With **Include All**: **Any value** (the **All value** pattern) or **The values in the list** ([below](#what-all-means)) |
| **Default to All** and **Default** | Query, Custom | What the board shows with no choice in the address: All, or the values you type (one per line with **Several values**). Empty: the first listed value. For a Custom variable each default must be one of its values. Type values as they are: a value starting with `$` is stored escaped |
| **Default** and **The text is a regular expression** | Text | What stands in the field with no text in the address, at most 200 characters; empty: nothing. And [how it is matched](#text-variables) |
| **Sort** | Query, Custom | **As listed**, **A to Z**, **Z to A**, **0 to 9** or **9 to 0** (numbers first, then the other values A to Z) |
| **Refresh** | Query | **On load** (the list is read once per visit) or **On time change** (read again when the time range changes; an auto-refresh tick or **Refresh now** keeps the list, and the values you see stay while a new list loads) |

<a id="text-variables"></a>

#### Text variables

A variable of the kind **Text** is a field above the board, to search with: `{app="shop"} |= "$q"`. What you type goes into the queries as
that text and nothing else. A quote, a bracket or a `|` in it never changes the query around it.

| **The text is a regular expression** | What is found | Where a query can use it |
|---|---|---|
| off | exactly what is typed: `a.b` finds "a.b" and not "axb" | `=`, `!=`, `\|=`, and in a pattern, `=~`, `!~`, `\|~`; in PromQL also as a number or duration (`> $min`) |
| on | what the expression matches: `time.*out`, `cart\|pay` | in a pattern alone, `=~`, `!~`, `\|~`. Elsewhere the panel says that the value cannot be written there |

- **Upper and lower case** count for a text that is no expression, even after `(?i)` in the query. For a search that ignores case, tick the box and type
  `(?i)error`.
- **An expression stands for itself**: `web-$q` with `a|b` finds "web-a" and "web-b". One that isn't complete, such as `a(`, isn't applied: the field says what is
  missing, and panels keep what they show. If it comes with a link, the panels say so and ask for nothing. `\Q`, lookarounds, the
  flag `x` and a `[` inside `[…]` that isn't written `\[` aren't taken.
- **The empty text** is a text too. `|= "$q"` and `|~ "$q"` then take every line, `!= "$q"` and `!~ "$q"` none, and `pod=~"$q"` finds only
  series **without** the label. Write `pod=~".*$q.*"` for a field that may be empty.
- **In backticks**, `` |= `$q` ``, a text with a backtick can't be written: use double quotes in the query.
- **In the address** it is `var-q=…`; `var-q=` is the empty text, and without `var-q` the default applies. So a link keeps a field that you emptied. In titles an
  empty text is "(empty)".
- **Alerts** keep the text of the moment they are [made](alerting.md#making-an-alert-on-a-panel).

<a id="what-all-means"></a>

#### What All means

- **Any value** sends a pattern, the **All value**. It is quick and needs no list, but it can match more than the list shows: a list of
  the pods of one job, used on a metric that every pod has, takes them all. New values show at once.
- **The values in the list** sends exactly the values that you see in the picker. Panels that use the variable wait for the list.
  **New values show after you reload the page**, or, with **Refresh** set to **On time change**, when you pick another time range. An auto-refresh and
  **Refresh now** keep the list, so a board that stays open goes on with the values it read.

| The list | What the panels do |
|---|---|
| has up to 200 values | They show those values. A query that uses a list of long values several times can become too long: the panel then says so and names the variable |
| has more, or is very long | A panel that uses the variable only as `label=~"$pod"` takes every value of the label, and its header says so: "Every value of Pod". Point at it to see why. Any other panel says "Too many values selected for Pod" and asks for nothing |
| is empty | "No data", with "Pod has no values in this time range" |
| could not be loaded | They ask for a value. Use **Retry** in the picker |

If the query of another variable uses such an All and the list is too long for it, that list is read for every value of the label, or not at
all where that would mean something else. Its picker says so.

A link to the board carries "All", not the values: it opens on what is listed then. [Alerts](alerting.md#making-an-alert-on-a-panel) made on such a
panel say what they watch.

Each problem shows under its field as you type, with the same text a save would give: for example
"Uses a later variable" under **Values query**, "Invalid default" under **Default** when a Custom
variable's default is not among its values, or "Default too large" when a default with several
values is over 65 536 bytes. A default can have at most 200 values.

**Value preview** under the form shows the values the variable would offer: a Query variable's
list is read from the server for the board's current time window, with the values the earlier
variables have now, a moment after you stop typing. It shows the number of values and the first
50, "Waiting for ‹label›" when an earlier variable it uses has no value, and the server's message
when the server refuses the query. A query that does not read as `label_values(…)` is not sent:
"Fix the query to preview it".

**Done**, Escape or a click outside closes the dialog and puts the variables into the board's
changes; focus goes back to **Variables**. **Save** saves them as a new version, and **Discard**
throws them away with the other changes. A board whose variables have a problem cannot be saved:
the status line says "Fix the variables to save", and **Variables** shows each problem under its
field. Renaming a variable does not change the queries that use it.

### Unsaved changes

With unsaved changes, leaving the board for another page (a sidebar link, the breadcrumb, **Open in Query**)
asks **Discard unsaved changes?**: **Keep editing** stays, **Discard changes** leaves. Changing the
time range or refreshing never asks. Closing or reloading the tab asks through the browser.

### When someone else saved first

Saves are checked against the version you opened. If someone saved the board after you opened it:

- while you are editing, a note says "This board was saved elsewhere (version `n`)". Your changes
  are kept;
- when you save, **This board was changed** asks what to keep: **Save mine as a new version**
  saves your board over theirs (as a newer version; theirs stays in the history), **Discard mine
  and load theirs** loads their version.

A save is never silently lost or overwritten.

If the board cannot be read again while it is open (the connection dropped, or it was deleted
elsewhere), the board and your unsaved changes stay on screen with a note: "Could not reload this
board. Your changes are kept." or "This board was deleted elsewhere. Your changes are kept here
but cannot be saved." Leaving the page still asks first.

If their version has settings of a newer version of the app, yours can't be saved over it, since that would remove them.
**Keep editing** closes the question and leaves your changes open, so you can note them before you reload.

## Keys

| Key | Where | What it does |
|---|---|---|
| **Shift+E** | a board, not while typing | Edit mode on; in Edit mode, Done |
| **Shift+T** | a Board list, not in its search field | Show the rows as a table, and back |
| **Return**, **Backspace** | **Add a tag** | Add the typed tags; in an empty field, remove the last tag |
| **⌘S** / **Ctrl+S** | a board in Edit mode, anywhere | Save |
| Arrows, **Shift**+arrows | **Move or resize** button | Move, resize |
| **[**, **]**, **-**, **=** | anywhere but text fields and menus | Step the time window back and forward, zoom out and in |
| **Escape** | a chart's crosshair, while dragging on the chart | Cancel the drag: the chart returns to where it was |
| **Enter**, **Space** | a chart's crosshair, a focused log line, a stat's **Inspect** | [Inspect](#inspect-and-select) it |
| **Escape** | anywhere on the board but text fields, menus and dialogs | Clear the selection, then close the Inspector |
| **Shift+Enter**, **⌘/Ctrl+Enter** | the panel editor's PromQL or LogQL query | Run the query |
| **Escape** | the panel editor's PromQL or LogQL query | Move to **Run query**; again: close the panel editor |
| Arrows, then **Space** | a log panel's order options | Move between **Newest first** and **Oldest first**, then choose |
| **Escape** | a log panel's **Filter lines** with text | Clear the filter; the focus stays in the field |
| **Enter**, **Space** | a log panel's **Previous error**, **Next error** | Go to the error before or after the top of the list |

## Limits

- At most 200 panels per board (sections included) and 50 sections; a full board says "Board is
  full: at most 200 panels", and a board with no free 6 × 8 place says "Board is full: no space for
  a 6 × 8 panel".
- 12 columns; rows up to 10 000 (a panel's top row), panels up to 100 rows high.
- At most 20 filters; values up to 200 characters; the board's address up to 4 096 bytes.
- A panel's query text is at most 16 384 bytes when saved, and at most 200 panels have one. A
  panel has at most four queries (A to D), in one language. A
  query over 128 KB is not sent ("This query is over 128 KB…"); the query the server would send,
  with the variables and macros filled in and any rate applied, is at most 64 KiB, and the server
  refuses a longer one ("The query to send … is over 64 KiB…"), with no request to the data source.
- Recent shows five boards.
- At most 8 thresholds per panel, labels up to 200 characters; a legend shows at most 50 series.
- Log panels: pages of 1 000 lines and 10⁶ lines held per panel (lines far from the view are let go
  and loaded again when you scroll back), as Query › LogQL; a viewer's order, wrap, minimap,
  Prettify JSON, dedupe, Show, Baseline and Sort are not saved (the editor's Log display is). At most
  8 row labels. Patterns: a stream selector only, at most 1 000 per panel.
- At most the newest 500 event markers in a time range; marker text up to 500 characters.
- Charts: no glide after a flick, no zoom by scrolling over an axis, no value zoom on heatmaps, no
  touch gestures, and other panels follow a zoom only when it ends.
- A Text panel's content is at most 65 536 bytes (UTF-8), a panel's description 2,000 characters.
- A Board list shows 1 to 50 rows at a time and reads at most 1 000 boards; its search text is at
  most 100 characters. A board has at most 16 tags of up to 64 characters.
- At most 32 variables per board; a values query up to 4 096 bytes, an All value up to 4 096
  bytes.
- Not yet: Clock panels drawn or added, undo and history, moving panels between sections, reordering sections, filters changing
  the queries, variable kinds other than query, custom, constant and text, regex value filters, renaming
  a variable in the queries that use it, several queries in a log panel, hiding one query of a
  panel, expressions over expressions, log patterns,
  repeated panels, threshold areas,
  legend values other than the last in a list, adding or editing notes on the board, clicking a marker to
  compare before and after (INT-030), event markers on the pages under Query, the anomaly strip of a
  collapsed section, tag suggestions, viewing old versions, and permissions (everyone
  can edit every board).

## Design references

[02 Information architecture](../../designs/product/02-information-architecture.md) (IA-002, IA-003,
IA-006, IA-020, IA-021, IA-022, IA-023), [04 Surfaces](../../designs/product/04-surfaces.md) §4.3 (SRF-014,
SRF-016, SRF-017, SRF-020, SRF-026; SRF-033 and SRF-036 for LogQL panels),
[08 Visual language](../../designs/product/08-visual-language.md) (VL-003, VL-007, VL-017),
[03 Interaction model](../../designs/product/03-interaction-model.md) §4.1 (INT-001, INT-002,
INT-007, INT-008, INT-025 for 2D charts; INT-031, event markers on board panels,
[ADR-0023](../../designs/adr/0023-chart-event-markers.md)),
[T08 DOM component kit](../../designs/technical/T08-dom-component-kit.md) (T08-007, T08-008, T08-015, T08-017,
T08-021, T08-024), [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md) (VIZ-011, VIZ-057,
VIZ-034, VIZ-065, VIZ-067, Table 5-13), [T07 Scene and query planner](../../designs/technical/T07-scene-query-planner.md) (T07-012,
T07-013), [T09 Query editors](../../designs/technical/T09-query-editors.md) (T09-001, T09-004,
T09-009, T09-010, T09-014, T09-015), [09 Performance contract](../../designs/product/09-performance-contract.md)
(PRF-030, PRF-031), [ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md) (query planning on the
server), [ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md) (threshold lines
and the stat sparkline). Widgets: [T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md)
(T24-002, T24-003, §5.1; Text: T24-004 to T24-009, T24-014, T24-015, T24-017, T24-018, §5.2a;
Board list and tags: T24-020 to T24-027, T24-029, §5.5), VIZ-053 (the Text and Board list rows),
VIZ-054, VIZ-031 and VIZ-065. Styling line panels: [T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md)
§4.4 and §6 (VIZ-149), [ADR-0043](../../designs/adr/0043-line-spec-style.md).
