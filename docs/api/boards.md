# Boards and folders

These examples use `$PULSUSIX` and `api` from [Start here](start-here.md). Reading needs the role `viewer`, everything else `editor`.

## List and find boards

```sh
api -G "$PULSUSIX/api/dash/v1/boards" --data-urlencode 'q=checkout' | jq '{truncated, boards: [.items[] | {uid, title}]}'
```

`q` finds a part of the title or a whole tag, `tag=…` only a tag, and without either you get all boards, the
last changed first. There are no pages: after 1,000 boards `truncated` is `true`.

`uid` is the board's id. It is also in the address of the board in the browser, and it stays the same when the board is
renamed or moved.

## Create a board

```sh
jq -n '{
  spec: {
    title: "Checkout",
    tags: ["team:shop"],
    time: {from: "now-6h", to: "now"},
    panels: [{
      id: "requests", title: "Requests",
      grid: {x: 0, y: 0, w: 12, h: 8},
      query: {lang: "promql", text: "sum by (job) (rate(http_requests_total[5m]))"},
      vis: {kind: "line"}
    }],
    sections: []
  }
}' > new.json
BOARD=$(api "$PULSUSIX/api/dash/v1/boards" -H 'Content-Type: application/json' --data-binary @new.json | jq -r .uid)
echo "$BOARD"
```

- `spec` is the board itself. **The easiest way to a good one:** build a board in the browser, [read it](#change-a-board), and
  use its `spec` as a pattern. All parts are described on [the developers' page](../server/boards-api.md#board-spec).
- The grid has 12 columns. Panels of one board must not overlap.
- Add `"folder": "…"` beside `spec` to put it into [a folder](#folders). Without it the board is at the top of Shared.
- **The server chooses the `uid`; you can't.** And two boards may have the same title. So a script that runs again has to look whether
  its board is there, or keep the `uid`. Otherwise you get another board with each run.

## Change a board

Read it, change your copy, and save that with the mark of the version that you read. Then you can't overwrite what
somebody else has saved in between:

```sh
api "$PULSUSIX/api/dash/v1/boards/$BOARD" > board.json
jq '{spec: (.spec | .title = "Checkout and payments"), message: "New title, by a script"}' board.json > change.json
api -X PUT "$PULSUSIX/api/dash/v1/boards/$BOARD" -H "If-Match: $(jq .etag board.json)" \
  -H 'Content-Type: application/json' --data-binary @change.json |
  jq '{changed, version: .board.version}'
```

```json
{"changed": true, "version": 2}
```

- Send only `spec` and, if you like, a `message` for the board's history. The other fields of the answer are refused.
- `jq .etag`, without `-r`, keeps the quotes that `If-Match` needs.
- Always send the whole `spec`. What is missing in it is removed from the board.

Saving with the old mark once more shows the refusal:

```sh
curl -sS -H "@$HEADERS" -X PUT "$PULSUSIX/api/dash/v1/boards/$BOARD" -H "If-Match: $(jq .etag board.json)" \
  -H 'Content-Type: application/json' --data-binary '{"spec": {"title": "Mine", "panels": [], "sections": []}}' |
  jq '{code: .error.code, version_now: .current.version}'
```

```json
{"code": "conflict", "version_now": 2}
```

`current` is the board as it is now. Make your change on that, and save it with its `etag`. Don't
send the old `spec` with the new mark: that is the overwriting that the mark prevents.

## Folders

One request answers all folders, and where each board is:

```sh
api "$PULSUSIX/api/dash/v1/board-tree" | jq '{folders, boards: .boards[:3]}'
```

`folder` and `parent` hold the uid of a folder, `root` for the top of Shared, or `personal` for the Personal area of a person who is
signed in. **A service account has none:** with its token `personal` is refused with 400 and the key `boards.folder.unknown`. Save into Shared.

Make a folder and move the board there:

```sh
FOLDER=$(api "$PULSUSIX/api/dash/v1/folders" -H 'Content-Type: application/json' \
  --data-binary '{"title": "Shop", "parent": "root"}' | jq -r .uid)
api -X PUT "$PULSUSIX/api/dash/v1/boards/$BOARD/folder" -H 'Content-Type: application/json' \
  --data-binary "{\"folder\": \"$FOLDER\"}"
```

- Moving doesn't change the board's version, so it needs no `If-Match`.
- The titles of the folders in one place are different. A title that is taken is refused with 400 and the key
  `folders.title.taken`: look the folder up in `board-tree` then.
- `PATCH /api/dash/v1/folders/{uid}` with `title`, `parent` or both renames or moves a folder with all that is in it.

**Between Shared and Personal**, which only a person can do, a move changes who sees the board, so it may be refused with 409 until you say that you mean it. Nothing is
moved then. `hint.reason` in the answer says which of the two it is:

- `confirm`, to Personal: others lose the board. Send the move again with `"confirm": true`.
- `share`, to Shared: everyone will see what only you saw. Send the move again with `"shares"` and the number of boards that everyone
  will see: 1 for a board, for a folder all boards in it and in its subfolders. The answer has that number as `boards`:

```json
{"error": {"code": "conflict", "message": "the move shows boards to everyone and needs their number", "hint": {"reason": "share"}}, "boards": 12}
```

If you send another number than there is, because a board came into the folder in between, you get the 409 again with the new one. You can send
`confirm` and `shares` with the first request too; where nothing is asked, they change nothing. So for somebody [signed in](access.md#sign-in-from-a-script):

```sh hand
curl -sS --fail-with-body -b "$JAR" -X PUT "$PULSUSIX/api/dash/v1/boards/$BOARD/folder" -H 'Content-Type: application/json' \
  --data-binary '{"folder": "personal", "confirm": true}'
curl -sS --fail-with-body -b "$JAR" -X PUT "$PULSUSIX/api/dash/v1/boards/$BOARD/folder" -H 'Content-Type: application/json' \
  --data-binary "{\"folder\": \"$FOLDER\", \"shares\": 1}"
```

## Delete

```sh
api -X DELETE "$PULSUSIX/api/dash/v1/boards/$BOARD" \
  -H "If-Match: $(api "$PULSUSIX/api/dash/v1/boards/$BOARD" | jq .etag)"
api -X DELETE "$PULSUSIX/api/dash/v1/folders/$FOLDER"
```

```json
{"boards": 0, "folders": 0, "parent": "root"}
```

Deleting a folder deletes nothing in it: its boards and folders move up to the folder above. The answer
counts them.

## Import dashboard files

Dashboard files from another tool can't be sent to the API as they are: they have to be converted. There is a command for it,
which runs from a checkout of the repository with Node 24:

```sh hand
cd client && npm ci
npm run import-boards -- ~/dashboards --server "$PULSUSIX" --out ~/import            # look: writes nothing to the server
npm run import-boards -- ~/dashboards --server "$PULSUSIX" --out ~/import --import   # import
```

It converts the files, makes the folders, and doesn't import the same file twice. This command doesn't take an access token
yet. If people sign in on your server, [sign in](access.md#sign-in-from-a-script) and give it your session in its environment:

```sh hand
export PULSUS_DASH_COOKIE=$(awk '$6 == "__Host-dash_session" {print $6 "=" $7}' "$JAR")
```

All arguments, the report, and how to take an import back: [Importing dashboards](../user/import.md).
