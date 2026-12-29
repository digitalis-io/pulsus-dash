# Importing dashboards

You can bring dashboards from another tool to PulsusIX: export them there as dashboard files, and import these here, on the
screen or with a command. This page is for the person who does that. How the conversion works inside is in
[the dashboard importer](../client/import.md).

The importer reads the common open dashboard format in every age of it: files with rows, files with a grid, and the
newest one with elements and tabs. A file may be the dashboard alone or an answer of the other tool's API, which also has
the folder.

**Is it a dashboard file?** Its name ends in `.json`, and its first lines or its end have names like `"panels"`, `"schemaVersion"`, `"templating"` and `"uid"`; the
newest form has `"elements"` and `"layout"`. You get it from the export of a dashboard. A file that
isn't one is named as "Not a dashboard file", and nothing happens.

## On the screen

**Import dashboards…** stands wherever a board is made: under **+** beside **Boards** in the menu, in the menu of an area or a folder
(**Import dashboards here…**), beside **New board** on the Boards page, and as a line in the **New board** dialog. You can also
drop files anywhere on the Boards page. You need the role Editor.

1. **Add files.** Drop them, choose them, or paste the text of one (**Ctrl+V** anywhere in the dialog). At most 200 files and 64 MB at a time. Files that
   lie in a folder: open the folder and choose the files in it.
2. **Look.** On the left are the dashboards, on the right is what becomes of the chosen one: the board in small, and its panels by
   what they will be ([reading the report](#reading-the-report)). A press on a panel in the small board goes to its line. **Nothing is written up to here.**
3. **Choose.** **Into** is the folder; **Keep the files' folders** makes the folders that the files name in it. You can change a title, and untick what you don't want.
4. **Import.** Boards are made one after another. **Stop** ends after the board at hand. What failed says why, and **Try again** goes on with
   it; it first looks whether the board was made after all, so there is no second copy.

**Undo import** takes back what you have imported in this dialog, until you close it. It first says what goes and what stays: a board
that somebody has edited, moved or replaced since, or that an alert rule uses, stays, and so does a folder with something else in it. If the server
never answered for a board and one like it is found, it is named as "May be of this import" before anything is deleted. What the server
doesn't answer for stays and is named; press **Undo import** again to go on.

**Imported before?** Such a board isn't ticked, and you choose: **Skip**, **Replace** (a new version of the board, which keeps its title, its folder and
its earlier versions) or **Import again** (a second board). **A board that anybody has edited or moved since its import can't be
replaced.** Shared and Personal are apart: a board in one isn't found from the other.

**Import report** in a board's menu in the sidebar shows the report again later, with a line when the board has been changed since.

If your session ends in the middle, sign in again on the page: the import goes on. The browser asks before you close or reload the page
while files are ready, an import runs or can be undone.

With the keyboard, the list is one Tab stop: **↑** and **↓** choose, **Space** ticks, **Enter** goes to the report and **Delete** takes a file off the list.

The files are read in your browser and are not kept. The server gets the boards and their reports.

## The command

It runs from a checkout of this repository, in `client/`, with Node 24:

```sh
npm ci
npm run import-boards -- <files or directories…> [--server URL] [--folder UID|root|personal]
    [--no-folders] [--import] [--replace | --again] [--out DIR] [--json] [--token-file FILE]
npm run import-boards -- --undo RUN.json [--yes] [--token-file FILE]
```

Do it in three steps:

1. **Look first.** Without `--import` nothing is written to the server.

   ```sh
   npm run import-boards -- ~/dashboards --server https://dash.example.org --out ~/import
   ```

   It prints a line for each board and what is lost, grouped. With `--server` it also asks which values the variables have
   now: that decides how they convert, so give it always. `--out` writes each board and its report as files.
2. **Import.** The same with `--import`. Boards are made one after another, in folders named as in the source, under
   `--folder` (the top of Shared unless you say otherwise; `personal` is your own area). `--no-folders` puts all boards into
   that one folder.
3. **Keep the run file.** The last line is the command that takes the import back.

**Give it an [access token](../api/access.md#use-an-access-token)** with the role Editor, whether people sign in on your server or not. It takes one of these, and never as an argument, which others on the machine could see:

| | |
|---|---|
| `--token-file FILE` | a file with the token, or with the two headers of [the API guide](../api/access.md#use-an-access-token) |
| `PULSUS_DASH_TOKEN` | the token, in the environment |
| `PULSUS_DASH_COOKIE` | without a token: the cookie of your session, as `name=value` |

None of them is ever printed. The command first asks the server whose the token is, and sends that id as `X-Pulsus-User` with everything after it. Where a proxy takes the token out it stops, before it has written
anything. A service account has no Personal area: `--folder personal` needs a token of your own.

| Argument | |
|---|---|
| `--server URL` | the address of PulsusIX, `http` or `https` |
| `--folder` | where the boards go: `root`, `personal`, or a folder's uid as `GET /api/dash/v1/board-tree` lists it |
| `--no-folders` | don't make the source's folders |
| `--import` | write to the server |
| `--replace` | bring boards up to date that were imported before |
| `--again` | import once more, beside the boards that are there |
| `--out DIR` | where the converted boards, the reports and the run file go. Without it the run file goes to the current directory; the command refuses that where git would list the file, since it holds the titles of your boards |
| `--json` | print JSON instead of text |
| `--token-file` | the access token's file |

At most 200 files and 64 MiB in a run; a file has at most 8 MiB and 1,000 panels. The exit code is 0, 1 if a board or file failed, or 2
for wrong arguments. One board's failure doesn't stop the others.
The run file is written before the first board and around each one: if it can't be written, the command stops and names what it has made. Run the same command again to go on after a stop: what is
there is skipped.

### Importing the same files again

A board is recognised by its id in the source, in the area (Shared or Personal) you import into.

- **By default it is skipped**, and the command says whether the file or the converter has changed since.
- **`--replace`** writes a new version of the board. It keeps its title and its folder, and its earlier versions stay. **A board that
  anybody has edited since its import is never touched**; it is named instead, as "changed or moved": one that somebody else has moved to
  Personal and back looks the same to you. So is one that was imported several times.
- A board that would come out the same is left as it is, **with its old report**: when a newer converter only says less or more about it, the
  report doesn't change.
- **`--again`** makes another board. A title that the folder has already gets " (2)".

### Taking an import back

```sh
npm run import-boards -- --undo ~/import/import-1a2b3c4d.json        # says what it would do
npm run import-boards -- --undo ~/import/import-1a2b3c4d.json --yes  # does it
```

It deletes the boards that the run made, then the folders it made that are empty. It keeps, and names, boards that were edited, moved or replaced by another import
since, boards with an alert rule (or whose rules it can't read), and boards that the run only replaced.

A run file from before December 2026 doesn't say where its boards were made. Only boards in a folder that the run made are deleted
with it; the others are kept and named, since nobody can tell whether they were moved.

A directory's own output (`*.board.json`, `*.report.json`, run files) isn't read as dashboards.

## Reading the report

Each panel is one of three:

| | |
|---|---|
| **Exact** | It shows the same numbers, states and series as in the source. If a detail isn't drawn, such as a colour, it is counted apart: "171 exact (60 with a lost detail)" |
| **Approximated** | A number, a state's colour or the choice of series may differ. The report says why |
| **Missing** | It has no equivalent. A text panel stands in its place, with its title and its query |

When the converter isn't certain, a panel is approximated. Every setting that says something and isn't carried over is named, for each
panel; one that the converter doesn't know makes the panel approximated. Every query that was changed is kept in the report as it was.
Users, passwords and tokens are taken out of links and queries. A query in a language that doesn't run here, such as SQL, is left out as a
whole if it may hold one: the report then names only the type of its source. Look at the queries in text panels before you share a board all
the same. The report also stays with the
board on the server ([boards API](../server/boards-api.md#imported-boards)).

Series that the source draws below zero, such as traffic sent under traffic received, are below zero here too. Their tooltip, legend and
alerts have the real value, without the minus sign. Widths, dashes, fills, points and stacks of single series are kept as well; you find them
in the panel editor under **Overrides**. The legend of a time chart comes along with its place, its values and what it is sorted by; a legend table
without values is a list of names. In a panel that is too narrow for a legend beside the chart it stands below
([Beside the chart](boards.md#beside-the-chart)). "Exemplars are not drawn" is no lost detail: the source's editor turns them on by itself, and most stores
have none.

The most common reasons for "approximated", and what to do:

| It says | Meaning | What you can do |
|---|---|---|
| Lists no value now | The variable is empty with the data you have, but other series have its label. The source then finds the series without it; here it shows all of them | Pick a value once there is one |
| Not kept, and what is shown may differ | A setting that doesn't exist here, or that the converter doesn't know | Compare the panel with the source |
| Saved filters are not applied | The filters of the source's filter bar | Add them in the filter bar of the board |
| Another source of metrics | A board here reads one source | |
| Its values were not checked | You ran it without `--server`, or the question failed | Run it again with `--server` |
| All takes every value of the label | The list is over 200 values or too long, or the source's pattern for All is. A panel that can't take every value of the label says "Too many values" | Edit the variable: a narrower **Values query**, or an **All value** |
| All queries of a panel have one step | In the source each query has its own minimum step, or one that isn't in the list of steps here, such as 45 seconds | On long ranges there is no difference |
| The minimum step … | It is under 15 seconds or over a day, or follows a variable that the board doesn't have | Set **Minimum step** or **Data interval** in the panel editor |
| The queries are packed, or split over panels | A panel here holds four queries. A chart whose queries have names keeps them all in one; other panels become several | |
| Not repeated for each value | One panel shows everything that is picked, instead of one panel for each | |
| The columns have different units | A table here has one unit | |
| A text box is fixed | It is a [text variable](boards.md#text-variables) where every query uses it alike. This one is used both as a text and in a pattern, or in a place that takes no value, or where the text would mean something else here (before a `+`, say), or its saved text can't be sent: the text is in the queries. Where it did become a text variable, an expression that you type later [stands for itself](boards.md#text-variables): `a\|b` in `x$q` finds `xa` or `xb`, where the source would find `xa` or any `b` | Edit the queries so that they use it in one way, and add a variable of the kind **Text** |

### What does not come along

Alert rules, permissions, snapshots, links and annotation queries of the board. Queries in SQL and of traces and profiles become
text panels. Colours of single series come along as the nearest of the eight series
colours ([A colour of its own](boards.md#a-colour-of-its-own)). The source has more colours than that: when several of them are one of ours, one keeps it and the others take the nearest that is still free in that panel.
Of an orange and a yellow the orange keeps it. A red, orange or yellow never turns into a colour that looks healthier, nor a yellow into the red-like Coral, and a green or yellow-green
never into one that looks like a warning. When none is left they share one, and the report says how many and which.
A bar gauge that the source colours by value is coloured by value here as well, always with the same scale of colours, whichever scheme the source has ([By value](boards.md#bar-gauge-panels)); on other panels such a scheme is left out.
White, grey and black are not carried over. A single-value panel with one threshold colour only, such as always blue, has that colour as
its own; in white or grey its figure has the text's colour. If single series have colours of their own there, it gets none, or only theirs. Where single series are coloured by thresholds
and the rest of the panel isn't, those have [thresholds of their own](boards.md#thresholds) here on a stat, a gauge and a bar gauge; on another kind their states are lost, and the panel counts as approximated.

**Texts for values**, such as 0 as a red "DOWN" and 1 as a green "UP", come along as [value mappings](boards.md#value-mappings) with their colours: green, yellow, orange
and red as states, another colour as one that nobody reads as a warning. Said in the report is what is left out: a pattern that isn't supported here, a text made of
parts of a name (`$1`), icons, and white, grey or black. If a mapping with a colour is left out, its series gets no colour of its own, so it never looks healthy when the
source says it isn't. In a table, the mappings of all columns are for numbers and texts apart: a label that reads like a number, such as the shard "0", keeps its own text.

**Thresholds of a single-value panel** that rise and fall again, that have a blue or purple step, or that change at 0 become mappings of ranges, so every value has the colour that it has
in the source. An infinite value has none of them.

**Thresholds of single series and columns** come along as [their own](boards.md#thresholds). **Thresholds in percent** stay percent on a stat, a gauge and a bar gauge, of each
series' own range. Where red is below a percentage, on another kind, or on a gauge or a bar in another unit than the panel's, they become values. A series that takes the panel's
thresholds there may have a copy of them here: change it too when you change the panel's.

Where a mapping or a series' own thresholds can't come along and the thresholds would call its values healthy, they show as **Unknown**. Where releases of the source read a file differently, the board shows what looks worse, and the report says so.

A panel's description comes along. The report says so when it had HTML, which isn't drawn, or was over 2,000 characters and is cut.
