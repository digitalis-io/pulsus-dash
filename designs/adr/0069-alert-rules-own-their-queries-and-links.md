# ADR-0069: Alert rules own their queries; links to boards live on the rule

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | none; applies [ADR-0008](0008-dash-alert-evaluator.md) and [ADR-0021](0021-query-planning-is-server-side.md) |
| **Source** | Owner requirement (2026-11-30): alerts are defined within the charts and also from queries directly, not associated with the charts |
| **See** | [07](../product/07-alerting.md) §4 (ALR-088 to ALR-104); [T16](../technical/T16-alert-evaluator.md) §4.17; [T11](../technical/T11-postgres-schema.md) §4.6 |

## Context

Rules can start on a board panel or from a query with no board. A rule made on a panel should stay
visible on that panel, but boards change: queries are edited, panels are removed, boards are
duplicated, deleted and restored. Rules also live in Git and Terraform, where a rule must be
portable between organisations that do not share boards. We have to decide where the relationship
between a rule and a panel is stored, and whether a rule follows its panel's query.

## Decision

1. **One rule entity.** Chart-bound and standalone rules are the same versioned rule with the same
   spec, API, YAML and evaluation. The spec has an optional `links` list (0 to 8), each naming a
   board uid, a panel id, the refs copied, and the board version and query hash it was copied from.
2. **Panels never embed rules.** The board spec holds no rule and no rule id; the board spec
   version does not change. Panel overlays are read from the rule side, one request per board.
3. **A rule owns its queries.** Creating a rule from a panel copies the queries, planning step,
   board filters and variable values into the rule. Evaluation never reads a board.
4. **Drift is detected, never followed.** A canonical hash of the panel's queries is compared with
   the link's source hash on every board and rule save. A difference marks the link drifted. Re-sync
   is an explicit user action that writes a new rule version.
5. **Unlinking never deletes.** Removing a panel, deleting a board or importing a link to an
   unknown board marks the link unlinked with a reason; the rule keeps evaluating. Duplicating a
   panel or board copies no link and no rule.
6. **Links are not evaluation input.** The evaluator loads the spec without `links`; a version that
   changes only links keeps instance state.

## Consequences

- A board edit can never silently change what pages someone; the cost is visible drift that a
  person must resolve.
- Rules export and import without their boards, and Terraform and Git manage one resource kind.
- Board saves gain one indexed update of `alert_rule_links` in the same transaction.
- The panel menu, Inspector and Alerts list need drift and unlinked states, and a re-sync flow with
  a before/after backtest.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Rules embedded in the panel spec | Duplicating a panel or board duplicates pages; deleting a panel deletes alerting; rules cannot exist without a board; every rule edit is a board version |
| A rule that references the panel's live query | A board edit by anyone silently changes paging; evaluation would depend on board reads and board RBAC |
| Separate tables for chart and standalone rules | Two lists, two APIs and two YAML kinds for one concept; pinning and detaching become migrations between tables |
| Copy without any link | The panel cannot show its rules, and nobody sees that the panel and rule have diverged |
