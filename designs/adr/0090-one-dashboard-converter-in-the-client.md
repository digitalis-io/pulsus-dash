# ADR-0090: One dashboard converter, in the client's language

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [T11](../technical/T11-postgres-schema.md) §4.10, T11-020 (dashboards: a converter in Go, a route, `import_jobs`) |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md) (state in Postgres), [ADR-0014](0014-typescript-react-web-client.md) (TypeScript client), [ADR-0015](0015-go-bff.md) (one Go server) |
| **Source** | #888; its plan reviews r1 and r2 |
| **See** | [04](../product/04-surfaces.md) SRF-025, [05](../product/05-visualisation-catalogue.md) VIZ-060 to VIZ-062, [T28](../technical/T28-field-configuration-and-import.md) T28-009 |

## Context

People bring dashboards from other tools as JSON files, one at a time in a dialog, or by the hundred from a command. T11
§4.10 put the converter into the server, behind `POST /import/dashboard`. T28-009 and T24-028 put the parts of it that know
panels into `client/src/import/`, where the board list's and the text panel's conversion are already. Both can't hold, or
the same rules would exist twice and drift apart.

What makes an import safe is not where it runs: the server validates every board it stores.

## Decision

**There is one converter, pure TypeScript in `client/src/import/`. The screen loads it as a lazy chunk, and the command
line runs the same modules in Node. The server never reads a source file.**

1. The converter turns a file into a board spec and a report. It asks nothing itself: the values it needs of the data are
   questions that its caller sends to the server.
2. A converted board is written with the ordinary `POST /boards` and `PUT /boards/{uid}`. The server's validator is the only
   authority on what a board may be.
3. The server stores where a board came from and the report, in the transaction of the version that the import wrote
   (`board_imports`). It treats the report as data. From the record it recognises a second import, and lets a replace
   through only if nobody edited the board since.
4. A record from before a board's move to Shared is its author's alone (IA-029).
5. A preview commits nothing, as T11-020 asks: it is the conversion without the write, and needs no `import_jobs` row.

## Consequences

- One set of mapping rules, tested once, for both ways in.
- A release of the client can improve the converter without a migration. `converter` in the record tells which one made a board.
- The command line needs the client's sources and Node. A server binary alone can't import dashboards.
- The report must be right when it is written: the server can't make it anew, for the file isn't stored.

## Alternatives

| Alternative | Why not |
|---|---|
| A converter in Go behind a route | A second copy of the panel, text and board list rules that T28-009 and T24-028 place in the client |
| The converter compiled for both | A build of its own for two callers that both run TypeScript |
| Provenance in the board's tags | People edit tags, and a tag can't hold a report |
