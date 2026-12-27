# Importing dashboards

You can bring dashboards from another tool to PulsusIX: export them there as JSON, and import the files here with a
command. This page is for the person who does that. How the conversion works inside is in
[the dashboard importer](../client/import.md).

The importer reads the common open dashboard format in every age of it: files with rows, files with a grid, and the
newest one with elements and tabs. A file may be the dashboard alone or an answer of the other tool's API, which also has
the folder.

## The command

It runs from a checkout of this repository, in `client/`, with Node 24:

```sh
npm ci
npm run import-boards -- <files or directories…> [--server URL] [--folder UID|root|personal]
    [--no-folders] [--import] [--replace | --again] [--out DIR] [--json]
npm run import-boards -- --undo RUN.json [--yes]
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

If people sign in on your server, put your session's cookie into `PULSUS_DASH_COOKIE`, as `name=value`. It is never printed; a value with a
line break in it is refused. You need the role Editor.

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
- **`--again`** makes another board. A title that the folder has already gets " (2)".

### Taking an import back

```sh
npm run import-boards -- --undo ~/import/import-1a2b3c4d.json        # says what it would do
npm run import-boards -- --undo ~/import/import-1a2b3c4d.json --yes  # does it
```

It deletes the boards that the run made, then the folders it made that are empty. It keeps, and names, boards that were edited
since, boards with an alert rule (or whose rules it can't read), and boards that the run only replaced.

A directory's own output (`*.board.json`, `*.report.json`, run files) isn't read as dashboards.

## Reading the report

Each panel is one of three:

| | |
|---|---|
| **Exact** | It shows the same numbers, states and series as in the source. If a detail isn't drawn, such as a description or a colour, it is counted apart: "171 exact (60 with a lost detail)" |
| **Approximated** | A number, a state's colour or the choice of series may differ. The report says why |
| **Missing** | It has no equivalent. A text panel stands in its place, with its title and its query |

When the converter isn't certain, a panel is approximated. Every setting that says something and isn't carried over is named, for each
panel; one that the converter doesn't know makes the panel approximated. Every query that was changed is kept in the report as it was.
Users, passwords and tokens are taken out of links and queries. A query in a language that doesn't run here, such as SQL, is left out as a
whole if it may hold one: the report then names only the type of its source. Look at the queries in text panels before you share a board all
the same. The report also stays with the
board on the server ([boards API](../server/boards-api.md#imported-boards)).

The most common reasons for "approximated", and what to do:

| It says | Meaning | What you can do |
|---|---|---|
| Lists no value now | The variable is empty with the data you have, but other series have its label. The source then finds the series without it; here it shows all of them | Pick a value once there is one |
| Not kept, and what is shown may differ | A setting that doesn't exist here, or that the converter doesn't know | Compare the panel with the source |
| Saved filters are not applied | The filters of the source's filter bar | Add them in the filter bar of the board |
| Another source of metrics | A board here reads one source | |
| Its values were not checked | You ran it without `--server`, or the question failed | Run it again with `--server` |
| All takes every value of the label | "All" in the source is the listed values; here it can be wider | Edit the variable, and give its All a pattern |
| The minimum step … | The source never asks for a shorter step, and its rates are over a longer window for it | On long ranges there is no difference |
| The queries are packed, or split over panels | A panel here holds four queries. A chart whose queries have names keeps them all in one; other panels become several | |
| Not repeated for each value | One panel shows everything that is picked, instead of one panel for each | |
| The columns have different units | A table here has one unit | |
| A text box is fixed | There are no text fields for variables here yet: its saved text is in the queries | Edit the query |

### What does not come along

Alert rules, permissions, snapshots, links and annotation queries of the board. Queries in SQL and of traces and profiles become
text panels. Colours of single series, column names and descriptions are named in the report, for you to add by hand.
