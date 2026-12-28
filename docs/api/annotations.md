# Mark deployments

An annotation is an event with a time: a deployment, a changed setting, a note. Boards draw it on their charts, so everybody
sees whether a change in the numbers follows a change of the system.

These examples use `$PULSUSIX`, `api`, `$NOW` and `$HOUR_AGO` from [Start here](start-here.md). Creating and deleting needs the role `editor`, reading `viewer`.

## From a deployment script

Add this after the step that deploys:

```sh
SERVICE=checkout VERSION=1.8.0
jq -n --argjson at "$(( $(date +%s) * 1000 ))" --arg service "$SERVICE" --arg version "$VERSION" '{
  at: $at,
  kind: "deploy",
  text: "\($service) \($version)",
  tags: ["service:\($service)", "env:prod"]
}' | api "$PULSUSIX/api/dash/v1/annotations" -H 'Content-Type: application/json' --data-binary @- > annotation.json
jq . annotation.json
```

```json
{
  "id": "01a2b6f0-9c1e-7e2b-8d11-5f0f1f3f7a10",
  "at": 1798362000000,
  "end_at": null,
  "kind": "deploy",
  "text": "checkout 1.8.0",
  "tags": ["service:checkout", "env:prod"],
  "entity": null
}
```

| Field | |
|---|---|
| `at` | When it happened, in milliseconds. It may be in the past |
| `end_at` | When it ended, at most 31 days later. Leave it out for a moment |
| `kind` | `deploy`, `config` (a changed setting), `flag` (a feature flag) or `annotation` (a note) |
| `text` | 1 to 500 characters |
| `tags` | At most 16. Lower case letters, digits and `_ . : / -`, so `service:checkout` and not `Service Checkout` |
| `entity` | Optional: the service, host or other thing it is about, [described here](../server/annotations-api.md#entity-identity) |

**A failed annotation shouldn't stop a deployment.** Add `--max-time 10` to the request and `|| echo 'not marked' >&2` after it.

**Each request makes another annotation**, also a repeated one: there is no key against doubles. If you don't
know whether the first try arrived, [list them](#list) before you send it again.

An annotation can't be changed. To mark how long a deployment took, send it at its end with both times.

## List

All deployments of a service in the last hour:

```sh
api -G "$PULSUSIX/api/dash/v1/annotations" -d from="$HOUR_AGO" -d to="$(( $(date +%s) * 1000 ))" \
  -d kind=deploy --data-urlencode tag=service:checkout | jq '{items: [.items[] | {id, at, text}], next}'
```

```json
{"items": [{"id": "01a2b6f0-9c1e-7e2b-8d11-5f0f1f3f7a10", "at": 1798362000000, "text": "checkout 1.8.0"}], "next": null}
```

The newest is first. `kind` and `tag` can be given several times: any of the kinds, all of the tags. If `next` isn't
`null` there are more: ask again with `beforeAt` and `beforeId` set to its `at` and `id`.

## Delete

```sh
api -X DELETE "$PULSUSIX/api/dash/v1/annotations/$(jq -r .id annotation.json)"
```
