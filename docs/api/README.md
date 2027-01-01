# The HTTP API of PulsusIX

For anybody who wants a script or another program to work with PulsusIX: query metrics, logs and traces, save
queries, make and change boards, mark deployments, work with alerts. The web pages of PulsusIX use the same API.

New here? Read [Start here](start-here.md), then [Access](access.md), then the page of your task.

| Page | What you find there |
|---|---|
| [Start here](start-here.md) | The address, a first request, times, errors, saving safely, lists, limits |
| [Access](access.md) | Access tokens: getting one, sending it, what it may do, refusals. The roles. Signing in with a password; making service accounts and tokens |
| [Query metrics, logs and traces](queries.md) | Ranges and single moments, log lines, their fields and what changed, lines and errors of each service, traces and numbers from them, one trace, labels, attributes and their values, numbers of series |
| [Saved queries](saved-queries.md) | Keep queries under a name, for yourself or for everybody |
| [Boards and folders](boards.md) | List, read, create, change, move, and import dashboard files |
| [Mark deployments](annotations.md) | Put a deployment or another event on every chart |
| [Alerts and alert rules](alerts.md) | What fires, acknowledging, rules as YAML, history, incidents |
| [Silences](silences.md) | Tell nobody about alerts for a while: now, planned or every week |
| [Contact points](contact-points.md) | Where alert messages go, and test messages |
| [The audit log](audit-log.md) | Who changed what, and when |
| [All operations](reference.md) | Every operation with its role and its schema |

**Two things to know first:**

- **A script sends an access token.** It belongs to a service account with a role, or to you. An administrator makes it
  [over the API](access.md#make-service-accounts-and-tokens) or [with a command](../operations/access-tokens.md). [Access](access.md) says how to use it.
- **The API has no promise of stability yet.** The path has `v1` in it, but operations and fields can still
  change with a release. After an update, run your scripts once by hand.

The examples are for `bash`, `curl` (7.76 or newer) and [`jq`](https://jqlang.org). They are run against a
server as part of the project's tests.
