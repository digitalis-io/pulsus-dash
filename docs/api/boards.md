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
- Two boards may have the same title, and without a `uid` the server chooses one. So a script that runs again would make another board with each run. Choose the `uid` yourself then.

**Under your own `uid`:** up to 40 lower case letters, digits and `-`. The second create of it is refused, and makes no second board:

```sh
jq '{uid: "checkout-by-script"} + .' new.json > mine.json
for i in 1 2; do
  curl -sS -H "@$HEADERS" "$PULSUSIX/api/dash/v1/boards" -H 'Content-Type: application/json' --data-binary @mine.json > answer.json
done
jq .error answer.json
```

```json
{"code": "conflict", "message": "the uid is taken", "hint": {"reason": "uid_taken", "uid": "checkout-by-script"}}
```

- `hint.uid` is missing when you can't see what has the uid: it is in somebody's Personal area. Choose another one then.
- **When a board is deleted, its `uid` is free again.** A create makes a new board: no version, star or link of an alert rule comes over from the old one. Links in a browser lead to the
  new one. Its `etag` isn't `1` but goes on, so nobody saves over it by mistake.
- Folders and [alert rules](alerts.md#create-a-rule) take a `uid` in the same way.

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

## History

Every save makes a version, and all of them stay. The list has the newest first, with who saved it, when, and what it changed:

```sh
api "$PULSUSIX/api/dash/v1/boards/$BOARD/versions?limit=10" |
  jq '{more, versions: [.items[] | {version, by: .author.name, message, changed: (.changes.items // [] | map({what, did, from, to}))}]}'
```

```json
{"more": false, "versions": [{"version": 2, "by": "deploy script", "message": "New title, by a script", "changed": [{"what": "title", "did": "changed", "from": "Checkout", "to": "Checkout and payments"}]}]}
```

- When `more` is true, ask for the next page with `before=` and the last `version` you have. `limit` is at most 200.
- `changes` is absent for the first version, and when it isn't known. Of a panel it says in `parts` what changed: `query`, `look`, `thresholds` and so on. [All facts](../server/boards-api.md#history).
- `events` has what happened to the board between these versions: moves and deletions.
- Somebody else's versions from their Personal area aren't there. Only the one that came to Shared is, with `private: true` and without its message and changes.

Read one version, and compare two:

```sh
api "$PULSUSIX/api/dash/v1/boards/$BOARD/versions/1" | jq .spec.title
api "$PULSUSIX/api/dash/v1/boards/$BOARD/versions/1/diff/2" | jq '{changes: .changes.items, patch}'
```

`patch` is a JSON Patch (RFC 6902) that leads from the first to the second. Either may be the older one. A version may have `unreadable` in place of `spec`, when a newer release wrote it (`newer`) or
today's rules refuse it (`invalid`); comparing it is refused with 409 and the reason `version_unreadable`.

The history of a deleted board is there too, for the role `editor`.

### Restore a version

Ask first what it would do. `rules` has the alert rules that would lose their panel, or differ from it afterwards:

```sh
api "$PULSUSIX/api/dash/v1/boards/$BOARD/versions/1/restore" | jq '{same, private, changes: .changes.items, rules}'
```

```json
{"same": false, "private": false, "changes": [{"what": "title", "did": "changed", "from": "Checkout and payments", "to": "Checkout"}], "rules": {"items": [], "hidden": false}}
```

Then restore it. It is saved as a new version, and the ones between stay in the history:

```sh
ETAG=$(api "$PULSUSIX/api/dash/v1/boards/$BOARD" | jq .etag)
api "$PULSUSIX/api/dash/v1/boards/$BOARD/versions/1/restore" -H "If-Match: $ETAG" \
  -H 'Content-Type: application/json' -d '{"message": "Back to the old title"}' |
  jq '{changed, version: .board.version, title: .board.title}'
```

```json
{"changed": true, "version": 3, "title": "Checkout"}
```

- **You may send it again** when you got no answer: once the board is as the version, you get `"changed": false` and no other version, whatever `If-Match` says.
- 409 with `current` means that somebody saved meanwhile, as in [Change a board](#change-a-board). With a reason in `hint`: `version_unreadable`, or `private` for a version from your Personal area that never was live in Shared, on a shared board. Everyone would see it, so it needs `"showPrivate": true`.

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
- The titles of the folders in one place are different. A title that is taken is refused with 409 and the reason `title_taken`; `hint.uid` is the folder that has it.
- `PATCH /api/dash/v1/folders/{uid}` with `title`, `parent` or both renames or moves a folder with all that is in it.

Read one folder. The mark of its title and place is in the header `ETag` only:

```sh
api -D head.txt "$PULSUSIX/api/dash/v1/folders/$FOLDER"
TAG=$(tr -d '\r' < head.txt | sed -n 's/^[Ee][Tt][Aa][Gg]: //p')
api -X PATCH "$PULSUSIX/api/dash/v1/folders/$FOLDER" -H "If-Match: $TAG" -H 'Content-Type: application/json' --data-binary '{"title": "Shop and payments"}'
```

```json
{"uid": "a1b2c3d4e5f6g7", "title": "Shop", "parent": "root"}
```

`If-Match` is your choice here, also with a delete. With it a folder that somebody has renamed or moved since is left alone: 409 with the reason `stale`, and `current`.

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
curl -sS -H "@$HEADERS" "$PULSUSIX/api/dash/v1/boards/checkout-by-script" > mine.json
api -X DELETE "$PULSUSIX/api/dash/v1/boards/checkout-by-script" -H "If-Match: $(jq .etag mine.json)"
api -X DELETE "$PULSUSIX/api/dash/v1/folders/$FOLDER?ifEmpty=true"
```

```json
{"boards": 0, "folders": 0, "parent": "root"}
```

Deleting a folder deletes nothing in it: its boards and folders move up to the folder above. The answer
counts them. With `ifEmpty=true` a folder with something in it stays: 409 with the reason `not_empty`. Alert rules count too, also those that you can't read.

### Bring a deleted board back

The last deleted board comes first. `q=` finds a part of the title:

```sh
api "$PULSUSIX/api/dash/v1/deleted-boards?q=checkout" | jq '.items[] | {uid, title, place, folderGone, linkTaken, by: .deletedBy.name}'
```

Bring it back by its `uid`:

```sh
api "$PULSUSIX/api/dash/v1/deleted-boards/$BOARD/restore" -H 'Content-Type: application/json' -d '{}' |
  jq '{changed, title, version, folder, linkTaken}'
```

```json
{"changed": true, "title": "Checkout", "version": 3, "folder": "root", "linkTaken": false}
```

- It comes back with its versions, its stars and its links to alert rules, into the folder it was in. When that folder was deleted too, `folderGone` says so beforehand, and the board comes into the one around it.
- `"folder": "…"` puts it into another folder of the same area. `root` and `personal` are the tops of the two.
- **Sent again** it answers with `"changed": false`. A board that isn't deleted is refused: 409 with the reason `not_deleted`.
- When another board has its `uid` by now, `linkTaken` is `true`, and the board has a new `uid`, by which the list has it and by which you bring it back.
- What somebody deleted in their Personal area only they can find. If its folder came to Shared meanwhile, the list has `"private": true`: everyone would see the board, so bringing it back is refused with 409 and the reason
  `private` until you send `"showPrivate": true`.

## Import dashboard files

Dashboard files from another tool can't be sent to the API as they are: they have to be converted. There is a command for it,
which runs from a checkout of the repository with Node 24:

```sh hand
cd client && npm ci
npm run import-boards -- ~/dashboards --server "$PULSUSIX" --token-file "$HEADERS" --out ~/import            # look: writes nothing to the server
npm run import-boards -- ~/dashboards --server "$PULSUSIX" --token-file "$HEADERS" --out ~/import --import   # import
```

It converts the files, makes the folders, and doesn't import the same file twice. `--token-file` takes the file with the two headers from
[Access](access.md#use-an-access-token), or one with the token alone; the role is `editor`. The command sends `X-Pulsus-User` too.

All arguments, the report, and how to take an import back: [Importing dashboards](../user/import.md).
