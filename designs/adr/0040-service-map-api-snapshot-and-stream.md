# ADR-0040: The service map API is a binary snapshot plus a change stream, not GraphQL

| | |
|---|---|
| **Status** | Accepted (owner, 2026-11-28) |
| **Amends** | none; applies [ADR-0015](0015-go-bff.md) (spec-first OpenAPI) to the service map |
| **Source** | Epic #325 (infrastructure twin), #334 (service map API), #336 (live traffic on edges) |
| **See** | [T12](../technical/T12-entity-catalogue.md) (entity catalogue); [T04](../technical/T04-wire-format-and-data-plane.md) (binary frames to the engine); [T06](../technical/T06-bff-architecture.md) (BFF) |

## Context

The 3D service map draws the estate: cloud regions, networks, firewalls, load balancers,
databases, DNS, Kubernetes and services. That is thousands of entities and edges per scope, with
live traffic (rate, direction, errors, latency) animated on the edges and alert state on the
nodes. Its renderer is the WASM engine, which reads binary columns.

A competing tracing and APM product serves its topology views over a GraphQL query API. Its UI
asks for a flat list of nodes and calls for a scope, reads the metrics for them with separate
queries, and polls on a refresh interval. Its maps are 2D service, instance and endpoint graphs,
with no infrastructure layer and no live push. For a single backend that serves many UIs and
integrations, with payloads the size of a dashboard, GraphQL fits that product. Our map needs
something different.

The map needs three kinds of read:

1. **Topology:** a snapshot of every entity and edge in a scope (for example a region at a time),
   at a level of detail.
2. **Live state:** small, frequent updates to edge traffic, node health and topology, many per
   second.
3. **Detail:** one entity's metrics, logs, traces, profiles, alerts, owner and Terraform source,
   on demand.

## Decision

1. **Topology** is one REST resource per scope and level of detail, in the BFF's OpenAPI contract
   (ADR-0015). It is versioned, so a client can ask for changes since a version. Its body is
   binary columns (entity ids, kinds, positions, parents, edge endpoints) that the engine reads
   without a JSON parse, as chart data does today (T04). JSON is available for tools and tests.
2. **Live state** is a server push, using server-sent events or a WebSocket, that carries only
   deltas keyed by entity and edge ID: traffic and health values, and entities or edges added,
   changed or removed. The client applies them to the snapshot it holds. A gap in the stream is
   repaired by asking for changes since the last version, not by polling.
3. **Detail** is plain REST, read on demand when a node or edge is selected, through the same
   query routes as boards.
4. **No GraphQL** for the map, the BFF or the UI.

## Consequences

- The map stays live without a poll loop. Edge traffic moves as it changes, which a polled
  topology cannot show.
- Thousands of edges move as compact columns into the engine with no JSON parse or per-field
  resolvers on the hot path.
- Snapshots are cacheable by scope and version over HTTP; a single GraphQL POST endpoint would
  defeat that.
- The BFF keeps one API style, generated end to end from OpenAPI. There is no second schema,
  resolver layer, or query-cost machinery to build and secure.
- Ad-hoc questions across entities ("services in this VPC with an alert, their owners and last
  deploy") are not served by the map API. They belong to the AI and MCP tools (epic #14), which
  can be built over the same entity model.

## Alternatives considered

| Alternative | Why not |
|---|---|
| GraphQL queries for topology and metrics | Built for flexible nested reads of business objects; the map's data is bulk geometry and numbers, which GraphQL forces through JSON and per-field resolvers. It loses the binary path to the engine and is slow at thousands of edges |
| GraphQL subscriptions for live traffic | A heavier, less standard version of a plain change stream, with the same JSON cost per update |
| Polling the topology on an interval | Shows traffic late and in steps; it costs a full snapshot per refresh, and the map would not feel alive |
| A read-only GraphQL layer for third parties | Not needed now. It can be added later over the same entity model, beside the map's fast path, if integrators ask for it |
