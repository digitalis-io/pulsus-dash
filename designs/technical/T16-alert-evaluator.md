# T16 — Alert evaluator & notification service

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.99-rc · 2027-01-02 |
| **Milestone** | M-UI4 (evaluator, routing, v1 endpoints, incidents, backtest, history) → M-UI5 (v2 endpoints, hygiene) → post-R15 (ruler migration) |
| **Related ADRs** | [ADR-0015](../adr/0015-go-bff.md), [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0008](../adr/0008-dash-alert-evaluator.md), [ADR-0006](../adr/0006-pulsusdb-and-postgres.md), [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0003](../adr/0003-wgpu-rendering.md), [ADR-0005](../adr/0005-arrow-wire-format.md), [ADR-0021](../adr/0021-query-planning-is-server-side.md), [ADR-0069](../adr/0069-alert-rules-own-their-queries-and-links.md), [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md), [ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md), [ADR-0076](../adr/0076-notification-episodes-and-lineages.md), [ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md), [ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md), [ADR-0080](../adr/0080-incident-groups-wait-for-the-grouper.md), [ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md), [ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md), [ADR-0083](../adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md), [ADR-0084](../adr/0084-leader-liveness-is-scheduler-progress.md), [ADR-0088](../adr/0088-a-tickets-create-is-stamped-before-it-is-sent.md) |
| **Source draft** | plans/tech/T16-alert-evaluator.md (not tracked) |

## 0. Applicability under ADR-0015 and ADR-0014 (2026-11-19)

The evaluator, router and notifier are part of the Go BFF binary ([ADR-0015](../adr/0015-go-bff.md));
the authoring UI is TypeScript ([ADR-0014](../adr/0014-typescript-react-web-client.md)). Rules,
semantics and budgets stand. Rust specifics map as follows:

| Was (Rust) | Now |
|---|---|
| `dash-alert-core` crate compiled native and to WASM (T16-001) | Two implementations held to one fixture corpus: Go package `internal/alertcore` (evaluator, backtest service) and TS module `client/src/alerts/core/` (in-browser backtest simulation). T16-001 revised |
| `Notifier` Rust trait (§4.9), native Rust endpoint modules (§4.10) | A Go interface with the same methods (`Kind`, `Caps`, `Validate`, `Send`, `Update`) and Go endpoint packages; Kafka via a pure-Go client (no cgo, `CGO_ENABLED=0`) |
| `dash-gotmpl` in-house Rust interpreter, WASM build for preview (§4.11) | Go's own `text/template/parse` parser (exact syntax and error positions) and an in-house Go executor over its tree, `internal/gotmpl`, which adds the redaction hook (T16-019) and step budget (T16-020); preview through the BFF (ALR-064) instead of WASM |
| `rrule` crate | A Go RRULE library on the `server/` dependency review |
| Server-side chart images (§4.12) | The Rust `pulsus-dash-render` binary in its own image, called by the Go notifier ([T19](T19-deployment.md) §4.2); `render(spec, arrow) -> Png` is its HTTP contract |
| "Rust-everywhere" in §12 | No longer a reason; see the revised row |

## 1. Context & problem

PulsusDB evaluates recording rules today and stores alerting rules, but evaluates them only
post-1.0 (verified: PulsusDB API reference §6). [ADR-0008](../adr/0008-dash-alert-evaluator.md)
therefore puts an HA evaluator in Dash. [07](../product/07-alerting.md) asks for much more than
Prometheus/Alertmanager:

- seven rule kinds, including SLO burn rate, entity-relative templates, anomaly, journey and
  composite (Table 3.1);
- one lifecycle vocabulary (Table 3.2), with NoData and Error as first-class states and flapping
  detection;
- a live **backtest** while the threshold is dragged;
- **incident grouping** by topology, time and shared origin;
- one live alert set projected on **seven views** (Map, Topology, City, Infra, Segments, List,
  Timeline) and replayable from history;
- **alert history in Postgres** ([ADR-0012](../adr/0012-derived-state-in-postgres.md)), queryable
  as telemetry through `ALERTS`, `ALERTS_FOR_STATE` and the `{source="pulsus-dash"}` event stream;
- Alertmanager-compatible routing for import;
- a broad endpoint catalogue in two tiers (v1 at M-UI4, v2 at M-UI5) with interactive Slack/Teams;
- server-rendered chart images;
- a heartbeat (dead-man's switch) that traverses the whole pipeline.

The storyboard sets the latency: the alert fires at 12:22:50 and the page, carrying the stage-1 RCA
summary, is delivered by 12:23:05, within 15 s ([13](../product/13-core-flow-storyboard.md)
SCN-007).

## 2. Goals / non-goals

**Goals**
- Correct, HA evaluation with no duplicate and no lost notifications across restarts and
  failovers.
- One state-machine specification, implemented in Go for the live evaluator and the backtest
  service and in TS for the authoring UI, held identical by one fixture corpus (T16-001).
- Alertmanager semantics for `group_by`/`group_wait`/`group_interval`/`repeat_interval`,
  matchers, `continue`, inhibition and time intervals, so Alertmanager configs and those of other existing alerting systems import.
- Incident-first paging: one page per incident.
- History as data: every transition and delivery attempt in Postgres, served as virtual series.
- No dependency on the PulsusDB ruler or on PulsusDB ingest (ALR-004, ALR-087).

**Non-goals**
- Recording-rule evaluation for customers (PulsusDB's ruler does it).
- On-call scheduling beyond a lightweight escalation chain ([07](../product/07-alerting.md) §8.1).
- The action framework behind automation endpoints ([T18](T18-security.md) §4.7).
- Rendering of the seven alert views (T02, T08, T14 (draft), T20 (draft)). This doc specifies the
  alert-set feed they render (§4.15).
- Planner semantics of virtual sources ([T07](T07-scene-query-planner.md)); this doc fixes their
  labels and contents (§4.7).

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [ALR-001](../product/07-alerting.md#alr-001--all-rule-kinds) | §4.1 seven kinds; SLO burn preselected when the entity has an SLO (§5.1 prefill); SLO burn authored, evaluated and notified (#684, T16-041) | `itest:alert-kinds-corpus` (each kind fires and notifies on the replay corpus); `itest:alerting-slo-burn` |
| [ALR-002](../product/07-alerting.md#alr-002--entity-relative-templates-cover-new-entities) | §4.1 entity-relative templates, re-instantiated on `catalogue.diff` | `itest:template-new-entity` (≤ 1 refresh + 1 interval) |
| [ALR-003](../product/07-alerting.md#alr-003--composite-rules-page-once) | §4.1 composite after children; T16-029 `notify:false` | `itest:composite-pages-once` |
| [ALR-004](../product/07-alerting.md#alr-004--evaluation-independent-of-the-pulsusdb-ruler) | §4.1 SLO burn evaluated in Dash (query routes only); §4.14 evaluator-agnostic UI; T16-008, T16-024 | `itest:alerting-ruler-disabled`; `itest:alerting-slo-burn` |
| [ALR-005](../product/07-alerting.md#alr-005--one-state-vocabulary) | §4.4 Table 3.2 names and glyphs in `internal/alertcore` and its TS twin, API and templates | `golden:alert-state-glyphs` (every state × view, greyscale) |
| [ALR-006](../product/07-alerting.md#alr-006--lifecycle-transitions) | §4.4 T16-002 | `prop:alert-core-prometheus-parity` |
| [ALR-007](../product/07-alerting.md#alr-007--nodata-and-error-are-first-class) | §4.4 T16-003; §4.15 Unknown health for NoData/Error; §4.9 NoData and Error on the wire as `pulsus_state` ([ADR-0076](../adr/0076-notification-episodes-and-lineages.md)) | `itest:nodata-error-policies`; `itest:dispatch-webhook` |
| [ALR-008](../product/07-alerting.md#alr-008--flapping-detection) | §4.4 T16-004; §4.16 flap counts | `prop:flapping-damping` |
| [ALR-009](../product/07-alerting.md#alr-009--severity-maps-to-the-health-scale) | §4.4 T16-005 | `unit:severity-health-map`; `golden:alert-severity-views` |
| [ALR-010](../product/07-alerting.md#alr-010--create-alert-from-every-inspector) | §4.17 a seed from the Inspector (series, entity, window, threshold; #527) and §5.1 `rules/prefill` (entity, SLO); §4.17 link kept on a board panel | `e2e:create-alert-from-inspector` |
| [ALR-011](../product/07-alerting.md#alr-011--live-backtest-with-draggable-threshold) | §4.5 fetch once, simulate in the browser; burn windows from a lead, no fetch while it covers them (T16-041); §4.5.1 recall and lead time from the incidents of §4.6.1 | `bench:backtest-drag` (< 16 ms per change on (b)); `prop:alert-burn-twin`; `e2e:alert-drawer-burn`; `itest:backtest-route` (real-source case) |
| [ALR-013](../product/07-alerting.md#alr-013--notification-preview) | §4.5 step 4, §5.1 `preview` with the real renderer; §4.11 the notification preview as built (#709) | `itest:notification-preview-parity`, `e2e:rule-notification-preview` |
| [ALR-014](../product/07-alerting.md#alr-014--blast-radius-for-entity-relative-templates) | §5.1 `rules/blast-radius` | `itest:template-blast-radius` |
| [ALR-015](../product/07-alerting.md#alr-015--route-and-runbook-from-entity-ownership) | §5.1 prefill route from T12 ownership | `itest:route-from-owner-prefill` |
| [ALR-016](../product/07-alerting.md#alr-016--one-alert-set-across-views) | §4.15 one alert-set feed filtered by Context and alert filter | `e2e:alert-views-same-set` (Alt+1…7 same incident count) |
| [ALR-018](../product/07-alerting.md#alr-018--container-aggregation) | §4.15 per-instance worst health and incident id for container aggregation | `e2e:container-aggregation` |
| [ALR-019](../product/07-alerting.md#alr-019--show-what-still-needs-a-human) | §4.15 acked/silenced flags; silenced excluded unless `show_silenced` | `e2e:needs-a-human-filter` |
| [ALR-020](../product/07-alerting.md#alr-020--acknowledge-from-any-alert-view) | §4.15 ack API, bus fan-out ≤ 1 s, Slack update in place; audit; the ack and unack routes, per-episode acks and the v1 feed's ack frames (#640) | `e2e:ack-propagation` (≤ 1 s all views and collaborators) |
| [ALR-021](../product/07-alerting.md#alr-021--historical-replay-of-every-view) | §4.3 carries and replay hours, §4.15 `state-at` snapshot from history (T11 §5.3), the API as built in #666 | `itest:alert-replay-at-t`, `itest:alert-replay-cost` |
| [ALR-022](../product/07-alerting.md#alr-022--map-content) | §4.15 feed carries entity geo/region ids and failing cross-region edges (rendering T02) | `e2e:map-alert-content` |
| [ALR-024](../product/07-alerting.md#alr-024--dark-region-is-never-healthy) | §4.15 NoData staleness `stale_for` | `e2e:dark-region-nodata` |
| [ALR-025](../product/07-alerting.md#alr-025--segment-matrix) | §4.15 feed by entity, aggregated per segment dimension | `e2e:segment-matrix-counts` |
| [ALR-027](../product/07-alerting.md#alr-027--victim-aware-cells) | §4.6 origin/victim role per alert in the feed | `e2e:victim-aware-cells` |
| [ALR-028](../product/07-alerting.md#alr-028--ranked-list-and-treemap-modes) | §4.15 care-score per incident in the feed | `e2e:ranked-list-care-order` |
| [ALR-029](../product/07-alerting.md#alr-029--silence-or-maintain-from-a-cell) | §5.1 silence drafts from the cell's labels | `e2e:silence-from-cell` |
| [ALR-030](../product/07-alerting.md#alr-030--infra-heat-grid) | §4.15 Arrow snapshot of instance states per entity | `e2e:infra-heat-grid` |
| [ALR-031](../product/07-alerting.md#alr-031--workload-targeted-alerts-outline-their-pods) | §4.15 `target_entity` with workload → pod expansion ([T12](T12-entity-catalogue.md)) | `e2e:workload-alert-outline` |
| [ALR-032](../product/07-alerting.md#alr-032--infra-scale) | §4.15 100k-instance snapshot ≤ 8 MB Arrow, deltas after | `bench:alert-feed-100k` (with the T02 frame gate) |
| [ALR-034](../product/07-alerting.md#alr-034--alert-layer-on-topology) | §4.6 incident membership and origin for hulls | `e2e:topology-incident-hull` |
| [ALR-035](../product/07-alerting.md#alr-035--alert-layer-on-city) | §4.15 same aggregation feed for City | `e2e:city-alert-layer` |
| [ALR-036](../product/07-alerting.md#alr-036--list-columns-and-grouping) | §4.15 Table 5.6 columns in the feed; grouping server-side | `e2e:alert-list-columns` |
| [ALR-037](../product/07-alerting.md#alr-037--list-keyboard-and-bulk-actions) | §5.1 bulk ack/silence/assign/merge/split; T16-012 sticky merges | `itest:sticky-merge-split` |
| [ALR-038](../product/07-alerting.md#alr-038--saved-alert-views) | §4.15 shipped saved views as filters (T11 `saved_views`) | `itest:saved-view-silenced-expiring` |
| [ALR-039](../product/07-alerting.md#alr-039--incident-swimlanes) | §4.15 transitions + deliveries + changes on one axis | `e2e:incident-swimlanes` |
| [ALR-040](../product/07-alerting.md#alr-040--alerts-in-viewports) | §4.7 `ALERTS` per series with threshold annotation; §4.17 coverage by link (panels) and query hash (Explore, T16-032); the Explore read (T16-035) | `e2e:viewport-firing-bands`; `itest:explore-overlays-read`; `unit:rule-query-hash` |
| [ALR-041](../product/07-alerting.md#alr-041--alerts-in-lens-chips-and-home) | §4.15 alerts for entity + dependencies with role; severity → health dot | `e2e:lens-alert-header` |
| [ALR-042](../product/07-alerting.md#alr-042--global-incident-counter) | §4.15 `my_unacked_incidents` counter; the feed's `incidents.counters` as built (#695 part 1) | `e2e:global-incident-counter`; `itest:incident-feed` (#695) |
| [ALR-043](../product/07-alerting.md#alr-043--noc-wall-alerts) | §4.15 incident queue with salience inputs (unowned age) | `e2e:noc-wall-queue` |
| [ALR-044](../product/07-alerting.md#alr-044--mobile-alert-handling) | §4.10 PWA push v1; §4.9 as built: push delivery (#662; the service worker and the subscription UI are #16); §5.1 ack/silence/escalate API used by T20 (draft) | `e2e:mobile-ack-propagation`; `itest:push-delivery`, `itest:push-gone` |
| [ALR-045](../product/07-alerting.md#alr-045--rule-history-view) | §4.16 rule history + summary line; §5.1 `…/rules/{uid}/history` (#576 part A); MTTA in the summary (#640) | `itest:rule-history-summary` |
| [ALR-046](../product/07-alerting.md#alr-046--rule-versions-and-beforeafter-backtest) | §4.5 before/after backtest of two versions | `itest:before-after-backtest` |
| [ALR-047](../product/07-alerting.md#alr-047--per-instance-breakdown-and-evaluation-health) | §4.2 T16-011 pipeline watchdog ([ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md)), T16-037 late and missed ticks; §4.16 per-instance grid; §5.1 per-instance history and the instance routes (#576 part A) | `chaos:rule-not-evaluating` (2 skipped intervals → alert within one visit gap); `itest:leader-catchup`; `itest:rule-history-summary` |
| [ALR-048](../product/07-alerting.md#alr-048--calendar-heatmap-of-incidents) | §4.16 calendar aggregation over `incidents` | `itest:incident-calendar-counts` |
| [ALR-049](../product/07-alerting.md#alr-049--transition-explorer) | §4.7 transition stream; §4.16 top flapping panel | `bench:transition-explorer-1e6` |
| [ALR-050](../product/07-alerting.md#alr-050--segment-trends) | §4.16 incident-hours per segment | `itest:segment-trends-reference` |
| [ALR-051](../product/07-alerting.md#alr-051--ops-metrics) | §4.16 ops-metric definitions | `itest:ops-metrics-reference` |
| [ALR-052](../product/07-alerting.md#alr-052--incident-archive) | §4.16 archive search (T11 incidents) | `itest:incident-archive-search` |
| [ALR-055](../product/07-alerting.md#alr-055--v1-endpoints) | §4.10 v1 tier; §4.9 as built: webhook (#572), its client certificates and OAuth2 client credentials (#602), Slack and email (#574), Pulsus PWA push (#662), Microsoft Teams one-way (#755), PagerDuty Events v2 one-way (#754), incident.io HTTP alert source one-way (#756), Jira / JSM tickets one-way (#757), ServiceNow events through the webhook (documented, #757); ServiceNow incidents are not built (#833); T16-015 email digest mode (#633) | `contract:endpoints-v1` (recorded provider contracts); `itest:teams-delivery`, `itest:teams-contact-point`, `itest:pagerduty-delivery`, `itest:pagerduty-contact-point`, `itest:pagerduty-resolve-handoff`, `itest:incidentio-delivery`, `itest:incidentio-lifecycle`, `itest:incidentio-contact-point`, `itest:jira-delivery`, `itest:jira-lifecycle`, `itest:jira-contact-point`, `itest:delivery-order`, `itest:slack-delivery`, `itest:email-delivery`, `itest:email-digest`, `itest:push-delivery`, `itest:push-gone`, `itest:push-gone-races`, `itest:push-topic`, `itest:webhook-mtls`, `itest:webhook-oauth2` |
| [ALR-057](../product/07-alerting.md#alr-057--interactive-chat-messages) | §4.13 Slack/Teams interactivity, update in place | `contract:slack-interactive`; `contract:teams-action-execute` |
| [ALR-058](../product/07-alerting.md#alr-058--two-way-sync-with-paging-and-itsm) | §4.13 two-way sync | `contract:pagerduty-two-way` (≤ 10 s); `contract:servicenow-ticket-sync` |
| [ALR-059](../product/07-alerting.md#alr-059--existing-contact-point-import) | §4.10 import maps types available now; T11 §4.10 report | `itest:dashboard-import-corpus` |
| [ALR-060](../product/07-alerting.md#alr-060--contact-point-editor) | §4.9 delivery defaults, T16-014, T16-015 digest (as built #633: capability-gated activation), T16-016 the last 7 days (#765); §4.8 send-resolved on the default route ([ADR-0076](../adr/0076-notification-episodes-and-lineages.md)); T16-040 | `itest:rate-limit-digest` (45 in 1 min → 30 + one digest of 15); `itest:rate-limit-activation`; `itest:dispatch-webhook`; `itest:contact-point-week`; `e2e:contact-points` |
| [ALR-061](../product/07-alerting.md#alr-061--test-notification) | §4.9 T16-028 test send, response inline | `contract:test-notification`; `e2e:contact-point-send` |
| [ALR-062](../product/07-alerting.md#alr-062--secrets-are-write-only) | §8 secrets via `SecretStore` ([T18](T18-security.md) §4.8) | `itest:secret-write-only`; `e2e:contact-point-send` |
| [ALR-063](../product/07-alerting.md#alr-063--used-by-blast-radius) | §5.1 `used-by` from `rule_routes` and the policy tree; moving a role | `itest:contact-point-used-by`, `itest:contact-point-role`; `e2e:routing` |
| [ALR-064](../product/07-alerting.md#alr-064--template-language-with-live-preview) | §4.11 `internal/gotmpl` with per-target preview, SMS 160; the organisation's template library, its static save check and the preview's draft entry (#628 part 1); the preview of a rule's backtested or past firing (#709) | `golden:gotmpl-differential`, `itest:template-delivery`, `itest:template-preview`, `itest:template-library`, `itest:notification-preview-parity` |
| [ALR-065](../product/07-alerting.md#alr-065--default-templates-carry-the-rca-card) | §4.11 default templates with `.RCA`; T16-027 ≤ 178-char push body and its compact link (#630 part A; push transport #662); every message link opens a page, an alert's its own (#795) | `golden:default-templates-rca`; `e2e:alert-links` |
| [ALR-067](../product/07-alerting.md#alr-067--redaction-on-every-outbound-payload) | §4.11 T16-019 redaction at output time | `itest:redaction-all-payloads`, `unit:redaction-policy`, `fuzz:gotmpl-sandbox` |
| [ALR-068](../product/07-alerting.md#alr-068--every-attempt-recorded) | §4.9 T16-016; T11 `notification_deliveries`; §4.7 membership at freeze and the per-alert notification route (#576 part A) | `itest:delivery-attempt-record` |
| [ALR-069](../product/07-alerting.md#alr-069--meta-alert-to-a-fallback-route) | §4.9 T16-017; §4.2 T16-011 the watchdog's lanes ([ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md)) | `itest:meta-alert-fallback` |
| [ALR-070](../product/07-alerting.md#alr-070--heartbeat-dead-mans-switch) | §4.9 T16-018 Watchdog through evaluate → schedule → deliver ([ADR-0079](../adr/0079-heartbeat-synthetic-tick-outside-the-groups.md)) | `chaos:heartbeat-stops` (leader, ingest, commits, workers, Postgres each stopped → the last arrival by F + 73.4 s or F + W, the receiver alarms) |
| [ALR-071](../product/07-alerting.md#alr-071--policy-tree-editor-with-traffic-sankey) | §4.8.4 the policy tree's page (#764); §4.8 Sankey over `notification_deliveries` route paths | `itest:sankey-vs-deliveries`; `e2e:routing` |
| [ALR-072](../product/07-alerting.md#alr-072--routing-simulator) | §4.8 simulator on the dispatcher's compiled tree ([ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md)); with the silences in effect (`silencedBy`), quiet hours later; Try it and a rule's destinations (§4.8.4, #764) | `itest:routing-simulator-parity`; `e2e:routing` |
| [ALR-073](../product/07-alerting.md#alr-073--route-to-the-owner-of-the-origin-entity) | §4.8 `owner_of_origin` | `itest:route-owner-of-origin`; `itest:owner-send-gate` |
| [ALR-074](../product/07-alerting.md#alr-074--grouping-and-timing) | §4.8 label grouping and route timings ([ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md)); `group_by: Incident` (§4.8.1, [ADR-0080](../adr/0080-incident-groups-wait-for-the-grouper.md)); T16-025 | `itest:routing-parity`; `e2e:routing`; `itest:incident-routing`; `e2e:one-page-per-incident` |
| [ALR-075](../product/07-alerting.md#alr-075--escalation-chains) | §4.8 escalation chains; delegation | `itest:escalation-chain` |
| [ALR-076](../product/07-alerting.md#alr-076--quiet-hours-of-a-route) | §4.8 quiet hours; decision row "quiet hours (…)" | `itest:mute-timing-status` |
| [ALR-077](../product/07-alerting.md#alr-077--silences-with-preview-reason-and-audit) | §4.8 silences ([ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md)): preview, reason, notice, audit | `itest:silence-reason-audit` |
| [ALR-078](../product/07-alerting.md#alr-078--planned-and-repeating-silences) | §4.8 schedules written out as windows ([ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md)) | `unit:silence-windows`; `itest:silence-store` |
| [ALR-080](../product/07-alerting.md#alr-080--actions-run-through-the-action-framework) | §4.10 automation endpoints via [T18](T18-security.md) §4.7; v1 generic webhook | `itest:action-framework-webhook` |
| [ALR-082](../product/07-alerting.md#alr-082--monthly-noise-report) | §4.16 monthly noise report job (M-UI5) | `itest:noise-report-sections` |
| [ALR-083](../product/07-alerting.md#alr-083--one-click-hygiene-fixes) | §4.16 fixes open the editor with a before/after backtest | `e2e:hygiene-fix-add-for` |
| [ALR-084](../product/07-alerting.md#alr-084--alert-history-in-postgres) | §4.7 T16-009 transitions, deliveries and notification history in Postgres only (#576 part A) | `itest:retention-drop`; `itest:no-pulsusdb-writes` |
| [ALR-085](../product/07-alerting.md#alr-085--history-queryable-as-telemetry) | §4.7 virtual series and event stream, resolved in the BFF | `itest:virtual-source-alerts` (PulsusDB query log empty) |
| [ALR-087](../product/07-alerting.md#alr-087--alerting-survives-without-pulsusdb-ingest) | §4.7, T16-008: no ingest anywhere in the alerting path | `itest:alerting-no-ingest` |
| [ALR-088](../product/07-alerting.md#alr-088--one-rule-model-with-optional-links) | §4.17, §5.3 one spec with optional `links`; T16-030 | `itest:rule-links-not-evaluated`; `unit:rule-spec-links`; `itest:rule-query-exec` (`TestPanelRuleEqualsQueryRule`) |
| [ALR-089](../product/07-alerting.md#alr-089--a-rule-made-on-a-panel-keeps-its-link) | §4.17 Table 4.17b; T16-031 copy of refs, `vars`, `filters`, `plan_step_ms` | `e2e:panel-add-alert`; `unit:plan-parity` |
| [ALR-090](../product/07-alerting.md#alr-090--promote-display-thresholds-to-alerts) | §4.17 promotion: a draft per step (client-built, #527), `rules/batch` all or none | `e2e:promote-thresholds`; `itest:rule-batch` |
| [ALR-091](../product/07-alerting.md#alr-091--alert-badge-in-the-panel-header) | T16-035 worst state per panel; §4.15 feed by `rule_uids` | `e2e:panel-alert-overlays`; `golden:panel-alert-overlays` |
| [ALR-092](../product/07-alerting.md#alr-092--the-alert-line-is-not-a-display-threshold) | §4.17 overlay drawing; [T27](T27-time-series-style-axes-and-overlays.md) T27-013 | `golden:panel-alert-overlays` (dark, light, greyscale, forced colours) |
| [ALR-093](../product/07-alerting.md#alr-093--firing-and-resolved-spans-on-the-time-axis) | T16-035 spans from `alert_transitions`; T27-013 lanes; problem series | `e2e:panel-alert-overlays`; `itest:board-overlays-read`; `unit:overlay-evidence` (`TestEvidence`, `TestEvidenceCut`, `TestEpisodes`, `TestLaneSpans`, `TestCap`) |
| [ALR-094](../product/07-alerting.md#alr-094--linked-rules-listed-in-the-panel-menu-and-the-inspector) | T16-035 rows per panel with link state | `e2e:panel-alert-overlays`; `unit:panel-alert-rows` (`PanelAlerts.test.tsx`, `AlertsSection.test.tsx`) |
| [ALR-095](../product/07-alerting.md#alr-095--edit-the-alert-on-its-chart) | §4.17 inline editor: backtest drawn by the same chart; §4.5.1 the sharded simulation | `e2e:alert-drawer-backtest`; `bench:backtest-drag`; `e2e:backtest-pool-isolation` |
| [ALR-096](../product/07-alerting.md#alr-096--the-rule-keeps-its-own-query-drift-is-shown-and-re-sync-is-versioned) | T16-031, T16-032; `…/drift`, `…/resync` | `itest:rule-link-lifecycle`; `e2e:rule-drift-resync`; `unit:rule-query-hash` |
| [ALR-097](../product/07-alerting.md#alr-097--deleting-or-duplicating-panels-and-boards-never-loses-or-copies-rules) | T16-032, T16-033 | `itest:rule-link-lifecycle` |
| [ALR-098](../product/07-alerting.md#alr-098--board-variables-are-bound-or-fanned-out-on-request) | T16-034 | `itest:rule-variables-bind-fanout`; `itest:rule-query-exec` (`TestRuleFanOutEquality`, `TestRuleFanOutAllNewValue`, `TestRuleLiteralAll`); `unit:plan-parity` (rule vars cases) |
| [ALR-099](../product/07-alerting.md#alr-099--new-rule-from-queries-with-no-board) | §5.3 spec without links, the paused create; §5.1 rule preview; §4.5 backtest; §4.17 the editor's backtest (#627) | `e2e:standalone-rule-editor`; `itest:rule-preview`; `itest:rule-create-idempotency` (`TestRuleCreatePaused`, `TestRuleCreatePausedKey`); unit `RuleEditorBacktest.test.tsx`, `useRuleBacktest.test.tsx` |
| [ALR-100](../product/07-alerting.md#alr-100--condition-builder) | §5.3 `RuleCondition` → §4.1 kinds; SLO burn objective and window pairs | `itest:rule-conditions`; `e2e:standalone-rule-editor`; `unit:rule-spec-links` (`slo-burn.json`) |
| [ALR-101](../product/07-alerting.md#alr-101--pin-a-rule-to-boards-and-detach-it) | §4.17 Table 4.17b; §5.3 `…/links`; T16-030; the editor's pin through the route, to an existing or a new panel (#627) | `itest:rule-link-lifecycle`; `e2e:standalone-rule-editor`; unit `PinDialog.test.tsx`, `links/pin.test.ts` |
| [VIZ-059](../product/05-visualisation-catalogue.md#viz-059--threshold-drag-shares-the-alert-gesture) | §4.17 the backtest chart's value handle, shared by the alert drawer, promotion, drag-to-create and the rule editor (#673, #627) | `e2e:alert-drawer-backtest`; `e2e:standalone-rule-editor`; `bench:backtest-drag` |
| [ALR-102](../product/07-alerting.md#alr-102--rule-list-search-and-link-filters) | §5.3 list with `link` facets, the team, folder, kind and severity filters and the filter options route (#529); [T11](T11-postgres-schema.md) §4.6 `alert_rule_links`; the list's state, counts, last evaluation and `state` filter (#576 part A) | `itest:rule-list-filters`; `bench:inp-rooms` (Rules room) |
| [ALR-103](../product/07-alerting.md#alr-103--rules-as-code-one-format-for-both) | §5.3 export and import; [T11](T11-postgres-schema.md) §4.9, T11-019 | `unit:rule-yaml-canonical`; `itest:rule-yaml-roundtrip` |
| [ALR-104](../product/07-alerting.md#alr-104--permissions-to-create-edit-and-link-rules) | §8 T16-036, T16-023 | `itest:rule-link-rbac` |
| [ALR-105](../product/07-alerting.md#alr-105--the-alert-history) | §4.7 T16-043 alert events, §5.1 `GET /alerting/events` (#792) | `itest:alert-events`; `bench:alert-events`; `e2e:alert-history`; `e2e:alert-event`; `e2e:alert-share`; `e2e:alert-chart-link` |
| [AI-001](../product/06-ai-copilot.md#ai-001--rca-triggers) | §4.6 one `incident.created` per incident triggers auto-RCA (co-satisfies with [T15](T15-ai-rca-engine.md) §4.2); §4.6.2 the writer: the grouper's OnCommit and the sweep run [T15](T15-ai-rca-engine.md) stage 1 per new incident and on new evidence (#706) | `e2e:one-rca-per-incident`; `itest:rca-stage1` (#706) |
| [AI-039](../product/06-ai-copilot.md#ai-039--incident-grouping) | §4.6 incident grouping; §4.6.1 the store and fold as built (#678); §4.6.2 origins, merges, roles and the topology seam as built (#693 part 1); §4.15 the incident rows as built (#695 part 1) | `e2e:one-page-per-incident`; `itest:incident-grouping`, `prop:incident-fold-batching` (#678); `itest:incident-feed`, `itest:incident-api` (#695); `itest:incident-grouping`'s `TestIncidentStoryboardGrouping` (the storyboard through the seams, #693) |
| [IA-018](../product/02-information-architecture.md#ia-018--context-relevant-alert-count) | §4.15 `context_firing_count` (Context entity set + dependencies) | `e2e:context-alert-count` |
| [ENT-002](../product/11-enterprise.md#ent-002--service-accounts) | §4.13 ack by service-account token audited as the SA | `itest:sa-token-ack` |
| [ENT-017](../product/11-enterprise.md#ent-017--append-only-audit-log) | §4.13, §4.15 every ack, silence and callback action audited | `itest:audit-alert-actions` |
| [ENT-029](../product/11-enterprise.md#ent-029--high-availability) | §4.2 one fenced leader lease ([ADR-0073](../adr/0073-leader-elected-alert-evaluation.md)), takeover ≤ 20 s, T16-006, T16-037; §4.8 idempotent outbox and nflog, T16-013, T16-038, T16-040 ([ADR-0076](../adr/0076-notification-episodes-and-lineages.md)) | `chaos:leader-kill` (no missed interval; one outbox and one transition row per firing); `itest:alert-ha-failover`; `itest:alerting-pulsusdb-yield`; `itest:dispatch-webhook`; `itest:lease-fencing`; `chaos:pg-failover`; `chaos:leader-paging` |
| [PRF-041](../product/09-performance-contract.md#prf-041--push-handler-wall-time) | §4.10 PWA push payload pre-rendered as a binary envelope | `bench:push-handler` (with T20 (draft)) |
| [SCN-006](../product/13-core-flow-storyboard.md#scn-006--one-incident-not-14-alerts) | §4.6 grouping before routing; §4.6.2 the origin term and merges behind their seams (#693); §4.8.1 one group per incident | `e2e:storyboard-f0` (INC-2041 with 14 alerts at 12:23:00, production-wired; #720); `e2e:one-page-per-incident`; `itest:incident-grouping`'s `TestIncidentStoryboardGrouping` (seam acceptance, #693 part 1); `itest:rca-stage1`'s `TestStage1Storyboard` (real stage-1 results on a fixture graph, #706) |
| [SCN-007](../product/13-core-flow-storyboard.md#scn-007--the-page-answers-how-bad-where-what-changed) | §4.8 page deadline, §4.11 default template | `e2e:storyboard-f0` (page ≤ 15 s after first firing) |
| [SCN-011](../product/13-core-flow-storyboard.md#scn-011--sam-acks) | §4.15 ack fan-out | `e2e:ack-propagation` |

## 4. Design

### 4.1 Rule model

```rust
pub struct Rule {
    id: RuleId, version: u32, tenant: TenantId, owner_team: TeamId,
    kind: RuleKind, interval: Dur,            // default 1m, minimum 30s
    pending_for: Dur, keep_firing_for: Dur,
    severity: Severity, labels: Labels, annotations: Templates,
    nodata_alert: bool, error: StatePolicy,  // Alert | Ignore | KeepLast | Ok
    notify: bool,                             // false: component of a composite, never pages on its own
    damping: bool,                            // ALR-008
    route_hint: Option<RouteHint>,            // e.g. "owner of origin entity"
}
pub enum RuleKind {
    Threshold { expr: QueryExpr, cond: Condition },                    // PromQL | LogQL | TraceQL-metrics
    SloBurn   { slo: SloId, policy: BurnPolicy },                      // generated, see below
    EntityTemplate { selector: EntitySelector, expr: ExprTemplate, cond: Condition, overrides: Vec<Override> },
    Anomaly   { entity_selector: EntitySelector, signal: HealthSignal, min_score: f32, impact_weighted: bool },
    Absence   { target: AbsenceTarget, max_age: Dur },                 // entity signal or pipeline lag
    Journey   { journey: JourneyId, min_success: f64, window: Dur },
    Composite { expr: BoolExpr<RuleRef> },                             // AND/OR/NOT over other rules' states
}
```

- **SLO burn rate** (#684). An SLO burn rule reads one **error ratio** (bad ÷ total per tick, its
  `condition.ref`) and carries its policy **inline**: an `objective` in per cent and 1 to 4 window
  pairs (`long`, `short`, `factor`), the Google SRE Workbook's multiwindow multi-burn-rate pattern
  (Page: 14.4× over 1 h **and** 5 min, 6× over 6 h **and** 30 min; Ticket: 3× over 1 d and 2 h, 1×
  over 3 d and 6 h). A pair holds when both its windows burn the budget (100 − objective) faster
  than its factor; the rule holds when any pair does. **The core windows the per-tick series**
  (T16-041): the evaluator and the backtest both feed `BurnScores` the ratio on the rule's tick grid
  and step the **burn score** (the best pair's burn ÷ factor, above 1 exactly while a pair holds);
  history `value` and `$value` are the score. The evaluator does not run one instant query per
  window: its query source keeps a per-rule, scope-keyed buffer of the longest window (≤ 10 000
  ticks), read cold once, then re-reads the last max(2 ticks, 5 min) each tick and the whole window
  every 15 min (lateness), within a per-process memory budget, read slots and per-rule caps
  (series, labels, samples, body). SLO objects (an SLO catalogue with `good/total` queries) are
  later: they will generate these policies, and `sloRef` stays refused until then. The rule is
  preselected from an entity with an SLO once SLO objects exist.
  - *Optional acceleration (with SLO objects):* if an operator enables `slo.use_pulsusdb_ruler`
    **and** the tenant's PulsusDB ruler is enabled, Dash may also install the ratios as recording
    rules through the Rules API and read the recorded series. Correctness never depends on it: when
    the recorded series is absent or older than 2 intervals, the evaluator reads the ratio directly
    (T16-008). Off by default.

#### T16-041 — Burn windows are computed in the core
**MUST** — An SLO burn condition MUST be decided by the alert core from the rule's per-tick ratio
series, in exact integers, identically in the Go and TS cores and independently of where the series
starts: a finite ratio is clamped to [0, 1] and read as q = round(x × 10⁹) (half away from zero);
NaN and ±Inf are no data and add nothing to a window; a window of w ticks ending at i sums the q
and counts the finite samples of [max(0, i − w + 1), i] from exact prefix sums; a pair holds when
sum × 100 > round(factor × 1000) × budgetQ × count in both its windows, budgetQ = 10⁸ −
round(objective × 10⁶); a tick holds when any pair does. The burn score is the best pair's
min(long burn, short burn) ÷ factor, at least 1 + 2⁻⁵² when the tick holds and at most 1 when it
does not, so `score > 1` alone decides the state. Validation MUST refuse a factor with
round(factor × 1000) × budgetQ ≥ 10¹¹ (a ratio of 1 could not pass it) and a long window over
10 000 ticks, which keep every comparison below 2⁵³. A tick without a finite ratio at its own
time is no data for its instance.

- **Entity-relative templates** compile, where possible, into **one vectorised query** grouped by
  the entity's identifying label (`sum by (job) (rate(http_server_errors[5m])) / sum by (job)(…) >
  0.02` with `job=~` restricted to the selector's entities from [T12](T12-entity-catalogue.md) `selector_for`). Each
  resulting series maps back to an `EntityId`, which becomes the `entity_id` label. Per-entity
  overrides become a join against a threshold vector. New entities matching the selector are
  covered on the next `catalogue.diff`, with no rule change (ALR-002).
- **Anomaly** rules are thresholds over the `pulsus_anomaly_score` virtual series (Postgres
  `anomaly_scores`, [T11](T11-postgres-schema.md) §4.13.3), resolved by the planner and never sent
  to PulsusDB, optionally weighted by impact. Severity by deviation × impact maps to SEV levels.
- **Absence**: `absent_over_time` per entity selector, or [T12](T12-entity-catalogue.md) freshness (`last_seen`) for
  entities without a natural metric; pipeline lag from collector metrics.
- **Journey**: generated from the journey definition as a TraceQL-metrics ratio over the entry spans
  (`… | rate()` success over total) on the TraceQL metrics instant route.
- **Composite**: evaluated after its children in the same tick. Children's instance states are
  read from the shared state cache (§4.3), at most one interval stale.

#### T16-029 — Composite components do not page
**MUST** — A rule with `notify: false` MUST be evaluated and shown in every view, and MUST NOT
produce a notification on any route; it MAY still contribute to its composite and to incident
grouping. Switching `notify` off retires the rule's open lineages (a `reset` row, no resolve);
switched back on while firing, the rule starts with a fresh `first`. The change is observed through
`alert_rules.notify_revision`, which a trigger bumps for every writer
([ADR-0076](../adr/0076-notification-episodes-and-lineages.md) §6). In a group shared by several
rules (a routed organisation, [ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md)
§5) no lineage is retired: each sent member records its rule's revision, and the fresh `first`
after an off-and-on applies to that rule's members only, in the group's lineage.

#### T16-008 — No dependency on the PulsusDB ruler or ingest
**MUST** — Every rule kind MUST evaluate and notify with the PulsusDB ruler disabled and with
PulsusDB ingest rejecting writes from Dash. Evaluation reads PulsusDB through the query APIs and
Dash's Postgres only.

### 4.2 Scheduling, leader and HA

[ADR-0073](../adr/0073-leader-elected-alert-evaluation.md) (v1.5): one fenced **alerting leader**
evaluates every rule; every other candidate is a hot standby. Sharding is a later scale-out on the
same lease (§4.2.1).

```
 candidates (role `evaluator`, or `all`)         Postgres
   ├─ standby: compiled rule set warm,  ── poll 2 s / LISTEN ──►  job_leases('alerting/leader')
   │           clock offset measured                               holder, fencing, expires_at (TTL 15 s)
   └─ leader:  ticks → fenced tx ───────── guard FOR SHARE ───►  alert_instances, alert_transitions,
               dispatcher, grouper, timers                         alert_events (idem_key), nflog, delivery_jobs
 every `notifier` replica: delivery workers ── claim SKIP LOCKED ─► delivery_jobs (claim_token)
 every replica: pipeline watchdog, lease-free ── row lock SKIP LOCKED ─► pipeline_notify_state (ADR-0078)
```

The protocol (acquire, renew, release, guard statements, parameters, local deadline,
liveness-gated renewal, yield on a PulsusDB partition, SIGTERM handover, single replica, status
and metrics) is ADR-0073 §2 to §11; it is not repeated here.

*Liveness and the evaluator's queue (#737, [ADR-0084](../adr/0084-leader-liveness-is-scheduler-progress.md),
amending ADR-0073 §2):* the scheduler's progress is the evaluator's: a mark per fenced commit of a
chunk that moved an ordinary rule's mark, and one per Work or Step that confirms idle (term
loaded; no commit failed and nothing superseded in it; every ordinary due tick queued or held by
this term's guard, none an interval old; no ordinary rule's last commit failed). A heartbeat
commit, another step's return, a superseded or cancelled job, a failed commit or pause read are
not progress. No mark for 10 s withholds the renewal; the term ends ≤ 22 s after the last mark.
`leader.Sequence` returns `ErrNoProgress` joined with the other steps' errors when any step made
none. The leader's pass is `Work, grouper, Step, dispatcher, Step, heartbeat, Step, sweep`: `Step`
is a pass without the frontier's publish (drain, commit, reloads, dispatch, idle), so marks stay
under about 8 s apart. Heartbeat ticks never count as progress and leave the commit path: Work
and Step hand them to a per-term heartbeat writer without blocking (T16-018's capacity below). The evaluator queues up to 32 × workers ticks per term (2,048 at 64), oldest
first; the workers run them between passes (1,280 ticks/s at 64 workers and 50 ms queries, against
33 needed at §7's 2,000 rules per minute). A job carries its term's token; a queued tick whose interval
has passed when a worker takes it, or after its pause read, is **superseded**: dropped unqueried,
its rule's next dispatch runs the newest tick and records the dropped one in its missed range
(`notRun`, T16-037). The running guard is keyed by (token, rule), so an old term's call that never
returns never keeps a rule from the successor (the abandoned count and the wedge rule stay
process-wide). A query goroutine calls the source only through its term's **call gate**; dropping
a term cancels its context first, closes the gate and clears the term's guard entries: a later
old-term call gets a cancelled context, old results are discarded by the token check, and the
guard's `FOR SHARE` lock serialises any write against the takeover.

*PulsusDB-partition yield (#593), clarifying ADR-0073 §8:* an **answer** is HTTP response headers
of any status, counted at their receipt (a call cancelled or failing after its headers still
answered); a sent call without headers is a no response. The process's health window is 60 s: it
is partitioned when no answer arrived for 60 s and at least one call in the window got none. Every
candidate probes, for the process lifetime, every binding of kind `pulsusdb` of every organisation
with a rule: one `runtimeinfo` call per binding, each in its own slot at phase + k·15 s (the phase
drawn once), timeout 5 s, in the binding's reserved alerting probe slot (capacity 1, `runtimeinfo`
only; rule queries never take it, probes never take a rule slot, T16-010). The **scale bound is
1,500 bindings per process**; above it the probes still run, with a log and the gauge
`dash_alerting_probe_over_capacity` 1. Each heartbeat writes the latest probe answer as
`members.stats.pulsusdb.okAtMs` in Postgres time (not while candidacy is refused). A peer is a
member with a heartbeat ≤ 15 s old, not wedged, and an `okAtMs` ≤ 30 s old; the freshest is the
**successor**. The leader's watcher yields only when partitioned with a peer, at most once per
5 min; the lease accepts it only if the health generation is unchanged (no headers since the
check), then ends the term (`yielded`) and hands the lease to the successor in one statement with
its `NOTIFY` (`job_leases.successor`, `handoff_until` = now + TTL, T11 §4.6). Until
`handoff_until` only the successor may acquire: the `job_leases_handoff_bar` trigger skips every
other acquiring update, so every binary obeys it (a previous release's acquire reads as not
acquired, without an error), and a barred candidate is told `handoff_until` as the expiry, so it
retries when the handoff lapses. A successor that dies before acquiring costs one TTL. The yielder
makes no acquire attempt for 2·TTL, so it never races that reopening; a failed yield statement is
not followed by a release by holder (the lease expires within one TTL). A single replica, or a
standby whose own answer is stale, never receives a yield.

#### T16-006 — Evaluate only under the fenced leader lease
**MUST** — A process MUST evaluate rules, dispatch notifications, group incidents and run
escalation timers only while it holds `job_leases('alerting/leader')`. Every instance upsert,
transition row, outbox row, `nflog` row and delivery-job insert MUST be made in a transaction whose
first statement is the guard of ADR-0073 §2 (holder, token and expiry checked, the lease row locked
`FOR SHARE`); a guard that finds no row MUST roll the transaction back and the process MUST stop
leading. The heartbeat's events, `heartbeat_state`, its jobs and the deployment heartbeat's point and
`deployment_heartbeat` row (#645) are leader writes too. The token MUST increment only on acquisition. A crashed leader MUST be replaced within
ttl + poll + state load (≤ 20 s at the default 15 s TTL), which is less than the 30 s minimum
interval.

That is what prevents a paused or partitioned old leader from double-notifying: Postgres
serialises the lease row, and the share lock makes a takeover wait for writes in flight.

#### T16-037 — Late and missed ticks
**MUST** — Ticks MUST be scheduled in Postgres time (the offset from a prompt `clock_timestamp()` sample taken
with every renewal and poll, ADR-0073 §7). On every scheduler pass, and first after acquisition, the evaluator MUST evaluate only the
newest due tick of a rule, at its scheduled timestamp; a tick started more than 10 s after its time
MUST be counted **late**, and every older due tick MUST be recorded as **missed** in
`rule_eval_stats` with its timestamp and MUST NOT be evaluated (no backfill).

*Clarification (#569):* missed ticks are recorded as ranges on the tick grid (first, last, count),
from which every missed timestamp is derived (`first + i·interval`, `i < count`); a range is never
truncated. Each range carries why the ticks were missed: `notRun`, or `queryRunning` when the
rule's previous query had not returned (§4.2, query deadline).

**Ticks.** Each rule evaluates at `t = ⌊now/interval⌋·interval + offset(rule)`, where `offset` is
a stable hash of the rule id within the interval (spreads load, keeps timestamps aligned and
reproducible). Queries go through [T07](T07-scene-query-planner.md) with the budget class
`alerting` (above interactive: its own per-binding lane, never shed).

*v1 query source (#570).* Each tick plans the condition ref with the panels' planners and sends it
as an instant query at the tick: PromQL to `POST /api/v1/query`, LogQL to `GET /api/logs/v1/query`
(`time` in ns, `limit` 1000, `direction` backward). An `expression` ref is expanded in the BFF by
the client's T07 §4.14 v1 rule before planning. A change condition also queries `t − over` with the
same text; `Past` is the value of the same label set there, else unknown. `$__range` and its
variants are refused (`query.no_window`): an instant query has no window. The source only reads
(T16-008).

**Query deadline (#569).** A rule's queries run with the deadline min(interval, 30 s,
`alerting.evaluator.query_timeout`); expiry is a rule-level query error (Error after two, per
policy), and the evaluation worker moves on. A rule whose previous call has not returned is not
dispatched: its ticks are missed with reason `queryRunning`, and no other rule waits for it.
`QuerySource` implementations MUST honour cancellation. If more than 4 × workers calls past their
deadline have not returned, process-wide, the process abdicates: it releases the lease by holder,
refuses candidacy for its lifetime (`members.stats.querySourceWedged`), keeps serving the API, and a
standby leads (ADR-0073 §8).

#### T16-010 — Alerting queries have top priority
**MUST** — Evaluation queries MUST use the planner budget class `alerting`, which is never shed
before interactive or AI classes; backtests use the interactive class `backtest` and MUST NOT
consume the `alerting` budget.

Evaluation queries are planned by `prom.Plan`
([ADR-0021](../adr/0021-query-planning-is-server-side.md)) with the rule's stored `vars` and `rate`
and a planning step:
- A rule created from a panel stores the panel's raw query, its inputs and the panel's planning
  step (`plan_step_ms`), not its planned text. The evaluator plans with `plan_step_ms`, not with the
  rule's evaluation interval.
- A query's data interval (`scrapeMs`, 15 s to 1 d, #888, [ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)) is the
  `S` of its rate window, as the panel's `scrape_ms`; absent, `S` is 15 s. An expression
  without one takes the largest of the queries it names, through expressions too; its own comes first. The planner
  decides it, so the tick, the preview and the backtest agree whatever wrote the rule.
- The planning step sets the rate window and the macros (`$__interval`, `$__rate_interval`). The
  evaluation interval only sets how often the rule runs.
- A rule written by hand, with no stored step, plans with its evaluation interval as the step.

*Notes (#570).* `rate` absent or `auto` rates a bare counter as a panel does, `off` does not, and any
other value is refused (`rule.rate.invalid`). When the plan depends on metric types and they cannot
be read, the tick is an error; a rule is never planned without them (a panel degrades instead). A
truncated answer, two series with one label set, a matrix, string or streams result, and skipped
native-histogram samples are tick errors, never a partial or empty answer. The alerting class is
a separate per-binding lane of `pulsusdb.alerting_concurrency` slots (default 32) whose calls wait
for a slot until their deadline, with a retry budget of its own (T06 §4.10).

Test: `unit:plan-parity` holds a panel-to-rule case: panel step 15 s, rule interval 60 s; the
evaluator's planned text is byte-identical to the panel's.

#### T16-011 — Missed evaluations are recorded and alerted
**MUST** — A tick that cannot start within one interval MUST be recorded as a **missed
evaluation** in `rule_eval_stats` (with its scheduled timestamp), and `alert_rules.last_eval_at`
MUST be updated on every completed tick. A **pipeline watchdog** MUST run on every serving replica
every 30 s, lease-free, on the Postgres clock, one replica at a time per organisation (its
`pipeline_notify_state` row locked `FOR UPDATE SKIP LOCKED`, [ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md)).
It MUST raise `rule_not_evaluating` to the organisation's fallback contact point (T16-017) for any
live, unpaused rule whose reference time (the newest of `last_eval_at`, its first version's
creation, its last resume and its last restore) is more than **2 intervals** old, so a rule that stops evaluating for
any reason (stuck query, no leader) pages within 3 intervals. Ten or more lagging rules, half of
four or more live rules, or no leader collapse into one `evaluation_stalled`. The same watchdog
raises `no_leader` (the bootstrap organisation, leader gap above 30 s), `outbox_stalled` (oldest
pending event visible more than 60 s ago) and `dispatch_stalled` (a capable progress stamp of the
current leader's term older than 120 s); detection and enqueue bounds are those of ADR-0078.

*Rules that can't be evaluated (#888).* Every serving process keeps the rule cache, leading or not, and at each
refresh sets `dash_alerting_rules_skipped{reason}` to the number of live rules it leaves out, for each reason:
`decode`, `schema_too_new`, `unsupported`, `invalid`, `unknown_binding`. So a server that can't evaluate a rule,
such as one of the previous release after the next spec version, shows it before it leads. Alert on the maximum
over the servers.

*Clarification (#577):* the `alerting/watchdog` lease row stays seeded and unused. The leader gap
is 0 while the lease is held, else `now − job_leases.vacant_since` (stamped by a graceful release
and, once per vacancy, by the first watchdog pass that sees an expired lease), always finite.

**Singleton work.** The incident grouper, escalation timers and silence expiry nudges run on the
alerting leader under its token (T16-006). The pipeline watchdog runs on every replica (above); the
hygiene report and retention run under their own `job_leases` leases on the `worker` role
([T06](T06-bff-architecture.md) primitive).

#### T16-039 — The leader is visible
**MUST** — `GET /api/dash/v1/alerting/status` (`x-permission: alert.rule.read`) MUST answer from
Postgres on every replica with: `mode` (`leader` or `sharded`), `shards`, the leader (instance id,
name, version, `since`, token, `leaseExpiresAt`) or `null`, the live members (instance id, name,
roles, version, `heartbeatAt`, `isLeader`), `postgres.synchronousStandby` (T19-019), the
answering replica's clock offset, and the requesting organisation's evaluation (rules, paused,
never evaluated, instances, last evaluation, age of the least recently evaluated rule, evaluations,
errors, late and missed since the previous whole hour), outbox and delivery backlog (pending and
oldest age) and per-contact-point delivery health, read under row-level security in one read-only
snapshot (no organisation sees another's counts), and its `pipeline` health (#577): the
watchdog's last visit (`lastPassAt`), the leader gap (`leaderGapMs`), the fallback contact point
(`uid`, `usable`) or `null`, why meta-alerts are `blocked` (`no_fallback`, `no_destination`) or
`null`, and the pipeline alerts (firing, then resolved in the last 24 h, at most 100) with what each
lane's receiver holds; and (#645) `pipeline.heartbeat` (`null` without a heartbeat contact point, else
its uid, `usable`, the last routed tick, the last enqueue, the next send and `blocked`:
`no_destination`, `stale` or `null`) and `pipeline.deploymentHeartbeat` (the bootstrap
organisation's `deployment_heartbeat` row as the leader wrote it, with the live managed point;
`null` without one or in another organisation; never the answering replica's configuration). Tick lag p99 is the metric
`dash_alerting_tick_lag_seconds`. Every process MUST export the metrics of ADR-0073 §11 on the
admin port. Leadership MUST NOT affect `/readyz`.

#### 4.2.1 Sharding later

With `alerting.evaluator.shards = n > 1` (a power of two ≤ 256), evaluation moves to leases
`alerting/eval/<k>` owned by rendezvous hashing over live candidates, rule shard `alert_rules.shard
mod n`, one token per shard on that shard's writes; the leader keeps dispatch, grouping and timers.
The switch criteria are ADR-0073 §12 (tick lag p99 > 10 s for 3 days at 8 vCPU, more than §7's 2,000
rules or 50,000 instances, or a SaaS cell's blast radius). `evaluator_members`, `rule_shard_leases` and
`dispatch_leases` of v1.4 are not built until then.

### 4.3 Instance state, storage and recovery

```rust
pub struct Instance {
    rule: RuleId, fp: Fingerprint,            // xxh3-64 of sorted label set (incl. entity_id)
    state: State, state_since: Ts, active_at: Option<Ts>, fired_at: Option<Ts>, resolved_at: Option<Ts>,
    last_eval: Ts, last_value: f64, labels: Labels, annotations: Rendered,
    flags: Flags,                             // Acked | Silenced | InMaintenance | Flapping | Stale
    flaps: RingBuf<Ts, 16>, ack: Option<Ack>, silenced_by: SmallVec<[SilenceId; 1]>,
    incident: Option<IncidentId>, fence: u64,
}
```

**Instance identity and retention (#569).** An instance is identified by its series labels
(`labels_hash` = xxh3 of the sorted series label set); the rule's labels are stored with it but are
not part of the identity. The rule-level instance of an error or no-series answer (the placeholder)
has its own domain-separated key (SHA-256 of `"placeholder\0"` and the rule id) and the flag
`is_placeholder`, so a series without labels is never the placeholder. An instance absent from the
answers is deleted only after 15 min fully idle (Normal, no flags, data not in error, no absence
or error count, nothing held by damping); the delete removes Normal rows only, which are never
effectively acked, so a stale ack bit does not pin a row (#640). An absence rule's absent
instances are kept, so its duration is reached.

**Acks belong to an episode (#640).** An episode is one run of an instance in one state: every
write that changes `state`, by any writer and whatever tick time it computed, increments
`alert_instances.episode` (a trigger, [T11](T11-postgres-schema.md) §4.6). An ack stores the
episode it was written in (`acked_episode`) and is effective only while the bit is set, the
episodes are equal and the instance is Firing, NoData or Error; reads, ack answers and feed rows
show `acked`, `ackedBy` and `ackedAt` only then. A new episode (a re-fire, Firing → Error, a
resolve) is not acked and may be acked again; its stale bit stays until the next ack, unack or
delete.

**Carries, row timers and replay hours (#666).** The state at a past time (§4.15) reads each
instance's opening row, its newest evaluator transition or carry at or before `t`, within
`[t − 48 h, t]` only. The leader keeps that row and the episode's latest ack evidence in the window:

- Every History row carries `state_since`, `fired_at` and `resolved_at` as the same tick upserts
  them, so it holds the instance's timers at its own tick.
- Each instance tracks `history_version` (the rule version of its last History row or carry) and
  `carry_since` (its last state change or carry; a flag row does not move it), on its row; a restore
  reads both, `NULL` as 0 and no time (a row of the previous release).
- A live (non-Normal) instance gets one **carry** in a tick: `rule` when `history_version` differs
  from the rule's version and the tick wrote no History row for it (a new version, a relabel
  among them, or a restored row of the previous release); else `interval` at its checkpoint tick
  (§4.6) 24 h or more after `carry_since`, or at any tick 24 h 5 min or more after it (missed
  checkpoint ticks never hold a carry back). A carry is the instance as the tick upserts it, with the
  head's severity, its id SHA-256(`"c1"` ‖ org ‖ rule ‖ labels_hash ‖ tick) as a UUIDv8; it sets
  `carry_since` and `history_version` and the instance is upserted. It is not a transition: it has
  no outbox event and no T16-007 duty, and no list of transitions shows it.
- The tick transaction writes `UpsertInstances`, the transitions, then `InsertCarries`, which
  copies `acked_by` and `acked_at` from the instance row the upsert locked while the ack is
  effective; an ack in flight waits for the tick, so its own human row is newer than the carry.
- Each commit records the hours of its moved marks once a term per organisation in
  `alert_replay_hours`, and the organisation's first in `alert_replay_coverage`
  ([T11](T11-postgres-schema.md) §4.6, §4.13.7).

A carry is due 24 h after the last and follows within 21 h + 1 h of hour rounding + the 5 min
checkpoint spread + one interval. So, when the window has no run over 21 h without a replay hour and
each readable rule was evaluated with no such run, every interval live at `t` has its opening row in
the window and an earlier episode a carry in it. A rule evaluated less often than every ~21 h is
always refused (`ruleGap`).

#### T16-007 — Transitions are durable before they notify
**MUST** — Every state transition and flag change MUST be persisted **synchronously in one
transaction** that upserts `alert_instances`, inserts the `alert_transitions` row and inserts the
`alert_events` outbox row, all fenced (T16-006). The outbox row MUST carry the idempotency key of
[ADR-0073](../adr/0073-leader-elected-alert-evaluation.md) §4 (rule, label set, from, to and tick
time) and be inserted `ON CONFLICT DO NOTHING`, so a retried or re-run tick adds no second event.
Nothing is notified for a transition that is not committed. Value and last-eval fields are
checkpointed every 5 minutes.

On acquisition the leader loads all instances, per org in one streaming read, restores `Pending`
timers from `active_at` (Prometheus's `for`-state restoration semantics), and applies T16-037
immediately. Notifications are not repeated on restore because the dispatcher's `nflog` (§4.8)
shows what was already sent, and its groups and episodes are durable
([ADR-0076](../adr/0076-notification-episodes-and-lineages.md)): a new leader resumes them. Human ack and unack write only the ack columns of `alert_instances`
and their own event row, unfenced, from any API replica; the leader's upserts never write those
columns. One organisation-bound transaction (`statement_timeout` 2 s, `lock_timeout` 1 s) locks
the instance row (`FOR NO KEY UPDATE`; it waits for a tick in flight, 503 past 1 s), writes the
ack columns, a human flag transition ([T11](T11-postgres-schema.md) §4.13.1), a `flag` event
(fencing NULL, the v1 body with `actor` and `ack`, visible at once), the next ack seq and its log
row, and an audit event (#640). Against a tick, the first to lock commits first; the leader's
upsert keeps bit 0, so both persist. Lock order: the instance row, then the seq row, which the
leader never takes. After a Postgres PITR, the leader first reconciles each instance with its latest
`alert_transitions` row (same database, same snapshot; [T11](T11-postgres-schema.md) §4.12) and then
re-evaluates; a transition that the restored database does not contain is re-derived on the next
tick.

### 4.4 State machine

States as [07](../product/07-alerting.md) Table 3.2.

| State | Glyph | API name |
|---|---|---|
| Normal | ○ | `normal` |
| Pending | ◔ | `pending` |
| Firing | ● | `firing` |
| Firing·Acked | ● ✓ | `firing` + flag `acked` |
| Firing·Silenced | ● 🔇 | `firing` + flag `silenced` |
| Resolved | ✓ | `resolved` |
| NoData | ⊘ | `nodata` |
| Error | ✖ | `error` |
| Paused | ⏸ | `paused` |
| In maintenance | 🛠 | flag `maintenance`; never set, and removed with the last parts of ADR-0098 |

```
 per tick, per instance:
   result = Value(v) | NoSeries | QueryError(e)
   NoSeries   → T16-003: nothing until the data is gone for pending_for and 3 ticks; then NoData if the rule tells of it,
                else Pending → Normal, and Firing → Normal after 60 min, unseen; Error after Firing as Firing
   QueryError → apply rule.error   (Alert → Error after 2 consecutive errors, the first not evaluated;
                                    Ignore → tick not evaluated; KeepLast → last state + Stale flag;
                                    Ok → condition false; these from the first error)
   cond(v) true : Normal→Pending(active_at=t), or →Firing when pending_for = 0
                  · Pending→Firing if t−active_at ≥ pending_for · Resolved→Pending (or →Firing)
                  · Error, NoData or Paused → Firing at once if the alert fired before (T16-003)
   cond(v) false: Pending→Normal · Firing→ (false for keep_firing_for ? Resolved : Firing)
   Resolved → Normal after 15 min unless re-triggered
   flags: Acked (user), Flapping (below); Silenced and InMaintenance are never set (ADR-0098: silences are the dispatcher's)
   data status: ok | noData | error, from every result whatever the policy
```

Clarifications of the machine above (#567; the Go core is
[`internal/alertcore`](../../docs/server/alert-core.md)):

1. Policy *OK* means the condition is false, so a Firing instance still passes keep-firing and
   Resolved, not straight to Normal.
2. *Ignore*, *keep last* and *OK* act from the first failed evaluation; only *alert* waits for the
   second (T16-003).
3. An absent `error` in the rule spec is *alert*; an absent `noData` is `ignore`: missing data is not told of.
4. Damping acts while the instance is flapping and until a held change has been flushed. It holds
   every outbox event of the instance, flag changes included, and emits one net event, from the
   last notified state, flags and data status to the current ones, on the first evaluation that
   agrees with the previous one (T16-004).
5. A `for` of 0 is one Normal → Firing transition, never Normal → Pending → Firing.
6. *Ignore* means the tick is not evaluated: no state change, and the `for`, keep-firing and
   Resolved-hold clocks freeze. *Keep last* keeps the state as it is, so Resolved stays Resolved
   (stale) until a real evaluation.
7. Acked is rendered from the ack columns the API owns (T16-007), not by the state machine.
8. Every instance carries a data status (ok, noData, error), set from each result whatever the
   policy. An error is recorded like a flag, missing data only as the state NoData. Its health is Unknown while data is missing or failing, in
   every state including Firing, unless it fails under the error policy *OK* (T16-003, the §4.15 feed).
9. A tick that is not evaluated freezes only the lifecycle timers; flags and the data status still
   update, and the flapping window still moves.

#### T16-001 — One state machine
**MUST** — The state machine MUST be specified once (this section) and implemented without I/O in Go
(`internal/alertcore`: live evaluator, backtest service) and in TS (`client/src/alerts/core/`: UI
backtest simulation). Both MUST pass one committed transition corpus (`wire/fixtures/alert-core/`)
with identical transitions, so a backtest shows exactly what the live evaluator would have done.

#### T16-002 — Lifecycle transitions
**MUST** — `internal/alertcore` and its TS twin MUST implement the transitions of [07](../product/07-alerting.md)
Table 3.2, with Prometheus-compatible semantics for `for` and `keep_firing_for` and a 15-minute hold
of Resolved before Normal. Every API response, template context (`.Status`, `.State`) and feed row
MUST use the Table 3.2 names and glyphs above.

#### T16-003 — NoData and Error are states, never healthy
**MUST** — A rule MUST tell of missing data only when its `noData` is `alert`; absent, it is `ignore`. Data is **gone for x** when at least 3
evaluations in a row found none and x has passed since the first; evaluations that never ran don't count, and a failed one starts the count again.

- **`alert`:** an instance MUST enter NoData once its data is gone for `for`, and not before, and leave it when data returns.
- **`ignore`:** missing data MUST NOT be recorded: no transition, no outbox event, no incident. An instance in NoData (the rule was changed) MUST leave it at the next tick.
- **Pending** keeps its clock through a gap and is given up once the data is gone for `for`.
- **Firing** under `ignore` MUST stay as it is until the data is gone for the larger of 60 min and `for`, and then go to Normal *unseen*. No other transition goes from Firing to Normal, and the history
  shows it as its own end (T16-043).
- A single failed evaluation between those without data is left out of the count, with its time; the second in a row starts it again.

**An alert that fired is over only when an evaluation saw it fine** (owner, 2027-01-01): a value that doesn't meet the condition, or a failed evaluation under the error policy *OK*. A value that says nothing of the condition (NaN, a `change` whose older value is unknown, or that has
no size) MUST count as an evaluation without data for such an alert, and for no other instance. Where the
query certainly counts log lines (T27-002), and the rule isn't `noData: alert`, an evaluation that found no sample MUST count as the value 0 for such an alert, and for no other instance; a failed one never. Until then

- it MUST go on through Error, NoData and a pause: an Error without data after it is held as Firing is, and when the condition holds again the alert is Firing at once, with its activation of before;
  after a pause it is what it was before, NoData and Error included, until an evaluation says otherwise;
- no transition that leaves it MUST be told as a recovery: the record and the event have `unseen` (`firing`, or `nodata` for an open NoData whose rule no longer tells of it), also when damping
  held them back, and the value that sees it fine later is told too;
- nothing that it opened outside MUST be closed by itself. Its episodes keep that they ended unseen (`notify_alerts.unseen`), and the lineage stays open: it is used again when the alert fires, so the
  incident or ticket is the same one, and resolved when it is seen fine. After 7 days with nothing else in the group both are forgotten here, and a person closes what is open. Until
  then the list of rules and the rule's page MUST say what is open, where, and since when the data is gone. Deleting the rule or
  switching its notifications off closes it as it does for an alert that fires (§4.8).

An open NoData of a rule that no longer tells of missing data ends at the next evaluation without a message; a group left empty closes its lineage (§4.8).

Error MUST have the per-rule policies *alert*, *ignore*, *keep last* or *OK*, and under *alert*
MUST be entered after 2 consecutive failed evaluations. Neither missing data nor an error MUST map to
Normal or healthy unless the error policy is *OK*; a rule whose last evaluation found no data MUST show as NoData in place of Pending, Resolved or Normal
in lists and on boards, unless its kind is `absence` (a count of log lines without a line, of a rule that doesn't tell of missing data: as No lines in the list and on its page); in the feed (§4.15) they MUST map to health Unknown,
and *keep last* MUST set the `stale` flag so views can show "(stale)".

#### T16-004 — Flapping
**MUST** — An instance with **6 or more state transitions in the last 60 minutes** MUST get the
`flapping` flag (shown as ⇅), cleared when the count drops below 6. With `damping` on, the
evaluator MUST hold the instance's outbox events until **two consecutive evaluations agree** on its
state, then emit only the net transition. Flag changes are history rows, so flap counts feed rule
history and the noise report.

#### T16-005 — Severity maps to health
**MUST** — `Severity::health()` MUST map SEV1 → Failing, SEV2 → Degraded, SEV3 → Degraded,
SEV4 → Watch ([07](../product/07-alerting.md) Table 3.3), and an entity's alert health MUST be the
worst over its firing instances.

### 4.5 Backtest

The authoring UI needs live numbers while the threshold is dragged (ALR-011).

1. **Fetch once.** The BFF evaluates the rule's expression **without the condition** as range
   queries over the backtest window (default 7 days; 1 and 30 beside it) with `step = rule.interval`.
   The window is split into chunks of one length (§4.5.1, #814), at most three at a time, and
   streamed as Arrow. 30 days is the least exact window, so it is chosen, never the default. Entity-relative
   templates fetch the vectorised form (all instances in one series set, capped at 500 instances for
   interactive backtest, noted in coverage).
2. **Simulate in the browser.** The TS state machine (T16-001) runs over the series
   for any threshold, `for` and `keep_firing_for` in < 16 ms per change (43k steps × 500 series is ≈
   20M comparisons, vectorised). Dragging the threshold needs no round trip. *Within one frame*
   (#673, ALR-011): on the reference lab's machine (b) a clean workload paints every change's result
   as current within one frame of the frame its handle drew it in, none skipped; latest-wins
   skipping happens only on noisy workloads (every crossing chatters), whose time to current is
   report-only; a result of another value only ever shows as updating (`bench:backtest-drag`).
3. **Match incidents.** The BFF sends past incidents for the rule's entities (Postgres
   `incidents`: entity set, start, end). A simulated firing interval matches an incident if it
   overlaps `[incident.start − 30 min, incident.end]`. Outputs: would-have-fired count, matched
   incidents (recall, e.g. "2/2"), unmatched firings, **median lead time** (incident start − first
   firing), and **est. pages/month** after simulating routing: `group_by` and incident grouping
   collapse firings that the same route would have sent as one page.
4. **Preview notification**: one backtested firing is rendered through the real template engine
   (§4.11) and chart renderer (§4.12), for every integration the rule routes to (ALR-013).

**No stable top-k (#543).** The evaluator and the backtest send no `rank`
([T07](T07-scene-query-planner.md) T07-032): a `topk` or `bottomk` evaluates per step, as PromQL
and the rule's own evaluation do, so a chart-bound rule (ALR-095) backtests what it will page on,
even when its panel draws a set ranked over the window.

An SLO burn rule backtests its ratio ref with a **lead**: the ticks before the window that fill its
longest window, at most 10 000 ticks, fetched once per data key on a ladder of 1 h, 6 h, 1 d, 3 d
and 7 d (capped at 10 000 ticks, else the longest window exactly) and kept while it covers the
windows, so editing a factor or a window the lead covers re-simulates with **no fetch**; the core
scores the whole fetched series (T16-041) and simulates the window's scores. Anomaly backtests over
its score series; composite backtest simulates children first. **Before/after** (ALR-046): two rule versions are simulated over
the same fetched series and shown side by side; the hygiene fixes (§4.16) use the same path.

#### 4.5.1 As built (#578)

**Per-chunk route.** The server does not join chunks: `POST …/alerting/backtest` answers one chunk,
`[from, to]`, with the draft's condition ref planned as a tick (`PlanWith`, as the preview) and
read as a range query on the rule's grid, DSF or the range JSON body, at most 500 series (the
501st ends the stream, truncated, warning `backtest.series_cap`). A server-side join was rejected:
about 173 MB at 500 × 43 201 ticks, and DSF carries one grid per message. The grid is the
evaluator's: the first tick at or after `from` and the last at or before `to` with
t ≡ offset (mod interval), at most 10 000 points (`rule.backtest.chunkTooLong`), where offset is the
saved rule's `OffsetOf(id, interval)` (ADR-0073 §6) when the body names `ruleUid` and 0 for a draft,
so a draft's grid can shift once saved. A chunk with no tick answers 200 `{"ticks":0}` with
`X-Pulsus-Ticks: 0` whatever the Accept, reading nothing. `pastMs` reads the same grid shifted back
by `pastMs`, which matches the evaluator's instant query at t − over for a change condition. The
reads, the metric types read and their retries run as `PriorityBacktest`: the interactive lane and
budget, never alerting (T16-010). Every refusal before the read makes no PulsusDB call; the route
needs `alert.rule.write` on the owner team.

**Client join.** The browser cuts the window by time into requests of one length (next paragraph),
so it never needs the offset; at most 3 in flight for the window, the past, the lead and the
comparison together; at most 50 000 ticks per window. A request is sent again once: a 429 after
min(Retry-After, 5 s), one over 10 s (given up in the browser, or 504 at the same deadline, which
PulsusDB gets as its `timeout`) at once. The second failure fails the backtest; Retry asks only for
what is missing. After the last chunk, and never over a part of the window, it joins by series key in first-seen order (at most 500) on one index
`(t − startMs) / interval`, `startMs` the first non-empty chunk's start; a zero-tick chunk is a no-op,
and all zero-tick is no data. A change condition fetches the same chunks with `pastMs = over`.

**One level (#814, [ADR-0087](../adr/0087-range-requests-of-one-length-per-step.md)).** PulsusDB picks
the rollup level by a request's length, while the evaluator's instant queries read raw samples.
Averaged data hides firings and adds them: a 12 min block above the line is 12 equal ticks at 1 min,
which always satisfies `for: 5m`. A request keeps 6 h of ticks for a window up to 7 d and 23 h above
(5, 29 and 32 requests for 1, 7 and 30 d at 1 min), both 60 s blocks by the documented defaults. It
has at least 12 min of points after them, dropped because its end cuts a block; where fewer than two
ticks fit it asks for one tick, which is raw. Requests are laid from the window's start and the
newest reaches past its end, so a series that ended before the window takes no place among the 500;
a series is joined at its first value in the window. The past and
the lead use their window's length. Firings over 24 h, 1 min, `for: 5m`, on the dev PulsusDB:

| Query, threshold | Raw (3 h requests) | 6 h (1 d, 7 d) | 23 h (30 d) | 166.7 h (before) |
|---|---|---|---|---|
| Memory gauge, p90 | 1 | 1 | 1 | 8 |
| Memory gauge, p95 | 0 | 0 | 0 | 6 |
| `max(rate(x[5m]))`, p90 | 2 | 2 | 40 | 24 |
| `max(rate(x[5m]))`, p95 | 2 | 2 | 21 | 36 |

The answer doesn't name its level, so the backtest says when it may be wrong: always over 7 d; up to
7 d when one more read of 50 min (raw by the defaults, after the data) has another value at a tick.
That read is not sent again and never fails the backtest. It can miss a difference in older data.

**Context.** `POST …/alerting/backtest/context` routes each series' labels, merged with the rule's
labels (the rule's win) and given `severity` unless set, `alertname` = title and
`alertstate`/`pulsus_state` = firing, through the routed policy version (`RouteSets`, one snapshot
transaction under RLS; version 0: one group `rule` with the built-in root's timings); the client
sends its series in order, then `{}` for the placeholder. The history comes from a tenant-scoped
`core.IncidentSource` (implementations read only `rc.Org`'s rows) queried with the distinct
`entity_id` values over `[from − 30 min, to]`, at most 1 000: `{available: false}` until incident
grouping exists (§4.6, #678); no entity, `{available: true, incidents: []}` with no read.
*#678:* the source is the `incidents` of §4.6.1, read in one snapshot transaction under RLS: the
incidents with a member whose `entity_key` is one of the entities, overlapping `[from − 30 min, to]`
(both ends inclusive; an open incident has no end), in start order, at most 1 000 (`truncated`
beyond); each `{id, startMs = opened_at, endMs = resolved_at or null, entities}` with its members'
distinct entities sorted. It answers `{available: false}` while the grouper is marked failed and for
a window starting before its `gap_until` (§4.6.1, history there may be incomplete). History starts
when grouping started (the retained outbox is grouped at the first visit); a window before that is
`available: true`. The entities are first filtered to the caller's data scope, the one the
backtest's data read uses (only the full tenant covers an `entity_id` label until T10), silently:
an out-of-scope entity answers as one with no incidents, and an incident lists only in-scope
entities.

**Tick inputs** mirror the evaluator's tick: with no series present and no instance yet, the
placeholder is created with noSeries; with none present every instance gets noSeries; otherwise
each present series its value (its instance created at its first presence), each known absent
series noSeries and the placeholder a NaN value. `past` is the past read's value, unknown when NaN.
Silences and maintenance are false.

**Event-driven simulation.** An instance is stepped on tick i only when i is an event: its first
presence and every presence change, every absent tick, every present tick whose condition differs
from the previous present tick's, the first tick at or after `activeAt + for` (while Pending),
`keepFiringSince + keepFiringFor` (while Firing), `resolvedAt + 15 min` (while Resolved),
`absentSince + over`, and, while 6 or more flaps are in the window, the expiry (+ 60 min) of the
flap that brings the count below 6 (the flag cannot change otherwise), and the next tick while
outbox damping holds (notified ≠ current). Before the step,
`lastEval` is set to t(i − 1): outside the events a step would only move `lastEval`. Edges come from
64-tick blocks: a block with every point present whose minimum and maximum lie on one side of the
condition costs one comparison; others are scanned. A change condition uses its difference (the
core's arithmetic) and a mask that is false where the past is unknown or 0 in percent mode, built
per operator and mode. The work is O(blocks + events); `prop:backtest-sim-equivalence` holds it
equal to stepping every tick.

**Figures.** `fired` and markers are the history records entering Firing; spans are each instance's
[enter Firing, leave Firing), clipped to the window. An incident (open: ending at the window's
end) is matched when a span overlaps [start − 30 min, end] and the span's instance has no
`entity_id` or one of the incident's entities (its labels the rule's over its series', the
placeholder's the rule's, as the context route reads them); matched and incidents are null when the history is
unavailable, 0 / 0 with no incidents. Unmatched firings are the spans matching no incident (all when
unavailable). The median lead time is over matched incidents of start − the first matching span's
start (the mean of the middle two for an even count). Pages per month = pages × 30 d / window,
rounded to 0.1, 0 when the rule does not notify. Until the context answers, the figures that need
it (pages, matched, incidents, lead time) are unknown, never 0, and the backtest's state says so. Pages are counted per group from the outbox records
of its members (series s's groups, the placeholder's last); a member is active while its last
outbox state is firing, nodata or error. A group opens when its active set becomes non-empty and
flushes after its wait, then every interval; a flush pages when the active set changed or the
repeat interval has passed since the last page, and closes the group when nobody is active; flushes
after the window's end are not counted.

**Approximations.** A NaN sample is a gap; idle instances are never deleted; no silences,
maintenance or incident grouping act on the pages; a draft's epoch grid can shift on save. Anomaly
and composite backtests are not built (the TS core answers `unsupported`).

**Sharded simulation (#673).** At or below 500 000 samples (series × ticks) the main thread runs
the simulation. Above it a pool of min(4, series, max(1, ⌊cores / 2⌋)) application workers
(`spawnAppWorker('backtest')`, ADR-0042) each holds a contiguous range of the series (shard 0 also
the placeholder, stepped on the OR of every shard's presence), prepared once; the joined data is
shared through SharedArrayBuffers on a cross-origin-isolated page, else copied to each worker (the
memory twice). Each run posts the rules (`draft`, or `step:<i>` per promote row) to every shard,
which answers its spans, markers and outbox records; the main thread merges them (spans and markers
concatenated, the outbox merged by time and shard) into figures equal to one whole simulation's
(`unit:shard parity`). Runs are latest-wins: while one is in flight only the newest request waits;
each result carries the rule key it was computed for, so the UI shows another value's figures only
as updating. A shard reuses a series' records when only a threshold bound moved and no block of the
series straddles the moved interval; any other change re-steps everything. A worker that fails or
cannot start puts the backtest in error (no silent main-thread fallback, T03-026). The chart's
points are decimated per shard (each finite run's minimum and maximum per bucket of
⌈n / 2 000⌉ ticks, a NaN point at each NaN run, so no line joins across missing data).

**SLO burn lead (#684 part 2).** A burn draft reads its lead as one more query beside the window's
chunks, over [from − lead, from − 1] (chunks of the window's length: at most 10 000 ticks, outside the window's 50 000),
keyed by the window's data key and the lead. The lead per data key only grows: the key's first lead
is read at once, a longer one after the windows have been unchanged for 400 ms, and a shorter need
keeps the lead held. The lead is joined in front of the window (a series only the lead answers is
dropped; one the lead lacks has NaN there). Until the lead covers the longest window (not read
yet, failed or too short) the backtest has no rule ("Running the backtest…" while it is read): it never simulates a burn rule over less history than the evaluator's buffer holds. Each
shard scores a burn rule's series once per policy (objective and windows) into one reused score
buffer per series and prepares the window's scores; every other rule reads the window prepared
once. The figures and the chart read the window only; shard 0's placeholder steps on the OR of
every shard's finite values for burn scores (an infinite ratio scores no data).

### 4.6 Incident grouping

Alerts are grouped into **incidents** before routing, so one page per incident (AI-039, SCN-006).

```
 on instance → Firing (or Pending with severity ≥ SEV2, for early grouping):
   e = entity of instance (entity_id label, else resolved via T12)
   candidates = open incidents with last_activity ≥ now − 15 min
   for c in candidates:
     topo = min hops(e, c.entities) over dependency ∪ runs-on (T12), within 3
     time = onset(e) ∈ [c.start − 10 min, c.last_onset + 10 min]   (start = min onset; §4.6.1)
     origin = T15 stage-1 top candidate of c explains e (e ∈ explained set)
     score = 0.5·[origin] + 0.3·exp(−topo) + 0.2·[time]
   join the best candidate with score ≥ 0.45; else open a new incident
 after T15 stage 1 for an incident (≤ 5 s): merge incidents that share the same top origin unit
```

Union-find over incidents makes merges cheap. Incident severity = max of its alerts; probable origin
and the causal sentence come from T15 (draft). Each alert in an incident carries a **role**:
`origin` (its entity is the stage-1 top origin), `victim` (downstream of the origin within the
incident), or `none`; the feed (§4.15) and the Segments, Topology and City views use it. Incident
records live in Postgres (`INC-n` numbering, [T11](T11-postgres-schema.md) §4.5) and are created on
the evaluator's `alert_events` stream by the **grouper**, which runs per tenant on the alerting
leader under its token (T16-006), because grouping needs a tenant-wide view. `incident.created` triggers exactly one
auto-RCA per incident (T15 (draft)).

#### T16-012 — Human merges and splits are sticky
**MUST** — A human merge or split (List `M`/`U`, API) MUST set `incident_alerts.sticky`, and the
grouper MUST NOT move a sticky alert, merge a human-split incident back, or split a human-merged
one.

#### 4.6.1 As built (#678)

The grouper (`internal/alerting/incidents`) is a leader step after the evaluator and before the
dispatcher, with or without delivery (T16-006). It stores incidents (T11 §4.5), feeds the backtest
(§4.5.1), since #694 routing by incident (§4.8.1), and since #695 the incident API and the feed's
incident rows (§4.15); since #693 part 1 the origin term, merges, roles and the topology seam behind
their seams (§4.6.2), and since #703 part 1 owner-of-origin routing behind its seam (§4.8.2); human
merge and split are not built.

**Score as built.** `origin` holds when the candidate's origin explains the alert's entity, and
`hops` is the organisation's topology seam (§4.6.2); with no origin result written yet (T15 stage 1,
#693 part 2) and no graph wired (#693 part 3), `origin` is false and `hops` answers 0 for the same
entity and "no path" otherwise. The time term is `at ∈ [start − 10 min, last onset + 10 min]`
with start the earliest and last onset the latest member onset, so onsets **chain** (was
|Δonset| ≤ 10 min against one onset). So an alert joins only an incident on its own `entity_id`
whose onsets chain within 10 min; with no `entity_id` it scores at most 0.2 and opens its own. One
hop scores at most 0.3·e⁻¹ + 0.2 ≈ 0.31 < 0.45, so the T12 graph alone changes no decision. Ties go
to the earlier start, then the lower number.

**Events.** An alert enters on `firing`, or `pending` at SEV1 or SEV2; it leaves on `normal`,
`resolved` or `paused`; other states and human events (`actor` set) are ignored. An Enter of an
active member moves its last Enter; one at or before the member's last leave in an incident only
moves that incident's start; one after it re-enters the latest such incident that is open, or
resolved within 15 min and not by a human (reopened); otherwise the score decides. A Leave after the member's last
Enter ends it, and the incident resolves at its latest member leave when none is active; an older
Leave is ignored. Severity never lowers. Numbers come from `org_sequences` in state order (`INC-n`).

**Watermark and late events.** Per organisation the grouper keeps an outbox cursor and a
watermark. Events after the watermark are held (`incident_grouper_pending`); the watermark moves
to newest − L after a full read of 1 000, else to now − L (L = 2 min, lease clock), and the held
events at or before it fold in (time, Cut < Delete < Leave < Analysis < Enter, rule, hash,
incident, id) order, so the
result is independent of arrival order and batch splits within L (`prop:incident-fold-batching`).
An event at or before the committed watermark is **late**: folded on its own, first; it may join or
open an open incident but never touches a resolved one, and only the open incidents decide it (a
late Enter inside a closed interval of a resolved incident is decided afresh), so the result does
not depend on which resolved incidents the visit's other events loaded.

**The frontier and the floor (#694, [ADR-0080](../adr/0080-incident-groups-wait-for-the-grouper.md)).**
At the end of each pass the evaluator publishes, for its term and per organisation, a frontier F:
the earliest of the pass time and, over the organisation's rules but the heartbeat, the tick of a
job dispatched or uncommitted, the due tick, and the newest grid tick of a rule not yet loaded,
floored to the microsecond; F is exclusive (an event at exactly F may be in flight). An event is
settled when it is at or before the watermark w or strictly before the frontier f; a fresh settled
event is late. After a read that was not full, f2 = max(f, F) for the visit's own term (else f); the
held events and the deletions settled under (w2, f2) fold, and f2 is persisted
(`incident_grouper_state.frontier`). The evaluator never dispatches a tick below its
organisation's floor, the highest frontier it published in the term or read from the grouper's row
(at its term load and at a rule's reload): a due tick below it runs at ⌈floor⌉ms instead (off the
grid, so the next one realigns; the skipped grid ticks are missed, `notRun`), so rules created,
resumed, rescheduled, restored or reloaded after a publish never write behind a used frontier.
Organisations the evaluator wrote in its last pass are visited first and skip the idle rule. With
no tick in flight an event folds in the pass that commits it; a tick in flight holds F for at most
the query timeout; with nothing published (a term starting) the watermark applies. L is
unchanged. A deletion committed after the visit's read but timed before f2 folds on a later visit.

**Stamps and the instance mapping (#694).** Every folded Enter stamps its state transition
(`alert_transitions.incident_id`, at the event's time) with the incident it touched (an active
update, a closed interval, a re-entry, a join, a new incident); a Leave that ends a member stamps it
with the incident it left; an ignored Leave, a Cut and a Delete stamp nothing; a stamp is written
once. After the fold each changed member's `alert_instances.incident_id` is the incident it is
active in, else null where it still names the one it left. A recovery's Fresh Enter stamps nothing
(no transition at the episode start is rewritten) and maps the instance to its new incident in the
recovery's transaction; the dispatcher places unstamped episodes by the membership covering their
start (§4.8.1).

**Human resolve (#695).** A resolve through the API (§5.1) ends every active member at t, then
resolves the incident at t with `resolved_by`. Such an incident is never re-entered: its members
left at the resolve, a Leave of one is ignored, and a later Enter joins or opens another. A
database guard (T11 §4.5, migration 34) enforces it against any writer: an update of a
human-resolved incident keeps its status, `resolved_at` and `resolved_by`, and its members are
never inserted or changed. The resolve takes the grouper's state row `FOR SHARE` before the
incident, so it waits for a visit in flight and a later visit waits for it. **A reopen clears the
incident's ack** (`acked_at`, `acked_by`; also a leave and re-entry folded in one visit), and the
incident is unowned from the re-entry. An incident ack or resolve changes no group key (§4.8.1) and
sends nothing.

**Deletions** are read from `alert_rules.deleted_at`: Enters at or after a rule's deletion D are
dropped, and once the watermark reaches D every active member of the rule leaves at D, also on a
visit with no events.

**One fenced transaction** per organisation visit holds the state row `FOR UPDATE`, the fold, the
held events, the numbers, the cursor and the watermark; a deposed leader writes nothing.

**Capacity (#737).** Without a topology the fold scores only indexed candidates: the open
incidents with a member on the Enter's entity or an origin explaining it (an Enter without an
entity has none and opens its own incident), and the merge set reads only the incidents with the
result's unit; a graph's hops scans every open incident but scores only those whose origin or time
term holds. The result is the scan's (`TestFoldIndexedEqualsScan`). Each organisation visit runs in
its own goroutine under its 2 s deadline, and the pass waits for it at most 2.1 s: one that
overruns is left behind (`dash_alerting_incident_grouper_failed_total{reason="overrun"}`, one
`alerting_incident_grouper_overrun` log), its organisation's batch halved, and passes skip that
organisation until the visit returns; it never commits late (its context ends before COMMIT), and a
late outcome is applied only when it committed under the current token. The visit batch adapts per
organisation: it starts and is capped at 1,000, halves (not below 16) on a deadline or a statement
timeout, and doubles after three commits in a row; it bounds the outbox read and the origin
results, and a full read is one of a whole batch. A visit takes its new incidents' numbers in one
statement, in state order (T11 §4.5). Loading the open incidents is still O(open incidents) per
visit.

**Prune and recovery.** The dispatcher's outbox prune keeps every consumed transition event above
the grouper's cursor (none pruned before the first visit). One older than 14 days (the 7-day keep
plus 7 days) marks the grouper failed (`failed_at`) and is pruned. The next visit recovers with a
clean cut: open incidents end at `failed_at`; every live alert (firing, or pending at SEV1 or SEV2)
enters afresh at its current episode's start, grouping only with the other fresh ones; nothing
before is replayed (held events deleted, cursor to the highest outbox id, watermark now − L);
`gap_until` = the recovery time; `failed_at` cleared. `failed_at` and `gap_until` are both Postgres
time read in their own transaction, never a replica's clock. The history is unavailable while
failed and for windows starting before `gap_until` (§4.5.1).

**A previous release's prune.** A schema-28 binary prunes after 7 days without the cursor. Every
visit writes `updated_at` (empty and idle ones included), so at the start of every visit a last
visit more than 6 days old (Postgres time) means this release's grouper did not run for as long as
such a prune needs: whatever `cursor_at` and the event times say, the grouper marks itself failed at
the Postgres time and runs the same recovery (conservative and time-independent).

#### 4.6.2 As built (#693 part 1): origins, merges, roles and topology hops

The grouper's side of the origin term, merges and roles, behind two seams
([ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md)): stage-1 **origin
results** reach the fold as timed events, and a per-organisation **topology** answers the hops. T15
stage 1 writes the results (#706, the writer below), and the T12 graph implements the topology
(#693 part 3, production wiring #720). One hop alone scores 0.31 < 0.45, so nothing changes a
production decision before stage 1 writes an origin; the production-wired replay with
`e2e:storyboard-f0` is #720.

**Origin results.** T15 writes `incident_origin_results` (T11 §4.5) on the alerting leader (#706): incident,
unit (1 to 200 characters), origin entity (optional, ≤ 256), explained entities (≤ 500, each 1 to
256; `ValidateOrigin` sorts and deduplicates them). Each visit reads ≤ 1 000 results in id order
and stamps a result never read before, once, at `StampAt = max(created_at, w + 1 µs, f)` over the
**committed** watermark and frontier: a fresh stamp is unsettled under them, so a result is never
late. It joins the held events as an **Analysis** event at that time (Cut < Delete < Leave <
Analysis < Enter, then incident) and folds once #694's frontier passes it (about one evaluator
pass), else within L; a held result never moves a full read's watermark. A folded result is
deleted in its visit; an invalid one is deleted and counted (`decode`); the recovery deletes them
all; an organisation with result rows held, or whose read was full (1 000), is not idle. Results are events, not "the analysis as of
now", so merges are batch-independent (`prop:incident-fold-batching`).

**Fold rules.**

| Event / case | Effect |
|---|---|
| Analysis for c, c not loaded, not open, or merged | ignored |
| Analysis for open c | c's origin (`origin_unit`, `origin_entity_key`, `origin_explained`, `origin_at`) is the result's, roles of c recomputed; the **merge set** E is c and every other open incident whose origin has the same unit, **then** less every incident with a sticky member or human-resolved. If c was removed or \|E\| < 2, no merge; else the earliest of E in state order (lowest number; new ones last) survives and every other one merges into it, in state order |
| Merge s → t at the result's time | each member of s combined into t's copy (or s's copy when t has none): either copy active → active, no `left_at`, the earlier join, the later last Enter; both inactive → the earlier join, the later last Enter, the later leave. Then s's active members end at the time. t: the earlier opening, the later onset and activity, the higher severity, the result's origin, roles. s: resolved at the time, `merged_into` t, activity ≥ the time; its own origin, title and ack stay (the guard freezes the ack from the merge on). Path compression: every incident merged into s names t (in memory for the loaded ones, `RepointMerged` for the rest), so `merged_into` is always one hop to an unmerged incident |
| Roles of c (after an Analysis, a merge, a join or a re-entry into c) | per member: `origin` when its entity is c's origin entity, `victim` when c's origin explains it, else `none` (also without an origin); a member row is written only when its role changes |
| Join score | `origin` = c has an origin, the alert has an entity and c's origin explains it, and (#706) the origin's episode is live and started at most an hour before the alert (the onset a stage-1 unit names; a unit without one has no age limit); `Score(origin, hops(e, entities(c)), within)`; ties as §4.6.1 |
| Candidates of a join, a re-entry and a closed interval | never a merged incident; a moved member re-enters its copy in the survivor |
| A later Analysis changes c's unit | roles recomputed; nobody leaves; merges with the new unit's holders; never splits |
| Late Enter | may join an open incident by origin; never a resolved or merged one |
| Human-resolved (#695) | resolved, so never merged, never a survivor, never re-entered |

**Writes, in order** (the visit's one fenced transaction): (1) every changed incident, one merged in
this fold with its merge cleared (a new one is its members' foreign key); (2) every changed member,
the moved ones included (the losers are not frozen yet, so the guard lets their leaves through);
(3) #695's ack clearing of reopened incidents, before any merge is set (an incident reopened and
merged in one fold loses its ack); (4) the incidents merged in this fold, resolved with
`merged_into` the final survivor, then `RepointMerged` per merge in fold order: from here the guard
(T11 §4.5) freezes them, their members and their ack (an ack or unack through the API answers 409
`alerts.incident.merged`); (5) #694's stamps (none from a merge) and the instance mapping, so a moved active member's `alert_instances.incident_id` names the survivor.

**Routing and human decisions.** A merge sends nothing and re-places no group: the groups placed for
the merged incident keep their keys (ADR-0077 §3, ADR-0080); an alert's later episode follows its
latest Enter stamp (the merged incident's group until it re-enters, then the survivor's); a new
alert joining the survivor uses the survivor's record. A human-resolved incident and one with a
sticky member are never merged or moved.

**Topology seam.** `Options.Topology` is `func(ctx, org) (Hops, error)`, asked once per visit that
folds; nil (as `serve` wires it) is `SameEntity`. `GraphHops(g)` over an `incidents.Graph`
(`Neighbours(e)`: entity keys one hop away, dependency ∪ runs-on, both directions) answers 0 on the
same entity, else a breadth-first search ≤ 3 hops; -1 beyond, for no entity, or past 10 000
visited entities. A topology error scores `SameEntity` for the visit, counts
`dash_alerting_incident_topology_unavailable_total` and logs a warning; the visit commits.

**As built (#707 part 1): the topology cache.** `TopologyCache` is the seam's implementation for
the leader; it is **not wired in `serve`** (`Options.Topology` stays nil) until its loader over the
T12 tables exists (#707 part 2: #720, after #383, #326, #335, #331). Part 2 sets
`Topology: cache.Topology` and runs `cache.Run` beside the grouper.

- *Snapshot.* A `GraphLoader` returns `GraphData` (edges between entity keys, aliases from a
  non-canonical `entity_id` to its canonical key, `AsOf`). `BuildSnapshot` makes an immutable CSR:
  keys interned in byte order, both directions, self-loops, empty keys and duplicates dropped,
  sorted neighbours; `ErrGraphTooLarge` over 3 000 000 edges (checked first); `ctx.Err()` at the start of
  each phase, every 65 536 steps of each pass (rows over 65 536 entries radix sorted with checks in
  their passes) and before returning; only the key sort over strings cannot stop part-way (≈ 0.3 s
  for 1.3M keys), and `JobTimeout + Grace` abandonment bounds an overrun. `Snapshot.Hops()` equals `GraphHops` after canonicalising both
  sides: the **ball** of e is the first `MaxVisited` (10 000) keys `GraphHops`' search discovers
  (neighbours ascending), each within `MaxHops` (3); the answer is the least hop of the candidate's
  keys in it, else -1. Balls are memoised per visit up to 1 000 000 entries. An empty snapshot is
  exactly `SameEntity`.
- *Answers.* `Topology(ctx, org)` takes a mutex only, never reads and never waits on a load. No
  entry, no finished load, or only failed loads: `ErrTopologyLoad` (the entry is created and `Run`
  woken). Otherwise the answer (a snapshot, or `none` when the loader returned `ErrNoGraph`:
  `SameEntity`, not an outage) with `freshAt` = min(`AsOf`, the job's start) (`none`: the start);
  older than `Stale` (5 min) it is `ErrTopologyStale`. Only `ok` and `none` loads replace an
  answer, so a failing organisation expires to `SameEntity` plus the #693 metric; the graph is
  never wrong, only absent.
- *Scheduling.* `Run`: one dispatcher (every 1 s, on a wake and at every job's end) and at most
  `Workers` (4) jobs, one per organisation. A dispatch abandons the jobs started more than
  `JobTimeout` (20 s, load and build under one deadline) + `Grace` (5 s) ago, keeping the
  organisation **stuck** (never re-dispatched, even after an idle eviction) until the goroutine
  exits and discarding its result; drops the entries not asked for `Idle` (10 min); and starts the
  due organisations (no job, not stuck, never loaded or `Refresh` since the last **start**) in
  order of due time (never loaded: the first ask, fixed), ties in arrival order. A result returned past `JobTimeout` is an
  error and keeps the answer. EST-046's 60 s is the nominal **start** cadence, not a completion bound; a job
  longer than `Refresh` is followed at the next dispatch after it ends. On stop, `Run` waits at
  most `Grace` and closes: later results are discarded.
- *Capacity and bounds.* Σ healthy (load + build) + Σ failing (`JobTimeout + Grace` + 1 s tick)
  ≤ 0.8 × `Refresh` × `Workers` (192 worker-seconds). Tiers: **Standard**, ≤ 48 organisations (≤ 2
  timing out), ≤ 250 000 edges, load ≤ 2 s, build ≤ 1 s: queue wait ≤ 46.75 s, completion gap
  ≤ 111 s, worst age ≤ 171 s; **Large estate**, ≤ 8 organisations (≤ 1 timing out), ≤ 3M edges,
  load and build ≤ 8 s each: queue wait ≤ 30.5 s, gap ≤ 108 s, worst age ≤ 168 s. The gap is
  `Refresh` + Q + (Dmax − Dmin) + 1 s; the age adds Dmax and the 60 s `AsOf` lag the loader
  contract allows. Inside a tier a healthy organisation never expires (`Stale` 300 s); beyond one,
  answers expire and `refresh_lag_seconds` shows it.
- *Loader contract* ([T12](T12-entity-catalogue.md) §5.4): read only `org`; return within 1 s of
  ctx's cancellation or deadline; `AsOf` at most 60 s before the read, advancing on every
  completed refresh of the source.
- *Metrics and logs.* `dash_alerting_incident_topology_loads_total{result}` (`ok`, `none`,
  `error`, `too_large`, pre-created), `…_topology_edges` (edges held; a replaced or dropped
  snapshot subtracts its own), `…_topology_abandoned_total`, `…_topology_refresh_lag_seconds`
  (the oldest answer's age at each dispatch); `alerting_incident_topology_load_failed` (warn:
  `org`, `result`; never the loader's error text, T12-018).
- *Leader only* (T16-006): followers never ask, so they hold nothing; a former leader's entries
  drop after `Idle`. Old and new snapshots coexist during at most `Workers` jobs.
- Gates: `TestCache*` and `TestSnapshot*` (units, `TestCacheRefreshCadence` checks the tiers'
  bounds under a fake clock), `itest:incident-grouping`'s `TestGrouperTopologyCacheJoins` and
  `TestGrouperTopologyCacheUnavailable`, and `bench:incident-topology-estate` (T05 §7.1).

**Reads.** The incident lists (open, resolved, all; the feed's snapshot and rule notices) and the
backtest's history leave merged incidents out; the survivor spans the union. A merged incident's
detail answers with `mergedInto` (§4.15); the feed sends a held incident that merged a `remove`.

**Roll.** A schema-34 binary on schema 35 never reads the results (they wait); its upserts list
their columns, so roles and origins stay; its re-entry of a merged incident is dropped by the guard
(the residual as #695's: the alert is in no incident until its next Enter).

**The writer (#706, [ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md)).**
[T15](T15-ai-rca-engine.md) §4.2 stage 1 runs on the alerting leader. `Options.OnCommit(w, org,
incidents)` is called after each **committed** visit (never a fenced or failed one) with the pass's
writer and the incidents the visit changed that are open and not merged after it; `serve` wires it
to the stage-1 runner's queue, and the runner's sweep is the leader pass's last step. Each run writes
at most one result and its run record (`incident_origin_runs`, T11 §4.5) in the queuing term's
fenced transaction, after the grouper's state row `FOR SHARE`, so a run and a visit never
interleave.

| Case | Grouper |
|---|---|
| A result due to fold that carries an `onset` (not a clear) | Checked first, in the visit's transaction (state row `FOR UPDATE`): an active member on its entity, anywhere in the organisation, whose instance is pending or firing with `active_at = onset`; none: the result is deleted, `dash_alerting_incident_origin_obsolete_total` counts it, it never merges. `Fold` stays pure |
| A result without an `onset` (a test writer, #693) | Not checked |
| A **clear** (unit `''`, no entity, nothing explained; `ValidateOrigin` admits it) | The incident's origin is removed (`origin_*` null), its roles recomputed (all `none`); never merges; ignored on a merged incident |
| The evaluator changes the episode after the fold | The next touch or sweep writes a new result or a clear |
| A merged incident | The (validated) merge stands, its clear is ignored; the sweep reconciles the survivor's own origin |
| Recovery | Deletes the results and the run records in its transaction; the fresh incidents it opens are touched (OnCommit) and run |
| An open incident's origin whose episode ended, its clear not folded yet; or an origin episode older than an hour | Each visit that folds checks every loaded open origin with `OriginEpisodeLive` (to the millisecond its unit names); an ended one, or one more than an hour older than the alert, scores no origin term (code review r1 #1). Roles and merges are unchanged until the clear |

A schema-35 grouper on schema 36 deletes a clear as undecodable (`decode`) and folds a result
without the onset check; this release's next run writes the clear again (ADR-0082 decision B).

#### T16-042 — Merges keep the lowest number and never re-route
**MUST** — An automatic merge MUST keep the lowest-numbered incident of its merge set as the
survivor, MUST NOT re-place or re-page a notification group, and MUST NOT touch a human-resolved
incident or move a sticky member.

### 4.7 History in Postgres and virtual series

Per [ADR-0012](../adr/0012-derived-state-in-postgres.md) and [07](../product/07-alerting.md) §10,
**all alert history is in Postgres** and Dash writes none of it to PulsusDB.

#### T16-009 — History is Postgres-only
**MUST** — Transitions MUST be written to `alert_transitions` (T16-007) and every delivery attempt
and suppression decision to `notification_deliveries` ([T11](T11-postgres-schema.md) §4.13), under
the org's `alert_history` retention (default 13 months, dropped by partition). The alerting path
MUST NOT write transitions, notifications, `ALERTS` or `ALERTS_FOR_STATE` to PulsusDB by any
protocol (OTLP, remote write, Rules API).

**What is written where:**

| Event | Written to | By |
|---|---|---|
| State transition, flag change (silence, maintenance, flapping) | `alert_transitions` | Alerting leader, in the T16-007 transaction |
| Ack, unack | `alert_transitions` | The API replica that took the action (unfenced; ack columns only) |
| Delivery attempt, retry, failure | `notification_deliveries` (`attempt ≥ 1`) | Delivery worker, after each attempt |
| What a frozen notification carried, per alert, and the job's outcome | `notification_job_log`, `alert_notifications` | Delivery worker, in the transaction that freezes the body; the outcome kept by the `delivery_jobs` trigger (#576) |
| Suppression decision (muted, silenced, inhibited, coalesced) | `notification_deliveries` (`attempt = 0`) | Dispatcher |
| Evaluation health, late and missed ticks | `rule_eval_stats` (hourly) | Alerting leader |
| Carry of a live instance (rule version change, daily), the hours evaluated in | `alert_transition_carries`, `alert_replay_hours`, `alert_replay_coverage` (#666) | Alerting leader, in the tick transaction |
| Evaluator self-telemetry (latency, queue depth) | Self-telemetry only ([T19](T19-deployment.md) §4.10) | — |

**Membership at freeze, outcome by trigger (#576 part A).** When the delivery worker freezes a
notification job's body ([ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md)), the
same transaction writes the job's `notification_job_log` row and one `alert_notifications` row per
alert the body actually carries: the prefix of the integration's selected alerts kept by
`maxAlerts` and the body limit (the rest counted in `truncated`). Membership is never decided at
enqueue: a routed body's held and active alerts are members exactly when the body carried them. The
payload carries each alert's 24-byte key for this (`key`, never emitted by an integration). A test
job, a job never frozen and a job of an older dispatcher or worker write no rows. The log's
`outcome` (`retrying` while pending, then the job's final status), `attempts` and `finished_at`
follow the job through an invoker trigger on `delivery_jobs`, so any binary that retries, finishes
or prunes it keeps the log current ([T11](T11-postgres-schema.md) §4.13.6). The worker itself reads the
membership for one thing, which alerts a message calls new (#783, §4.11): for its wording, and for a
ticket's comment or successor (#757, §4.9), never to decide whether to send.

**Virtual series, not stored series.** `ALERTS` and `ALERTS_FOR_STATE` are **not written
anywhere**. The planner ([T07](T07-scene-query-planner.md)) resolves them, and the event streams,
against Postgres through `dash-store`'s `HistoryRepo`, computing step series from the interval rows
of [T11](T11-postgres-schema.md) §5.3 at the query step. They are never sent to PulsusDB. They can be
mixed with PulsusDB results in one scene, and PromQL functions over them (`rate()`,
`count_over_time()`, aggregations) run in the BFF; binary operations joining them with PulsusDB
series use the BFF join within its documented limits (T07).

**Label contract** (fixes the names left open in [07](../product/07-alerting.md)):

| Selector | Labels | Value |
|---|---|---|
| `ALERTS` | `alertname` (rule name), `alertstate` ∈ {`pending`, `firing`}, `severity` (`SEV1`…`SEV4`), `pulsus_rule_uid`, `pulsus_state` ∈ {`pending`, `firing`, `nodata`, `error`}, `entity_id` (if any), the rule's labels, the instance's labels | `1` at every step inside a Pending or Firing interval (NoData and Error count as `alertstate="firing"`, distinguished by `pulsus_state`) |
| `ALERTS_FOR_STATE` | As `ALERTS` without `alertstate` | `active_at` in Unix seconds, while Pending or Firing (Prometheus semantics) |
| `{source="pulsus-dash", kind="alert_transition"}` | Stream labels `source`, `kind`, `severity`, `pulsus_rule_uid`; structured fields `from`, `to`, `flags`, `value`, `threshold`, `entity_id`, `incident`, `actor`, `labels.*` | One line per `alert_transitions` row |
| `{source="pulsus-dash", kind="notification_attempt"}` | Stream labels `source`, `kind`, `integration`, `status`; fields `contact_point`, `route`, `attempt`, `code`, `latency_ms`, `incident`, `reason` | One line per `notification_deliveries` row |

Flags (acked, silenced, maintenance) are not labels on `ALERTS`, because they would split one alert
into several series; they are in the transition stream. An interval ends exactly at its closing
transition (no look-back extension), so `ALERTS` matches the transition table step for step.

**Prometheus-compatible read API** (ALR-086, SHOULD): `GET/POST
/api/dash/v1/prom/api/v1/{query,query_range,series,labels,label/<name>/values}` serves the same
virtual selectors (and `pulsus_anomaly_score`) for external tools such as third-party dashboards, authenticated by
API token and scoped like any query. A query that references a non-virtual metric is answered
`422` with "query PulsusDB directly".

#### T16-043 — Alert events
**MUST** — An **alert event** is one run of one instance in Firing, NoData or Error, read from
`alert_transitions` as stored: from the state row that enters the state to the instance's next state
row or a deletion of its rule, whichever is first. Firing → Error → Firing is three events, as an
acknowledgement belongs to one of them (T16-026). No table of events is kept.

- **Permission first.** The read filter (T16-036) is asked about every rule before any other read,
  and only readable rules are read or counted, so a rule that cannot be read changes no field of an
  answer, `searchedTo` included.
- **Identity.** An event is addressed by its rule, its opaque instance id and a time inside the run
  (`at`): its start when that is known, else the last millisecond before its end.
- **The end** names what followed. A firing event has recovered only with `resolved` (`resolved` in the
  filter); any other end is `interrupted`, `normal` too: its data was gone (T16-003).
- **Severity, value, threshold and version** are those of the start. **The ack** is the last human
  row whose `from_since` is the run's start, whatever its own time: a tick commits after its nominal
  time, so an ack can be written on a run after the run's end.
- **What is unknown is said:** the start of the kept history, whole hours without an evaluation
  (`alert_replay_hours`) and the start of their record, a scan that ended on its budget
  (`searchedTo`), and alerting that has stopped (`staleSince`: every readable, live, unpaused rule
  was last evaluated longer ago than the larger of 3 min and three of its intervals). One rule that
  is stuck beside healthy ones is counted (`overdue`: such rules among those asked for, last
  evaluated before the end of the range; a resume counts as an evaluation here).
- **By its address** an event is the run that holds `at`: by the last state row up to it; else, only
  inside the kept history, by the state before the next row; else by the instance's own row, when
  its run had begun by then. So a link that has expired never opens a later run of the instance.
  What isn't there, may not be read or belongs to another organisation is one same 404, and one same
  `history.event.outOfRetention` before the kept history.
- **Its messages** are those in its state that name a start inside it, and those that name an earlier
  one and were sent from its start until the next run in that state (a pause, or damping, carries
  one alert over several runs; the dispatcher's episode is not always one run). One sent as resolved
  counts only after this run's end, and not when it closes an earlier run that ended by itself. With
  damping one message can close several runs, which the rows can't tell apart. A run that nobody
  was told about lists none, and names the last delivered message of the run it goes on from, unless
  people were told since that that one was over. A message that is held, was never sent, or may have
  arrived says so beside its outcome, and the answer names the event it is for.
- **Its series** is what the version at its start queries, planned as the preview plans it.
- **An ack names its run** (`since`, T16-026): of another run, or of none, it is refused right after
  the row lock, before "already so".

### 4.8 Routing engine and dispatcher

Alertmanager-compatible model, extended with incident awareness:

```rust
pub struct Route {
    matchers: Vec<Matcher>,                    // =, !=, =~, !~ (Alertmanager syntax)
    receiver: Option<ContactPointId>, continue_: bool,
    group_by: GroupBy,                         // labels | "..." (all) | Incident (default)
    group_wait: Dur, group_interval: Dur, repeat_interval: Dur,   // defaults 10s / 5m / 4h for incident routes
    mute_time_intervals: Vec<TimeIntervalId>, active_time_intervals: Vec<TimeIntervalId>,
    owner_of_origin: bool,                     // resolve receiver from T12 ownership
    escalation: Option<EscalationChainId>, children: Vec<Route>,
}
```

- `group_by: Incident` is the default: the aggregation group key is the incident id, so 14 alerts
  produce one page (ALR-074). Imported Alertmanager trees keep their label `group_by`.
- **Page deadline.** `group_wait` defaults to **10 s for incident-grouped routes** (Alertmanager's
  default is 30 s). The first notification of a group waits for `rca.stage1.ready` from T15 (draft)
  if stage 1 is not already done, but **never later than first firing + 12 s**. Stage 1 normally
  completes in < 5 s, inside `group_wait`, so the hold rarely engages. With delivery p95 ≤ 2 s the
  page arrives within 15 s of the first firing (SCN-007). If stage 1 is late, the page goes without
  the origin and is updated in place when it arrives.
- **Inhibition rules** (source/target matchers + `equal`) as in Alertmanager; plus automatic
  inhibition of victims' pages within an incident when the route says "page origin only".
- **Owner of origin** (ALR-073): `owner_of_origin: true` resolves the receiver at dispatch time from
  the [T12](T12-entity-catalogue.md) owner team of the incident's origin entity (falling back to the alert's entity
  owner, then to the route's `receiver`), so an ownership change re-routes without editing the
  route.
- **Silences** (ALR-077, ALR-078, [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md)) are decided at the group's deadline, never by
  the evaluator. A silence has a scope (alerts, rules, folders, boards, conditions on labels, or everything; every part given must hold), a **required
  reason**, and a schedule: from now, planned, or repeating in a named time zone. The schedule is written out as windows of exact instants when
  it is saved. Planned work is such a silence; there is no maintenance object. A window that a person ended never starts again
  before its planned end; nothing is muted for more than 30 days without a break. As built so far: the tables (T11 §4.6), the matching, the
  schedules ([silences](../../docs/server/silences.md)), the decision ([dispatcher](../../docs/server/alert-dispatcher.md#silences)), the API (§5.1), the screens, and the rows of what was muted when (`silenced_alerts`): the leader writes them beside the decisions, no decision reads them, and they and the ended silences go with the alert history class.
  At a deadline the silences are read under a lock on the database's clock. A covered alert is carried as an inhibited one is (§4.8.3), and keeps a mark until a message
  tells it again (`unmuted`), on every kind of contact point: a ticket gets a comment, or a successor when it was closed there. Messages that only tell such alerts go after those of new
  alerts at the claim, the send log and the digests (T16-015). A group with a marked alert is looked at when the mute ends, or every 5 minutes, without moving its regular deadline. An alert that
  was held back and has moved to another group is told there first; only then does its old group tell its end. A silence MAY be created from a change ticket (ALR-079, SHOULD): the
  ServiceNow change request's CI and slot become scope and times.
  A Responder MAY silence anything (`alert.silence`), and change or end any silence. The API counts what a scope covers with the dispatcher's own matching: a **broad** one
  (everything, 25 rules, half of the enabled rules from 3 on, or 50 alerts now) is saved only with a confirmed number of rules that is not lower than the present one. A rule without a series, whose alerts may satisfy a condition once it fires, MUST be named as unsure, and
  counts as covered when each condition on a label that it doesn't set is an `isNot`; `is` and `startsWith` name what they cover and ask for no confirmation of it.
  No count MAY depend on a rule that the caller cannot read (T16-036); the answer says only that there may be others. A save takes the lock alone, for at most 2 s, and counts the messages on their way after it has committed. An end needs neither
  the secret store nor the redaction policy, nor that the silence can be read. A condition on a label with a value that masking changes is refused, so that no count tells what is masked;
  and so is a mask in place of a value, which is never stored as the value.
- **Quiet hours** (ALR-076) are weekly times on a route, part of the versioned policy; a muted notification is a
  decision row with `reason = 'quiet hours <name>'`, which the List shows as "Not sent: quiet hours".
- **Escalation chains** (ALR-075): ordered steps `{receiver, after: Dur, until_ack: bool}`; timers
  live in `escalation_timers` and are run by a singleton under lease; an ack cancels later steps.
  Customers with a paging product delegate escalation by routing to it with no Dash chain.

#### T16-025 — Imported timings are preserved
**MUST** — Routes imported from Alertmanager or other existing alerting systems MUST keep their `group_wait`,
`group_interval` and `repeat_interval`; the 10 s incident default applies only to routes created in
Dash. The routing editor shows the difference. The defaults (10 s / 5 min / 4 h) fill only the root's
unset timings; a set timing is kept exactly as written, at most 365 days
([ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) §4).

**Dispatcher on the leader** ([ADR-0073](../adr/0073-leader-elected-alert-evaluation.md) §3).
Grouping crosses rules, so the dispatcher runs on the alerting leader under its token. The
evaluator writes `alert_events` (outbox) in the transition transaction; the dispatcher runs after
the evaluator in every leader pass and folds them, in id order per org, into durable **episodes**
(one run of a fingerprint in one state, never overwritten), and decides each group's deadline W as
of W ([ADR-0076](../adr/0076-notification-episodes-and-lineages.md)). Groups, their deadlines and
the sent identities are rows, not process state, so a new leader resumes them and replays an
overdue group deadline by deadline. If dispatch outgrows the leader, it shards on
`hash(route, group_key)` under leases `alerting/dispatch/<k>` (ADR-0073 §12); `dispatch_leases` is
not built.

**The `GroupWait` contract (#601).** The evaluator stamps its new events `visible_at =
clock_timestamp()` as the last statement of the tick transaction before COMMIT; a group's first
deadline is `max(visible + group_wait, enabled_at)`, `visible = coalesce(visible_at, created_at)`,
`enabled_at` the organisation's first ingest. `group_wait` runs from the stamp: work before it
never shortens the wait, a stall between the stamp and COMMIT shortens it by the stall. Later
deadlines are `W + group_interval`, never clamped to now. A group empty at W restarts from its
earliest future episode's origin. A deadline is decided once the rule's events up to the cutoff
recorded at its first try are folded. A second outbox writer, the ack (#640), is consistent with
this: a human event is decision-neutral (activeness is state, which an
ack never changes), so the dispatcher consumes it without folding it, and a schema-22
dispatcher folds it with equal state, flags and labels (only the episode's event id moves); a
human event committing after a deadline whose cutoff is past its id changes no decision, and a
pending cut consumes it as usual. The cutoff and the cutover are unchanged.

**The interim default route (#601).** At policy version 0 (no policy saved): one route,
`default`, to the organisation's default contact point; one group per rule
(`default:{rule="<uuid>"}`); timings 10 s / 5 min / 4 h; NoData and Error episodes are notified as
their own identities.

**Routing (#575, [ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md)).** Each
organisation has one versioned policy tree (the API's JSON; `notification_policies`). A group is a
(receiver reference, group labels) pair, key `r1|<ref>|{labels}`: the matched node's inherited
contact point uid or `@default`, and its `groupBy` labels (`["..."]` all, `[]` none). An episode
is placed, one copy per group with the routes placing it (`route_ids`), when it opens and at a
switch only. A save writes a version; the leader assigns a boundary B and E_B, finishes the work
before them under the routed version, and switches in one fenced transaction (or drops B when a
deadline before B is left). A routed group uses the shortest interval and repeat of its copies'
routes, lowers an undecided group's first deadline to the shortest wait, and decides once at its
latest due deadline. Notify revisions and pause holds apply per rule inside a shared group. The
routing simulator routes through the same compiled tree. Inhibition, used-by, YAML import and the
chunked switch are built by #635 (§4.8.3).

#### T16-013 — No duplicate notification across failover
**MUST** — The dispatcher MUST record each send in `nflog` (lineage, seq, the sent firing and
resolved identities with their set hashes, reason, jobs, `window_start`, `sent_at`, fence) before
handing it to delivery: a group is (re)sent only when a new identity fires, a sent one resolves
(with send-resolved), everything resolved, or `repeat_interval` elapsed. Each deadline's `nflog`
row, its `delivery_jobs` rows, the group's next deadline and the episodes it deletes MUST be
written in one fenced transaction (T16-006); outbox rows are consumed in the fenced transaction
that folds them into episodes. Row keys are `SHA-256("n1" ‖ org ‖ lineage ‖ seq)` under a
random-id lineage, so no key is reused and a replayed row inserts nothing. A saved policy version
is applied at a boundary the leader assigns: the events up to E_B and the deadlines before B are
decided under the routed version, and the switch is one fenced transaction
([ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) §2)
([ADR-0076](../adr/0076-notification-episodes-and-lineages.md)).

#### T16-038 — Idempotent delivery
**MUST** — Each `delivery_jobs` row MUST carry the idempotency key of ADR-0073 §4 (`nflog` key and
integration index), unique per org. A worker MUST claim jobs per organisation, in an
organisation-bound transaction, with `FOR UPDATE SKIP LOCKED`, a `claim_token` incremented on every
claim and `claim_expires_at = now() + 3 · timeout + 10 s`
([ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md)).

- **Before the send.** It MUST NOT start a send with less than `3 · timeout` left before its local
  deadline (1 s inside the claim). It MUST commit a send mark first, fenced by the token:
  `attempt + 1` and an `in_flight` attempt row.
- **Finalising.** It MUST finalise a job only `WHERE claim_token = $t`, and MUST record every
  attempt (T16-016).
- **Unknown outcomes.** A claimer that finds an expired claim's `in_flight` row MUST mark it
  `unknown`. It then resends with the same key and the stored body under the normal backoff,
  uncapped and not counted against `max_attempts`, until delivered, a permanent error, or the
  delivery lifetime (`expired`). The pending decision MUST be persisted with the conversion
  (`unknown_pending`) so a claimant that dies before deciding cannot lose it. A finalise MUST lock
  the job row before the attempt row (the claim's order). The HTTP transport MUST NOT replay a
  request below the mark. A late result MUST update its own row, so there is one row per HTTP
  attempt, and `pulsus_app` updates only the outcome columns of attempt rows.
- **The key.** Every send MUST carry the key where the endpoint has a field for it: the
  `Idempotency-Key` header (webhook), the dedup key (paging endpoints), `Message-ID` (email).
- **The exception (#703).** An owner-of-origin job, or digest member, whose lineage an owner change
  superseded MUST be finalised `expired` at the send gate, not sent or resent, with no health
  outcome (§4.8.2).
- **Order (#772, [ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md)).** A claim MUST leave
  out a job while an earlier unfinished job of its order lane is due within 20 s, but for an ordered
  (latest-wins) kind. A job that a newer delivered one of its lane overtook MUST be finalised `expired` at
  its mark, not sent, with no health outcome, and the newer one's freeze MUST have taken over what only it told
  within the limits of §4.9.

#### T16-040 — Delivery needs a KEK
**MUST** — With `alerting.delivery.enabled` true (the default), `serve` and `config check --for
serve` MUST refuse to start without `kek.provider` (exit 2, naming both fixes: configure a KEK, or
set `alerting.delivery.enabled: false`). With it false, no delivery worker and no dispatcher run,
nothing is enqueued or sent, the outbox is left unconsumed, start-up says so, and a test send
answers 409 `delivery_disabled`. `migrate` MUST NOT need a KEK (#617).

**Simulator** (ALR-072). `POST /api/dash/v1/alerting/routing/simulate {labels | instance_ref, at}`
walks the tree with the same code and returns matched routes, receivers, the matcher that matched
or failed at each node, and silence, quiet hours and inhibition decisions with the reason for
each. The **Sankey** of real traffic (ALR-071) is an aggregate over the last 7 days of
`notification_deliveries.route_path` in Postgres.

#### 4.8.1 As built (#694)

`group_by: Incident` is `groupBy: ["@incident"]`, valid only as the sole element and inherited like
any `groupBy` ([ADR-0080](../adr/0080-incident-groups-wait-for-the-grouper.md)).

- **Keys.** An incident group's key is `r1|<ref>|@incident=<incident id>`, a rule fallback group's
  `r1|<ref>|@rule=<rule id>`; neither contains `|{`, so they never collide with a label group's key.
  Group labels: `{incident: "INC-n"}`, `{pulsus_rule_uid: "<uid>"}`.
- **The gate.** G is the grouper's cursor (0 without a state row), or its lowest held event − 1.
  The ingest of an organisation whose routed version or pending cut's target has an incident node
  folds only the events before the first unconsumed transition event above G while that event
  became visible within `MaxHold` = L + 30 s (heartbeat, meta and flag events, which the grouper
  never folds, do not wait); past that it ingests as usual. Other organisations never wait. A page normally goes at
  visible + `group_wait`; a tick in flight delays it by at most the query timeout, no published
  frontier by up to L.
- **Placement** (an episode opening at an incident node, or a copy a switch adds there). Its
  incident is the newest stamp at or before its start (a Leave: none); without one at or after
  `gap_until` (a recovery, or a transition a previous release folded unstamped) it is the one
  incident whose `incident_alerts` membership of the alert covers the start (joined at or before
  it, not left before it); none, or more than one, is no incident (the rule's fallback). The switch
  to a version with an incident node waits, at most `MaxHold`, until every transition event up to
  E_B of an alert with an open episode, consumed or not, is at or below G. With an incident: the
  key recorded for (incident, reference) in `incident_routes`, else the earliest fallback of a
  member episode whose own incident is this one at the reference, else the incident's key;
  recorded once (`ON CONFLICT DO NOTHING`, re-read). Without one (a NoData or Error alert never
  grouped, a deleted rule, the hold expired): the rule's fallback key, recorded in
  `incident_route_fallbacks` (kept 7 days) and counted in
  `dash_alerting_incident_route_fallback_total{reason=no_incident|hold_expired}`. Placement stays
  sticky (ADR-0077 §3).
- **The payload** carries `incident: {id: "INC-n"}` only when the key is an incident key, the
  incident is the organisation's (its RLS-bound read) and every payload alert is an episode of the
  group; templates get `.Incident.ID` and `.Incident.Title` = the routed alerts' common
  `alertname`. Nothing else of the incident is read.
- **A save stores what is sent.** A new route without `groupBy` groups as the one above it, and the same
  tree again changes nothing. The page writes `["@incident"]` into the form of a new route, where a
  person can choose otherwise. The 10 s incident default of the bullets above is the root's default.
- **The simulator** shows an incident node's group key as `r1|<ref>|@incident` with no labels.
- **`owner_of_origin`** (ALR-073) is `ownerOfOrigin` (§4.8.2): its groups are placed under
  `@owner:<ref>`. The stage-1 RCA hold, victim inhibition and `incident_id` on
  `notification_deliveries` are later work.
- **Residual.** A new member's Enter not grouped within `MaxHold` pages in its rule's fallback
  group although its incident already has a group (a stall over 150 s, counted as `hold_expired`).
- **A previous release** refuses an `@incident` tree (`policy.Load` fails) and routes nothing for
  that organisation until upgraded.

#### 4.8.2 Owner of origin as built (#703 part 1)

[ADR-0083](../adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md). Part 1
builds routing behind the ownership seam; `serve` leaves the seam unset (every owner group pages its
fallback) until part 2 (#723) maps teams to contact points.

- **The setting.** `ownerOfOrigin` on the root or a route, inherited, the root's default false; an
  effective `true` needs the effective `groupBy` `["@incident"]`, else
  `<node>/ownerOfOrigin policy.owner_of_origin.needs_incident`; `null` is `policy.schema.invalid`.
- **Keys.** Such a node's groups are placed under `@owner:<ref>`, `<ref>` its configured receiver
  (the fallback): `r1|@owner:<ref>|@incident=<id>`, and `@rule=` for a rule fallback group. The
  simulator shows `ownerOfOrigin: true`, the fallback as `receiver` and the key
  `r1|@owner:<ref>|@incident`; the notification preview renders for the fallback.
- **The seam.** `Owners.View(ctx, org)` returns an immutable `OwnerView` whose `Receiver(entity)`
  names the owner team and its contact point uid without I/O. The dispatcher reads it once per
  organisation and pass, before the fenced transaction (a group needing one first rolls back, reads
  it, and is decided again), at most one call per organisation in flight, 250 ms per call; a call
  still running is abandoned and its late result discarded when it returns
  (`dash_alerting_owner_view_unavailable_total{reason=error|timeout|busy}`).
- **A deadline.** The entities are the one fixed at the first page (`routing_entity_key`), or
  before it the incident's origin entity and the alert entity (the `entity_id` of the earliest
  (start, key) episode active at W, else of all). With a view, the first entity whose owner's
  contact point is live pages it, else the fallback; without one, the recorded contact point
  (`effective_ref`) is kept, else the fallback
  (`dash_alerting_owner_receiver_total{source=origin|alert_entity|frozen|route|kept}`). The group
  records the uid and the receiver pair (contact point, receiver revision); a pair different from
  the recorded one retires the open lineage (a reset row, closed at W) and marks it superseded, and
  the new receiver gets `first` with the current firing set, in the one fenced transaction
  (T16-013). `@default` and its uid at the same revision are one receiver. A `first` row while no
  entity is fixed fixes the entity that resolved the owner (else the origin, the alert entity,
  `''`).
- **After the first page** only the fixed entity counts: a refined origin or a merge moves nothing
  (T16-042); an owner change of that entity does.
- **The send gate.** An owner job and an owner digest member carry their lineage. The worker reads
  an owner job's lineage `FOR SHARE` in the mark transaction before the pause check; superseded, the
  job ends `expired`, `last_error` "superseded: receiver changed", with a decision row (attempt 0,
  reason `superseded`), no mark and no send. A digest's freeze first locks the sending digest, then
  reads its members' lineages (no lock), drops the superseded ones (a decision row each), persists
  the kept payload with the kept members' pause rules, and supersedes a job left empty (its digest
  deleted); a split keeps each member's lineage
  (`dash_alerting_delivery_superseded_total{kind=job|digest_member}`).
- **Gated rows.** Owner work is gated by a trigger on every write of `delivery_jobs`: `due_at`
  infinity, `send_at` and `digest_due_at` NULL, any finite due moved into `gate_due_at` (T11 §4.6).
  A worker claims it by `gate_due_at`, its expiry capped at `gate_expires_at` (enqueue + lifetime,
  the roll included); a retry or hold moves `gate_due_at`; a pause hold polls every 30 s plus up to
  5 s; a resume sets it now.
- **Lock order.** `notify_groups` → `nflog_lineages` → rule rows → `notify_digests` →
  `delivery_jobs`. The deadline: group, lineage (bump, reset, supersede), rules (read), the open
  digest, the job; the plain mark: lineage `FOR SHARE`, rule `FOR KEY SHARE`, job; the freeze and
  split: the sending digest, the job, the digest's delete, the remainder (a new row).
- **Residuals.** A send past the gate (marked, or frozen first) completes at most once within its
  claim (≤ 100 s); a frozen digest's retries resend its body; a superseded unknown outcome is not
  resent; the old owner gets no resolve.
- **The roll.** A schema-36 worker never claims owner work; its leader refuses an owner tree (its
  strict parser) and a digest it flushes holding an owner member is gated. A release adding a
  migration is never skipped: 35 → 36 → 37.

#### 4.8.3 Inhibition, used-by, import and the chunked cut as built (#635)

[ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) §2 (the chunked cut) and §8
(inhibition), as amended:

- **Inhibition rules** (`inhibitRules` in the policy document): at most 100; each side at most 32
  matchers checked as a route's; `equal` at most 32 distinct label names (`policy.inhibit.equal`);
  a name at most 64 characters (`policy.inhibit.name`); id `i` + 16 hex of SHA-256(`"ik1\x00"` ‖
  source set ‖ `"\x00"` ‖ target set ‖ `"\x00"` ‖ sorted `equal`), `#n` for duplicates. The first
  rule whose target side matches and that has a source inhibits; a target matching both sides skips
  sources matching both; the reported source is the lowest alert key. The captured fixtures 14–17
  (`wire/fixtures/routing`) cover equal labels, the two-sided rule, several rules and regexes.
- **Sources** are versioned per episode in `inhibit_sources` by the routed ingest (open, change,
  end; a same-tick restatement in place; no overlap per key) and read as of a deadline W, labelled
  with each rule's head in effect at W (`alert_rule_versions.effective_at`); a rule deleted at W
  (`deleted_at` at or before W, or a recorded deletion holding W) has none. Their rules' rows are
  held `FOR SHARE` after the group's and the lineages' locks; row triggers stamp a version's
  `effective_at`, a deletion and a restore after the rule row's lock. The retention floor is the
  least of now, every group's next and deferred deadline and every unconsumed event's visibility.
  A routed organisation's first ingest of this release (or a version-0 organisation's first
  switch) backfills one version per episode open or ended since the floor.
- **At a deadline** with inhibition every group takes the organisation-wide cutoff. An inhibited
  active member is neither Active, H nor fresh; a latest member whose alert runs at W, inhibited, is
  **carried** (`nflog.carried`), also when the member itself ended or left the group: the alert may run on in another
  state or group (its version in `inhibit_sources` says so). It is resolved when the alert ends, with the end of the
  alert's last episode in the group; a carried member keeps the group. A member of a rule that is deleted, does not notify or
  has another notify revision is never carried. The retirement of a lineage waits while it has a carried member
  and nothing is active. While nothing is active an edited contact point goes on with the lineage, so all of its integrations
  hear the ends; else its new lineage starts with the carried members and tells those that ended. "No row" needs no firing and no carried
  member; `all_resolved` needs Active, H and Carried empty; `some_resolved` with nothing firing
  sends status `resolved`. A copy's `inhibited_by` records the rule; when it becomes set, one
  decision row (attempt 0, `inhibited`, reason `inhibited by <name or id>`, with the alert's
  `rule_id` and `labels_hash`).
- **The simulator** answers `inhibition: {scope, note, inhibitedBy, rules}` over given `sources`
  (at most 1 000) or the live ones; a caller who does not read every rule is answered from the
  sources of the rules it reads only (`scope: "readable"` and a constant note, T16-036).
- **Used-by** (ALR-063): the nodes of the routed and head versions whose placement reference is the
  contact point (its uid, `@owner:<uid>`, and while it is the default `@default` and
  `@owner:@default`); each readable rule's first basis: observed (`rule_routes`, written at every
  placement, `seen_at` hourly, pruned 30 days after the rule's deletion or the route's last sight),
  predicted (a three-valued walk reaches a listed node through known labels: the spec's `labels`,
  `alertname`, `pulsus_rule_uid`, `alertstate`), possible (through an unknown one); a digest. A
  delete of a contact point a listed route uses needs an organisation-wide caller and the digest
  as `confirm`, recomputed under the contact point's and the routing lock. A version that names
  the contact point holds it only while it can still send (#771): with a dispatcher at work, every
  version from the routed one; else the routed one, a begun switch's target and the head. With no
  dispatcher at work, no alert's event waiting and no group, the delete first makes the head the
  routed version if the routed one can send to the contact point: a switch with nothing to place,
  under the leader's lease row, so that no event falls in between. The lock comes last, and each
  step under it has the 2 s of a fenced write.
- **YAML import** (T16-025): a route block (`route` with `inhibit_rules`, or a bare block) from one
  plain YAML document; receivers by uid or unique name, the root's default stored as `@default`;
  timings as written, an omitted root `group_by` is `[]`, omitted root timings stay unset; a commit
  is a save, audited `notification_policy.import`. The export writes
  the head or the routed version back; re-importing it changes nothing but two roots: one without
  `groupBy` (one group per `alertname`) is written without the key and read as `[]`, and one that
  names today's default contact point by its uid is read as `@default`.
- **The chunked cut**: over 2 000 open keys, a durable cut planned from one repeatable-read
  snapshot into `cut_plan` (placement, incident routes and rule fallbacks, first deadlines), then
  applied in fenced chunks of 2 000 keys; the organisation frozen meanwhile (flush refused by the
  durable cut, no progress stamp, heartbeats still scheduled); replanned or resumed by the next
  leader; the previous release's dispatcher (`pulsus.dispatcher` `'2'`; this release marks `'3'`
  and `pulsus.dispatch_writer = 'sources_v1'`) refused for an organisation in a cut, and refused
  any fold or episode write once the organisation's sources are backfilled.

#### 4.8.4 Destinations and the Routing page as built (#764)

- **`POST /api/dash/v1/alerting/routing/destinations`** (`alert.policy.read`, not cached) answers
  where rules send their alerts, under the head and under a draft, with the dispatcher's compiled
  tree; the client has no matcher. The walk is used-by's three-valued one (§4.8.3). Known labels are
  the spec's, `alertname`, `pulsus_rule_uid`, `alertstate=firing` and `severity` (the label, else the
  rule's; a series' own can differ); an empty title or severity, no uid, and `pulsus_state` are
  unknown.
- **A rule moves** when every placement is certain in both trees and the targets (contact point,
  `ownerOfOrigin`) differ. **It may move** when a placement is uncertain and the trees reduced for the
  rule differ: without routes a known label rules out, matchers that surely hold, and siblings after a
  sure match without `continue`. This may name a rule that stays, and misses one that moves
  only where a series' own `severity` differs from the rule's.
- **`nobody`** says why a route or a destination notifies nobody: `no_default`, `missing`,
  `no_integration`. Paused rules count, notify off does not (T16-029); only rules the caller reads
  (T16-036).
- **The page** (ALR-071 without the Sankey; ALR-072: the API answers `silencedBy`, the page doesn't
  show it yet; quiet hours are not built) changes one route at a time on the version shown, says which rules it moves before it is
  saved, and never shows an answer computed for another version. On a conflict nothing is written: the
  change goes on top of the stored version unsaved, or both are shown. The rule editor shows the
  rule's destinations.
- **YAML on the page.** Export downloads the head. Import sends the file as a dry run and holds the
  tree it answers as one more change: what it adds, removes and changes, the root before and after, and
  the rules it moves are shown first. The save is a `PUT` of that tree (audited as
  `notification_policy.update`), not a second conversion, which could differ once the default contact
  point is another. Over a newer version the dry run is repeated and shown again.

### 4.9 Delivery workers

```go
// server/internal/notify/notifier.go
type Notifier interface {
	Kind() string                                   // "slack", "pagerduty", …
	Caps() NotifierCaps                             // images, interactive, update_in_place, resolve, two_way
	Validate(cfg json.RawMessage) error             // *ConfigError
	Send(ctx context.Context, n *RenderedNotification, dc *DeliveryCtx) (Receipt, error)
	Update(ctx context.Context, prior Receipt, n *RenderedNotification, dc *DeliveryCtx) (Receipt, error) // default: Send
}

// DeliveryError is returned by Send and Update.
type DeliveryError struct {
	Kind       DeliveryErrorKind // Retryable | Permanent | RateLimited
	RetryAfter time.Duration     // Retryable (optional) and RateLimited
	Reason     string
}
```

- **Queue**: Postgres `delivery_jobs` (`SKIP LOCKED`), one job per (notification, integration),
  claimed and keyed per T16-038. Workers run in every `notifier` replica (and in `all`), sending
  through `dash-egress` ([T18](T18-security.md) §4.9).
- **Go interface as built (#572).** `Notifier` also has
  `Render(n, dc, policy redact.Policy) ([]byte, error)`. It builds the body once per job, applying
  the policy to every value (T16-019, fail closed), and the body is stored and sent byte-identical
  on every attempt ([ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md)).
  - `Send` runs inside one `secrets.UseAll` over the integration's secrets: `DeliveryCtx.Secrets`
    is valid only there.
  - `Send` returns nil for 2xx, `*secrets.HTTPStatus{Code, RetryAfter}` for any other answer, or
    the transport error as it is. `UseAll` turns every failure into the secret store's
    `*SendError` class (T16-022), so there is no `DeliveryError`.
  - A notifier with secret settings implements `SecretRefs(settings)`, which maps each secret key
    to its stored ref.
- **The generic webhook (#572).** A v4-compatible JSON body (`wire/schemas/webhook-v4.schema.json`)
  with `Idempotency-Key` as a quoted structured-field string, custom and secret headers, basic or
  bearer auth, and an optional `X-Pulsus-Signature: sha256=HMAC(secret, ts + "." + body)` with
  `X-Pulsus-Timestamp`. Redirects are never followed: a 3xx is permanent and its `Location` is
  never read. A proxy with destination pinning is #602 part B (#750).
- **Webhook client certificates and OAuth2 (#602, as built; [ADR-0085](../adr/0085-credential-requests-in-webhook-delivery.md)).**
  - *Client certificate:* `tls.clientCert` and `tls.clientKey`, two secret slots (keys `tls.cert`
    and `tls.key`), both or neither (`contact.secret.pair_required`). A written certificate is
    PEM, at most 16 KiB, its leaf unexpired (`contact.tls.clientCert.expired`) with extended key
    usage none, `clientAuth` or any; the key is one unencrypted PEM key (RSA ≥ 2048, ECDSA P-256,
    P-384 or P-521, Ed25519) that pairs with it (`contact.tls.clientKey.mismatch`).
    `tls.clientCertNotAfter` (read-only) is the leaf's expiry. `Send` parses the pair inside the
    send's `UseAll` and sends on a one-shot egress transport (T18-021).
  - *OAuth2 client credentials* (`auth.kind = "oauth2"`, RFC 6749 §4.4): `tokenUrl` (https, no
    fragment), `clientId`, `clientSecret` (a secret, key `auth.client_secret`), `scopes` (≤ 20),
    `audience`, `clientAuth` (`basic`, the default, or `body`). The receiver must be https whatever
    `egress.allow_http` says (`contact.url.https_required`; a kept URL is judged by the read-only
    `urlScheme`). The secret is bound to the token URL and the CAs (`auth.binding`, T18-030): a
    kept secret across a change is `contact.secret.rebind_required`, and the worker and the test
    send never use an unbound one.
  - *Credential requests* (ADR-0085): the worker opens `url` and `auth.client_secret` as separate
    values and calls `TokenSource.AcquireToken` in its own `UseAll` before the receiver mark. A
    token comes from the per-process cache (`oauth2cc`, keyed by organisation and an HMAC of the
    identity and secret, ≤ 1,024) unless the job is a test; one request per identity is in flight.
    A token is handed out with ≥ 30 s left and refreshed at `start + L − min(60 s, L/2)`
    (`L` = `expires_in` ≤ 24 h, else 300 s). A failure is recorded on the job (`token_attempts`,
    `token_status`, `token_class`, `token_reason`) with its retry or fail decision in one
    transaction fenced by the claim token; no attempt row.
  - *The send:* with less than 10 s of the token left at the wire nothing is sent and the attempt
    row is `not_sent` (`not_sent_attempts`, outside `max_attempts` and `lost_resends`); otherwise
    the bearer token is sent with the deadline `min(send deadline, token expiry)`. A 401 drops the
    token from the cache; for a cached token it is `token_rejected` (retryable).
  - *Roll-out:* saves of either kind need `webhook_auth_v1` active (`contact.webhook.rollout_pending`);
    jobs of such integrations carry `needs_webhook_auth` and are never claimed, locked or updated
    by a binary of an earlier release ([T11](T11-postgres-schema.md) §4.6).
- **Slack and email (#574, as built).** Two native notifiers beside the webhook, each rendering
  once into the stored body (ADR-0074); their settings helpers are shared in `notify/form`.
  - *Slack* (incoming webhook): settings `{url}` (a secret; `https`, or `http` with
    `egress.allow_http`). The body (`wire/schemas/slack-webhook-v1.schema.json`) is the escaped
    title as `text` and one attachment with the state colour and the mrkdwn text as one to ten
    `section` blocks of at most 3000 characters, cut only at atom boundaries (a link, an entity, a
    code span; an atom over 2999 degrades) with `…`. A non-2xx is `HTTPStatus{Code, RetryAfter,
    Reason}`: the reason is the whole body (at most 64 bytes, `egress.Request.Peek`) matched
    exactly against Slack's error tokens, else `other`. Each notification is a new message.
  - *Email* (SMTP relay, no MX lookup): host, port, `security` (`starttls`, `tls`, or `none` with
    `egress.allow_plain_smtp`), `from`/`to`/`cc` mailboxes (RFC 5321-checked, display names
    accepted and never sent), optional `auth` and `tls` (TLS only), `helo`. The stored body is an
    envelope frame (`PULSUS-ENVELOPE 1`, `F`, `R` lines) and the RFC 5322 message; the relay gets the
    message only (DATA, `SIZE`, the attempt's `payload_hash` via `notify.WirePayload`). The
    `Message-ID` is the job key under the lineage's `msgid_domain`; a message replies
    (`In-Reply-To`, `References`) to `JobKey(thread, integration)`, the lineage's first message. The
    in-house client bounds every reply (4096 bytes, 1024 per line), keeps only the three-digit code
    (`SMTPReply`, class `smtp_reply`), caps a TLS handshake at 5 s, sends credentials only after
    `334` and over TLS, and keeps the first definitive reply through a 1 s cleanup. Only a complete,
    CRLF-terminated `250` after DATA is delivered; a cut or lost final reply is an unknown outcome,
    retried with the same bytes. The password is bound to the relay identity (host, port, security,
    TLS server name, CAs) recorded when it was set (`auth.relay`): keeping it across an identity
    change is `contact.secret.rebind_required`, a test send of an unbound one is refused the same
    way, and the worker never authenticates to an unbound relay. The verification name hashed is
    the effective one (the override, else the host). The worker reads the settings, the binding
    and the password in one REPEATABLE READ snapshot, so a concurrent save that changes the relay
    and the password is seen whole or not at all.
  - *Push (#662, as built).* Kind `push`: one browser `PushSubscription` per integration.
    - *Settings:* `{subscription: {endpoint, keys: {p256dh, auth}}, ttlSeconds, urgency}`. The
      three subscription members are secrets (keys `endpoint`, `p256dh`, `auth`). The endpoint is a
      receiver URL (`https`, or `http` with `egress.allow_http`). `p256dh` is unpadded base64url of
      65 bytes on P-256, and `auth` of 16 bytes. `ttlSeconds` is an integer from 0 to 2 419 200
      (default 14 400). `urgency` is `auto` (the default), `very-low`, `low`, `normal` or `high`.
      Without `server.public_url` the settings are refused (`contact.push.public_url_required`).
    - *Body:* rendered once per job (ADR-0074) into the binary envelope `PDP1` v1, which T20
      (draft) adopts: `"PDP1" | flags u16be | sev u8 | n u8 = 6 | 6 × (len u16be | bytes)`. The
      fields are title, body, tag, url, ack and card, and the whole envelope is at most 3072 bytes.
      The body is #630's push output, redacted, with its link last; the url is that link. The tag
      is 24 bytes of `SHA-256("pulsus-push-tag\0" ‖ group id)` (the client's grouping only). The
      title, ack and card stay empty until #16. Flags are test and resolved, and `sev` is the
      lowest SEV1–SEV4 of the firing alerts (of all of them only when none is firing). A job without
      a push output fails `push link unavailable`. A digest is sent one member per push, each
      under its own alert group's id, so its tag is its group's.
    - *Send:* every attempt encrypts the stored envelope afresh (RFC 8291 `aes128gcm`, one record,
      new salt and ephemeral key), so nothing secret is stored (T16-022). It signs a VAPID JWT
      (RFC 8292, ES256, `aud` the endpoint's origin, `exp` 12 h, `sub` `server.public_url`) and
      posts through the egress client. The headers are `TTL`, `Urgency` (`auto`: test → normal,
      resolved → low, SEV1–2 → high, SEV4 → low, else normal) and `Topic`. The crypto is in-tree
      (`notify/webpush`, standard library only, lint `webpush-leaf`), pinned by the RFC 8291
      Appendix A vector.
    - *Topic per job:* 24 bytes of `SHA-256("pulsus-push-topic\0" ‖ idempotency key)`. A push
      service replaces an undelivered message only with one of the same topic (RFC 8030 §5.4), so a
      retry replaces its own copy, and an offline device still receives each distinct job.
    - *VAPID key per organisation:* this follows the issue rather than the T20 draft's deployment
      key. It is an organisation-owned secret (`{orgs, <org>, alerting.push.vapid}`, the hex of a
      P-256 scalar), created on first use with `CreateIfAbsent` (one key, one `secret.create` audit
      across replicas) and not rotated in v1. `GET …/alerting/push/vapid-key` serves its public key
      (§5.1).
    - *Gone state:* a 404 or 410 (already permanent, T16-014) records `gone` in
      `push_subscription_state` ([T11](T11-postgres-schema.md) §4.6) for the endpoint version the
      attempt used: the endpoint secret's ref and `rotated_at`, read with the secret. A 2xx records
      `ok`. A later notification job whose version is recorded gone fails
      `push subscription gone`, unsent and without an attempt row. Test jobs are always sent.
      Saving a new endpoint value changes `rotated_at`, so the row no longer matches.
    - *Ordering:* an outcome applies only while its version is still current (versions compare by
      equality; the store has no version counter and no clock orders them). Within a version, the
      larger send sequence wins (`push_send_seq`, taken in the mark transaction immediately before
      the mark, kept on the attempt row as `send_seq`).
  - *Microsoft Teams (#755, as built).* Kind `teams`, one-way, through the webhook of a Teams
    Workflows flow.
    - *Settings:* `{url}`, a secret: absolute, always `https` (also with `egress.allow_http`), no user
      info, at most 2048 bytes, any host. The URL's query carries the signature that authorises a post,
      so its slot is sealed without `last4` (`SecretSlot.NoLast4`, [T18](T18-security.md) T18-020).
    - *Body:* rendered once per job (ADR-0074) into a message with one Adaptive Card 1.2
      (`wire/schemas/teams-card-v1.schema.json`): a header with the title, the state in words, the
      counts of every alert and the incident's number, in the colour of the state (resolved `good`,
      Error `warning`, NoData `emphasis`) or, when firing, of the most severe firing alert
      (`attention`, `warning` for SEV3, `accent` for SEV4, `emphasis` for `none`); the state and counts
      of a digest take each alert once, as last sent; the rendered text, a block per line; the
      group labels then the other common labels, at most ten and a count of the rest; and
      `Action.OpenUrl` buttons to the rule and its Alert Lens chart for at most three rules. Tenant
      text is only in `TextRun`s, which interpret no Markdown, HTML or mention. The default text is
      `pulsus.teams`, the plain default without its links. Labels, names, URLs and the incident pass
      the policy (T16-019), a label's value under its key wherever it is shown; a URL the policy would change has no button.
    - *Size:* the body is at most 24,000 bytes (Teams refuses a message over 28 KB). A text that does
      not fit is rendered again over the longest prefix of the alerts whose text does, and the card
      counts the rest; the first alert is always carried, its text cut with `…` when it does not fit
      alone. A digest that would be cut takes fewer members (T16-015).
    - *Send:* answers follow T16-014's HTTP rows and no receiver reason is kept. A 202 means that the
      flow accepted the card; a flow that fails afterwards is not reported to Dash. Each notification,
      a resolved one too, is a new card.
    - *Roll:* no migration. A binary of an earlier release fails a job of this kind
      `integration kind not supported`: create Teams integrations only after every replica runs this
      release, and remove them before a rollback.
  - *PagerDuty (#754, as built).* Kind `pagerduty`, one-way, to the Events API v2 enqueue
    endpoint of the integration's region.
    - *Settings:* `{routingKey, region, severity, customDetails}`. `routingKey` is a secret (key
      `routing_key`): 32 ASCII letters and digits (`contact.routingKey.invalid`). `region` is `us`
      (the default) or `eu`; it picks a fixed endpoint host, never a URL setting, and that host is
      the integration's destination host for T16-015. `severity` is `auto` (the default),
      `critical`, `error`, `warning` or `info`. `customDetails` are at most 20 static
      `{key, value}` pairs: keys unique, 1–64 bytes and not a member the event writes, values at
      most 1024 bytes.
    - *Body:* rendered once per job (ADR-0074) into the event of
      `wire/schemas/pagerduty-events-v2.schema.json`, stored **without** `routing_key`. A resolved
      notification is `{event_action: resolve, dedup_key}`; any other is a trigger with `summary`
      (the finished title, ≤ 1024 characters), `source` (the first common label of `instance`,
      `host`, `service`, `job`, else the contact point's name), `severity`, `timestamp` (the
      earliest firing start), `custom_details` (`text`, the `firing` and `resolved` counts, the
      common `labels`, `reason`, `incident` when set, and the custom details), `client`,
      `client_url` (`server.public_url`) and `links` (the rule and its Alert Lens chart for at most
      five alerts). Tenant values pass the policy (T16-019), a label value under its own key (the
      source's label, the links' `alertname`, the `severity` read for `auto`); an event over
      500,000 bytes cuts its
      text with `…`.
    - *Dedup key (code review r2):* one incident per integration and lineage. The key is the
      lowercase hex HMAC-SHA256, under the organisation's group key, of `pagerduty`, the group
      key, the integration uid and the lineage's thread (`notify.IncidentKeyed`). It is the same
      for every notification of one lineage to one integration, across repeats, restarts and
      failover, so repeats update the incident and the resolve closes it. Two integrations open two
      incidents, even at one service. A new lineage opens a new incident, and a resolve of an old
      lineage never closes a newer one. A pagerduty notification is never coalesced into a digest
      (T16-015).
    - *Order (latest wins):* the kind is `notify.Ordered`.
      - Its jobs carry an order lane (`order_key`: SHA-256 of the contact point, the integration
        uid and the thread) and `order_seq`. The sequence value is taken at the insert while the
        flush holds the group's lock, so it follows the flushes' order, not the transactions'
        start.
      - At the mark, under the lane's advisory lock and before the pause and the send log: a job a
        newer job of its lane supersedes ends `expired`, `superseded: newer notification`, never
        sent and with no health outcome unless it already failed an attempt and no newer job of its
        lane was delivered (migration 41 replaces
        `pulsus_integration_outcome`). Every
        event carries the current state.
      - A job whose earlier lane job is in flight (claim live) is held through `HoldDeliveryJob`
        (its `due_at` or `gate_due_at`) for at most 5 s, or until that claim expires, and looks
        again. A retrying or held predecessor blocks nothing.
      - Only the dispatcher's jobs get an order key (every kind's since #772, below): tests and
        heartbeats, the watchdog's meta jobs and an older writer's jobs are unordered.
      - A held job does not stop its supersede: an unsent older job is superseded by a newer one
        even when a paused rule then holds the newer one (the decided rule; residual: a member of
        the older job alone waits for the resume or the repeat).
      - A superseded job counts no health outcome unless it had a known failed attempt and no newer
        job of its lane was delivered; then it counts as a failure; the attempts made before still show in the contact point's health.
    - *Inhibition:* a resolved decision that still has carried (inhibited, still running in some state) members
      sends nothing to an ordered integration, so the incident stays open until no member fires or
      is carried; other kinds get the resolved members as before. A silenced alert is carried too: a
      silence never ends an episode (ADR-0098).
    - *Claim bound:* the send of a job with a lane starts only when it ends inside its claim (now + T ≤
      the claim's local deadline; a job without one keeps ADR-0074's stale send). Otherwise the job is left to its claim's expiry and resent as
      an unknown outcome, so a reclaim never overlaps a request of the claim. **Residual
      (accepted):** delivery is at least once; a request delayed on the network beyond the send
      timeout can still reach PagerDuty after a later resolve and re-open the incident.
    - *Retirement resolve:* when the dispatcher retires a lineage (`reset`) whose last nflog row
      still had firing or carried members, each enabled ordered integration of the receiver's
      current live row gets a resolve. The resolve has the group key and labels, no alerts, the old
      thread (so the old incident's key) and its lane. Its reason is `retired` (a receiver, route
      or legacy rule change) or `emptied` (the group emptied, for example because its alerts moved
      to another group). Both wait for a told alert that runs on, inhibited (§4.8.3). In a routed organisation a rule that stops notifying retires no lineage:
      nothing is sent, and the incident stays open until the alert ends (`emptied`). The reset row counts these jobs; other kinds get nothing, as before. A
      resolve for a key PagerDuty never opened is answered 202 and is delivered.
    - *Admin edits:*
      - A routing-key or region change does not retire the lineage (the revision triggers watch
        `uid` and `disabled` only). Its next notification goes to the new key; the old service's
        incident stays open.
      - Making another contact point the fallback retires the watchdog's lane at the old one
        without a resolve: a pipeline-health incident opened through it stays open.
      - Disabling, removing or deleting the integration retires the lineage without a resolve to
        it.
      - Both are documented: resolve such an incident in PagerDuty.
      - Any integration-list change retires the lineage, so a still-firing alert's incident is
        resolved and a new one opened. That is today's `first` re-send, applied to every kind.
    - *Refusals:* a contact point with a pagerduty integration refuses `sendResolved: false`
      (`contact.delivery.sendResolved.pagerduty`) and being the heartbeat point
      (`contact.isHeartbeat.pagerduty`).
    - *Severity `auto`:* the most severe `severity` label of the firing alerts (of all of them when
      none fires): SEV1 or `critical` → critical, SEV2 or `error` → error, SEV3 or `warning` →
      warning, SEV4 or `info` → info (any case); none → error. A test send is info.
    - *Send:* the routing key is added as the event's first member inside the send's `UseAll` and
      the bytes are cleared after the request; the stored body, `payload_hash`, the job, the
      attempt rows, the logs and the API never hold it (the API reads it as a `SecretStatus`).
      Answers follow T16-014's HTTP rows: 202 is delivered, 429 rate-limited, 408, 425 and 5xx
      retryable, any other 4xx (400 for an invalid event or routing key) permanent. No receiver
      reason is kept.
    - *Roll:* migration 41 adds `order_key`, `order_seq`, `delivery_order_seq` and the index. A
      binary of an earlier release does not know the kind: a job it claims fails
      `integration kind not supported`, and it neither writes nor honours lanes. Create PagerDuty
      integrations only after every replica runs this release, and remove them before a rollback.
  - *incident.io (#756, as built).* Kind `incidentio`, one-way, to an incident.io HTTP alert source. It is
    ordered and incident-keyed as PagerDuty is, above: one alert there per integration and lineage, latest wins, no
    digests, the retirement resolve, the inhibited members and the deliberate edits. Its own:
    - *Settings:* `url`, plain, exactly `https://api.incident.io/v2/alert_events/http/<source ID>` whatever
      the egress policy allows; `token`, a secret of 1 to 512 visible ASCII characters. The host is fixed so that
      a changed URL cannot take the token elsewhere. A kept token with another `url` is
      `contact.secret.rebind_required` at `/token`; the stored URL is compared, no binding is recorded.
    - *Event:* `title` (at most 250 runes), `status`, `deduplication_key` (the incident key with the prefix `incidentio`),
      `description`, `source_url` (the first alert's Alert Lens link, left out when the policy changed it) and `metadata` (`severity` by PagerDuty's
      `auto` rules, the counts, the incident's number, the common labels), closed by
      `wire/schemas/incidentio-alert-event-v2.schema.json`. A resolve has the same shape, since the service requires
      `title` and `status` on it. At most 64,000 bytes: `description` is cut first.
    - *Text:* Markdown (§4.11).
    - *Send:* the token is the bearer of the request, never in the URL or the stored body. Answers follow
      T16-014, with 409 retried.
    - *Refusals:* `contact.delivery.sendResolved.incidentio` and `contact.isHeartbeat.incidentio`. Any ordered kind is
      refused so, under the key of the first one on the contact point.
    - *Accepted:* a more severe alert that joins an open group is not promised a page of its own; the form and
      the guide say so.
    - *Not verified against the service:* what a later event changes on an open alert, a resolve for an unknown key,
      its `Retry-After`, its size limits, and whether its Markdown honours a backslash escape and keeps single line breaks.
    - *Roll:* no migration. An earlier release fails the kind's jobs `integration kind not supported`: create
      the integrations after every replica runs this release, and remove them before a rollback.
  - *Tickets (#757, as built, [ADR-0088](../adr/0088-a-tickets-create-is-stamped-before-it-is-sent.md)).* A receiver that
    makes the ticket's id itself (`notify.Ticketed`) is ordered and incident-keyed as PagerDuty is, and the worker keeps each
    group's ticket in `notify_tickets` (T11 §4.6).
    - *Stamp:* the mark's transaction stamps the row before a message that may create is sent. A stamp less than 5 min old
      holds the next message (`waiting to see whether the ticket exists`, no attempt, no send token); with an older one
      the send first searches for the ticket's mark. The stamp goes only with a certain answer.
    - *Flow (`ticket.Run`):* firing without a ticket makes one; with an open one, a comment only for a new alert; with a
      closed or deleted one, a new one only for a new alert: one that no delivered message of this group carried in its run
      (#783's marks, asked for the group), never a change between firing, NoData and Error. With the history unread, any firing message counts; a message that is never marked goes by its reason. The end closes an open one. "Not there" needs proof, in the same
      send, that the sign-in is valid.
  - *Jira (#757, as built).* Kind `jira`, one-way, to Jira Cloud or Data Center (JSM projects too), over REST API v2.
    - *Settings:* `deployment`, `url`, `email` (Cloud), `token` (a secret, bound to those three: `binding`), `project`,
      `issueType`, `resolvedStatus`, `priority` (`auto` or `none`), `extraFields` (at most 20). Any other site, deployment or
      email with a kept token is `contact.secret.rebind_required` at `/token`.
    - *Ticket:* the summary is the title without a state or a count (`pulsus.ticket_title`); the group's mark is its only
      label; the priority comes from the worst severity, at the create only. Texts are in the wiki mode (§4.11), at most
      30,000 characters. Nothing that a person can edit is overwritten.
    - *Proof:* `GET /myself`. Jira Cloud answers a dead token as an anonymous caller: 404, an empty search, no transitions.
    - *Send:* one attempt is at most six requests within one timeout. A create's 400 keeps `ticket_field:<field>`, an end that
      cannot be moved to the resolved status `ticket_not_closed` (T18-030); a 409 is retried (T16-014).
    - *Test (T16-028):* proves the sign-in, makes a ticket marked TEST and closes it. The answer has `reason` `ticket_field`
      with `field`, or `ticket_not_closed`; so has the 7-day record. A test that made its ticket and then failed otherwise has
      `ticket_open`, which the worker sets.
    - *Accepted:* a create that shows in a search only after 5 min can give a second ticket. An account that may no longer see
      the ticket takes it for deleted.
    - *Not verified against the service:* listed in `docs/server/jira.md`.
    - *Roll:* migration 45. An earlier release fails the kind's jobs `integration kind not supported`: create the
      integrations after every replica runs this release, and remove them before a rollback.
  - *Kind binding.* `delivery_jobs.integration_kind` records the kind at enqueue; a job whose uid
    now has another kind fails `integration kind changed` before render or send, and the API refuses
    a stored uid under another kind (`contact.integrations.kind.immutable`).
  - *Order of a group's messages (#772, as built, [ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md)).*
    Webhook, Slack, Teams, email and push get the messages of one alert group in the order they were
    decided, each after the one before it has finished. A digest has no place in that order and leaves out
    what a later message told (T16-015, #789). PagerDuty, incident.io and Jira keep their latest-wins order, above.
    - *Lane:* `order_key` is SHA-256 of the contact point, the integration uid and the **group key**
      (`notify.JobOrderKey`), so it goes on when the group ends and fires again. Tests, heartbeats and
      the watchdog's meta jobs have none.
    - *Claim:* a job waits while an earlier unfinished job of its lane is due within 20 s: waiting for a
      slot, being sent, lost with its worker, or retrying. One that is due later (a paused rule, a long
      `Retry-After`, a token) is passed.
    - *Freeze:* the message that passes takes over the alert ends of the unfinished and the skipped
      messages before it (`takeOver`), when the contact point sends resolved alerts: an alert that such a
      message lists only as ended and no later one lists, by its key and `pulsus_state`. The walk stops at
      a frozen message, a delivered one, and one that was refused, expired or stuck; it reads past one that
      failed because its attempts were used up, unless the last of them was a refusal, or because its
      credential request failed. It also takes over an alert that such a message lists as firing and that the
      dispatcher names in the payload's `carried`: told before, still firing, left out because it is inhibited
      (§4.8). That one keeps its mark (new), is listed as held when its rule is paused by then, comes
      before the ended alerts, and is left out when the history says a delivered message told it. The common labels
      and annotations keep only what the added alerts share, and the payload is stored with the body, so
      the history and the preview show the ends.
    - *Mark:* under the lane's lock a job ends `expired`, `superseded: newer notification`, with no health
      outcome, once a newer one was delivered; it is held for at most 5 s while an earlier one is in
      flight (`waiting for an earlier notification of the group`), or a newer one that passed it (`waiting
      for a newer notification of the group in flight`). A newer one that failed skips nothing.
    - *Nothing older than what was sent (ADR-0086 §10):* a receiver MUST NOT get news of an alert in a group that is older than what was already sent to it. For every notification of a kind that is not latest-wins, in every form
      (single, digest of any cause, short form, own part, retry), the mark takes the locks of the lanes of all its groups, holds the job for at most 1 s while another notification of one of them is in flight
      (`waiting for another notification of the group in flight`), and leaves out (`OldNews`): a firing alert that the latest delivered notification after its place lists neither as firing in the same state and from the same start nor in
      `carried`, and an ended one that any such notification lists as firing or in `carried`; from a digest also what a waiting single notification contradicts. The place is `order_seq`, or `seq` of a digest's member, from
      one sequence. If anything goes, the job ends `superseded: newer notification`, and what is left MUST be queued as a new job with a new key at the same place, gated if the job was.
      What is left of a single notification MUST NOT say in a webhook that the group is `resolved` while the latest delivered one lists any alert of it as firing or in `carried` (`groupFires`). An alert that still fires MUST be told, by it or by the
      notification that made it old. If the read fails (5 s) the job is put off for 30 s (`alerting_delivery_order_failed`).
    - *Refused (#790, ADR-0086 §7):* a message that took alerts over and is refused for its content (HTTP 400,
      413, 422; SMTP 552, 554, `size_exceeded`) ends `failed`, and in that transaction its own part, without them
      (`took` in the stored payload), is queued as a new job with a new key at the same `order_seq`
      (`EnqueueInLane`). The earlier jobs of the lane that wait for a retry are due now (`WakeEarlierInLane`), but
      not one whose rule is paused, that waits for a token or that is stuck. When the refused message isn't `after_mute`, none of them is any more (`UnmarkEarlierInLane`), and one that waited for a token as such is
      due now too. An own part (`alone`) takes over
      nothing and is never sent again. The walk never reads a refused job that has an own part, and goes on past an
      own part that waits or used up its attempts. Log:
      `alerting_delivery_sent_again`.
    - *Stuck:* a job older than 1 min with more than three claims that made no send is parked for 30 s at
      each failed load or lost mark (`notification could not be prepared`), so its lane passes it.
    - *Limits:* ends are lost with a message that took them over and expired, and with a stuck one; what
      only an older message told, an inhibited alert's page too, is lost when the newer one is refused and
      the older one is still held as its own part is delivered; a rule paused before its first page
      arrived gets none of its own when another message passes. ADR-0086 has them in full.
    - *Roll:* no migration. An older dispatcher's jobs have no lane; an older worker treats every lane as
      latest-wins and can lose ends until every replica runs this release.
- **Labels on the wire (#601).** Each alert carries its episode's labels plus `alertname` (the
  rule title), `pulsus_rule_uid`, `alertstate=firing` and `pulsus_state` (`firing`, `nodata`,
  `error`), which override as on `ALERTS` (§4.7), and `severity` unless the series has one; the
  head spec's annotations; `startsAt` the episode's start and, when resolved, `endsAt` its actual
  end; `fingerprint` 16 hex of `labels_hash`.
- **Residual duplicates.** Delivery is at least once. A receiver can see a duplicate only when an
  attempt's outcome is unknown (worker lost, or claim expired, after the request left) and the
  endpoint ignores the key: generic webhook (receivers may dedup on `Idempotency-Key`), email
  (`Message-ID`; most mail stores do not dedup), Slack incoming webhook and Teams
  Workflows webhook (no key field), push (the
  job's `Topic` replaces only a copy not yet delivered). PagerDuty and incident.io deduplicate by the incident key: a
  resent trigger updates the same incident and a resent resolve changes nothing. The Slack app
  integration puts the key in the message metadata and, on a retry after an unknown outcome, reads
  the channel's last 20 messages for it and updates instead of posting.

#### T16-014 — Delivery defaults
**MUST** — Each integration MUST default to 5 retries (6 attempts) with exponential backoff and
full jitter (1 s base, ×2, cap 5 min), a 10 s timeout, and send-resolved on (ALR-060).
`Retry-After` MUST be honoured in full up to the delivery lifetime: a wait beyond it ends the job
`expired` ([ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md)). Permanent errors
MUST stop retrying immediately.

*As built (#574):* an SMTP reply 400–499 is retryable (no `Retry-After`; the backoff applies); a
reply 500–599 and a send the client stopped itself (`starttls_unavailable`, `auth_unavailable`,
`size_exceeded`, `reply_too_large`, code 0) are permanent. Slack answers follow the HTTP rows.

*As built (#754):* PagerDuty's answers follow the HTTP rows: 202 delivered, 429 rate-limited,
5xx retryable, 400 (an invalid event or routing key) and every other 4xx permanent. A pagerduty job a
newer job of its order lane supersedes ends `expired` without a new attempt, and with no health
outcome unless it had a known failed attempt and no newer job of its lane was delivered; one
held behind an in-flight job keeps its attempts and lifetime (§4.9).

*As built (#772, [ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md)):* the retries of a
message hold back the later messages of its group to that integration while the next attempt is due within
20 s, which covers every backoff of the default retries (at most 16 s); a longer wait lets them pass, and
the message is skipped once a newer one was delivered (§4.9).

*As built (#790, ADR-0086 §7):* one exception to "honoured in full": when the receiver refuses, for its content, a
newer message that took over from one waiting for its `Retry-After`, the waiting one is due at once, one time for
each such refusal. A wait that it asks for then is honoured again.

*As built (#662):* a push service's 404 or 410 is permanent like any other 4xx; the worker also
records the endpoint version gone (§4.9), so later notification jobs to it fail unsent.

*As built (#755):* the answers of a Teams Workflows webhook follow the HTTP rows: 202 delivered, 429
rate-limited, 408, 425 and 5xx retryable, every other 4xx permanent.

*As built (#756):* incident.io's answers follow the HTTP rows, but for 409, a concurrent update of the same alert:
the notifier gives it the receiver reason `conflict`, and a 409 with that reason is retryable. Jira's 409 has it too (#757). Every other kind's 409
stays permanent.

*As built (#757, ADR-0088):* an attempt of a ticket is several requests within its one timeout, and its row keeps the status of the
one that decided. A create whose answer is lost is not resent: the ticket is searched for first, 5 min later.

*As built (#602, [ADR-0085](../adr/0085-credential-requests-in-webhook-delivery.md)):* a failed
OAuth2 token request (class `oauth2_token`) has its own budget: retried while
`token_attempts + 1 < max_token_attempts` (= `max_attempts`), without that cap while a lost
receiver mark is unresolved (`receiver_unknown`), never past the lifetime. The token endpoint's
429 is rate-limited (its `Retry-After`); 408, 425, 5xx, `token_expired` and an endpoint not reached
(but for `token_tls`) are retryable; everything else is permanent. Receiver attempts count
`attempt − lost_resends − not_sent_attempts` against `max_attempts`; a `not_sent` attempt is
retried after the normal backoff. A cached token the receiver answers 401 is `token_rejected`,
retryable.

#### T16-015 — Rate limits coalesce, never drop
**MUST** — A per-integration token bucket (configured, e.g. 30/min) and a per-destination-host
bucket (provider defaults, e.g. Slack's per-channel posting limits, to be measured) MUST coalesce
excess notifications into **one digest** sent when the bucket refills, never drop them; each
coalesced notification gets a `coalesced` decision row.

*As built (#633):*
- **Two limits.** A contact point's optional `delivery.rateLimit {count 1–1000, intervalSeconds
  1–3600}` applies to each of its integrations; the operator map `alerting.delivery.host_limits`
  (host → count, interval; lowercase host, no port) applies per organisation and destination
  host. Host limits are **empty by default until the providers' limits are measured**.
- **Two logs per limit.** A log holds `count` tokens, each returning `interval` after it was spent
  (`notify_rate_buckets`). The **admission** log is read by the leader's dispatcher in the
  deadline's fenced transaction: a notification becomes a job, or is coalesced into its
  integration's digest (a member and a `coalesced` row naming the digest's job). The **send** log
  is read in the worker's mark transaction for every attempt (first sends, retries, unknown
  resends): an attempt without a token is held until the next one, unmarked.
- **New alerts first (ADR-0098 §4).** A notification that only tells alerts at the end of a silence also needs a token of a log of its own with half of
  the count (at least one), at the admission and at the send, and is coalesced into a digest of its own (`after_mute`), for which no other notification waits. A
  limit of one can't be halved: there a new alert's message that waits for that token goes first.
  In a lane an ordinary notification MUST NOT wait for a marked one that isn't being sent: it passes and takes over what that one tells. A marked one waits for a later ordinary one of its lane that is due within 20 s. For a kind that sends
  only the latest of a lane, one MUST NOT be marked while an ordinary one of its lane is unfinished.
- **No overtaking.** A digest stays pending, and later notifications of its integration (or of its
  host) join it rather than overtake it, until its job's body is frozen. A digest has no order lane
  (#772, §4.9); what is old by the time it is sent is left out there.
- **Told since (#789, [ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md) §8).** When a due digest is built,
  it MUST leave out each alert that a later message of its group told: `delivered` to the same integration, queued after the
  member's `collectedAt` and the contact point's `updated_at`, with at most as many alerts as its text names (webhook any, email, Slack
  and Teams 10, push 1, an own text template 1), and at least as new about the alert (its start, then its end). Any doubt keeps
  the alert. The rest is a notification of its own right (status, common labels, `pauseCheckRules`); an empty digest is
  deleted without a job or a token. The history read (`ToldSince`) has 1 s, then the digest goes out whole
  (`alerting_digest_told_failed`). This only saves repeats: that nothing old is sent is §4.9's rule.
- **Lossless splits.** The worker sends the largest prefix of members that fit untrimmed (the
  integration's alert selection, the text and HTML limits, the notifier's own encoding, at most 8
  renders); the rest stay pending as a sealed remainder with their original keys (`digest_split`
  rows). A member that does not fit even alone is sent alone, as its single send would be.
- **A refused digest is sent once more, in a short form (#806, ADR-0086 §9).** When a receiver refuses a digest with two or more
  members in its body for its content or size (HTTP 400, 413, 422; SMTP 552, 554, `size_exceeded`), the transaction that ends it
  MUST queue exactly one short message: a fixed text with a line for each member (alerts firing and ended, name, severity, the group's
  label values; redacted, then letters, digits and a few signs only, and cut), and for a webhook at most 140 alerts, the ended ones
  first, with `alertname` and `severity` only, the rest in `truncatedAlerts`. It takes one send token. Refused again, it ends `failed`. A digest with owner-of-origin work is not sent again.
- **Unknown host fails closed.** With host limits set, a notification whose integration has no
  recorded host (`notify_integration_hosts`, written by each contact point save) is coalesced
  (`host_unknown`) and sent at once as a digest whose job records the host from the URL first; an
  unreadable host or unusable secret fails the job.
- **Email digest mode** (ALR-055). An email integration's `digest {severities, intervalSeconds}`
  coalesces the notifications whose alerts all carry a listed `severity` into a scheduled digest,
  sent unthreaded.
- **Exempt.** Test sends, the watchdog's meta jobs and heartbeat sends (#645) pass neither log.
- **Capability-gated activation.** Limits, host limits and digest mode are enforced only while
  every live member advertises `rate_limits_v1` (`members.capabilities`) and the last member
  without it was seen more than the liveness TTL (15 s) plus the longest claim (100 s) ago; the
  leader activates at the start of a pass. Every admission, flush and mark transaction reads the
  `delivery_activation` row `FOR SHARE`; a heartbeat without the capability deactivates in its own
  transaction (waiting for those readers) and pages `rate_limits_inactive` (T16-017). Running an
  N−1 binary while limits are configured is unsupported: digest jobs stay invisible to its claim
  (`due_at` `infinity`, `digest_due_at`), a capable leader flushes the digests without tokens and
  capable workers send them (delayed, never lost); a digest job's lifetime starts at its first
  capable claim. **Rollback**: remove every `rateLimit`, email `digest` and `host_limits`, wait for
  the status's `openDigests` and `pendingDigestJobs` to be 0, then roll back.

#### T16-016 — Every attempt recorded
**MUST** — Every attempt MUST be recorded in `notification_deliveries` with endpoint, payload hash,
response code, the response's content type as a class (`json`, `text`, `html`, `xml`, `other`,
`none`, never the header's text), the response length, latency, the error class and attempt
number. No response body text is kept. A send is recorded `in_flight` before it starts and
updated with its outcome (`unknown` when its claim expired first). An `expired` job adds a
decision row (attempt 0). These rows drive per-alert status (✓ delivered / ✖ failed / ⏳
retrying) and **contact point health** (success ratio over the last hour, `in_flight` excluded).
A message that no attempt contacted the receiver for (its preparation failed or is retried, its token
expired before the wire, it `expired`) counts once with the failures, as unsent; with a try, only its
tries count. A message held for a paused rule until its lifetime ended never counts.

*As built (#765):* the "Last 7 d" counts and the latest failure come from the outcome trigger (T11
§4.6), not from the attempt rows: each finished notification counts once, in the hour it finished,
per integration; replaced messages, test sends and a paused rule's expiry count nothing. An hour
counts while it began within 7 days, and the latest failure and the mark use the same bound. The mark
"Last message failed" is an enabled integration whose last message to finish failed; a delivery
clears it, a test or an edit does not.

#### T16-017 — Meta-alert to the fallback route
**MUST** — An integration with ≥ 3 consecutive failed notifications (a failed job at any attempt
count, an expired one only after a send), or < 50 % success over the last 15 min (outcomes strictly
inside the window, at least one, no other floor), MUST raise a Dash-internal meta-alert
`integration_failing` ("contact point <name> failing") to the tenant's **fallback contact point**
(the one live contact point with `is_fallback`), which MUST NOT be the failing contact point, so a
broken Slack token can't silence production. The pipeline watchdog (T16-011) enqueues meta-alerts
itself, as ordinary notification jobs, on one lane per fallback integration with at most one
outstanding job carrying the lane's full state; a lane advances only on a delivered job; the
cadence is at once for a lineage's first, then a 5-minute window, a 4-hour repeat, at most 50
members ([ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md)). Integration health is
recorded by a trigger on `delivery_jobs` (T11 §4.6); the clear holds 10 min.

*As built (#633):* the watchdog also raises `rate_limits_inactive` (subject `deployment`, detail
`state` and `nonCapableMembers`) for every organisation with a contact point `rateLimit` or an
email `digest`, and for the bootstrap organisation when `host_limits` is set, while the limits are
`deactivated`, or `pending` for 10 minutes (T16-015); it resolves when they are active.

*As built (ENT-019):* and `audit_copy_behind` (subject `org`, detail `since` and `reason`, never an address) for the
bootstrap organisation while the copy of the audit log has waited for more than an hour and the server that looks has seen
it stand at the same entry for 20 minutes; it resolves when it moves, or nothing waits that long.

#### T16-018 — Heartbeat through the whole pipeline
*Built by [#645](https://github.com/digitalis-io/pulsus-dash/issues/645) (part B of #577),
[ADR-0079](../adr/0079-heartbeat-synthetic-tick-outside-the-groups.md).*
**MUST** — For every org with a heartbeat contact point (`isHeartbeat`, one per org; and for the
deployment, [T19](T19-deployment.md) §4.6), an always-firing internal **Watchdog** MUST be ticked by
the alerting leader every 30 s as a synthetic rule (no `alert_rules` row) and MUST commit a fenced
`heartbeat` outbox event each tick in its own transaction. The dispatcher MUST turn a tick that is
still fresh (≤ 40 s) **at its enqueue statement's own clock** into the `@heartbeat` send schedule:
target-keyed jobs `P = 60 s − W` apart up to the tick + 65 s, outside every group, policy, silence
and pause; a delivery worker MUST never start a heartbeat send at or after its target + E (parked
jobs, strict expiry). There MUST be no side channel that pings the receiver directly, so stopping
the evaluator, the router, the workers or Postgres stops the heartbeat. Two arrivals are at most
60 s apart; the receiver's period SHOULD be 60 s and its grace 2 minutes.

*Capacity (#737, [ADR-0084](../adr/0084-leader-liveness-is-scheduler-progress.md)):* the
evaluator hands each heartbeat tick, without blocking, to a per-term **heartbeat writer**, which
commits on its own goroutines and never holds the evaluator's Work or Step. Each organisation has
at most one tick waiting, its newest (an older one not yet written is superseded), and one write in
flight, never older than one written; a waiting tick more than 40 s old when its write would start
is dropped (stale), never written; up to max(workers, 4) writes run at once, the organisation
written longest ago first, each in its own fenced transaction under the term's context. The
writer's throughput does not depend on the leader's cycle, so fresh heartbeats hold while
organisations × heartbeat transaction latency ÷ max(workers, 4) stays under 30 s. The bound does
not depend on the rule count: with 64 workers and the 2 s statement timeout as the worst latency,
960 organisations is the boundary (exactly 30 s), so fewer than 960 meet it, at §7's 2,000 rules as
at any other.

- **Interactive updates**: integrations with `update_in_place` (Slack `chat.update`, Teams card
  update, PagerDuty dedup key) edit the same message as the incident evolves (acked, origin found,
  resolved).

#### T16-028 — Test notifications
**MUST** — `POST …/contact-points/{uid}/integrations/{integration}/test` (the integration's uid,
never its index) MUST send a real notification marked "TEST" in title and body through the same
worker path (a `kind=test` delivery job; the API decrypts nothing, T16-022), and MUST answer by
start + the contact point's timeout with only an `outcome` (`success`, `failed`, `pending`), the
`job` id, the `latencyMs` of a started send, the endpoint's HTTP status, the content kind of its
response (one of `json`, `text`, `html`, `xml`, `other`, `none`; never the `Content-Type` text),
the response length in bytes, the result class (the `secrets.SendError` class,
[T18](T18-security.md) T18-030, or `not_sent`, `unknown`) and, for a test not sent or of unknown
outcome, a `reason` enum; it is recorded with `status='test'`. Once the job's COMMIT is issued the
answer at the deadline is `pending` with the job; before that the deadline answers 503
`test_timeout` and no job exists. The job's `expires_at` is absolute (the deadline minus 50 ms) and
the worker never sends a test job at or after it, so a test sends at most once and never after its
answer. At most one test per integration is pending (unexpired, or with a send in flight).
*(Revised 2026-12-03, #571: no response excerpt and no header text. Receiver body and header text
can carry a secret in any encoding, so neither is returned, logged or stored. Revised 2026-12-03,
#600: the integration uid, `outcome`, `job`, `latencyMs`, `reason`, the deadline and expiry rules
above.)*

*As built (#767), a refused destination:* a test that the egress policy refused (the send, or its
OAuth2 token request) answers class `internal` with `reason` `egress_mode`, `egress_scheme`,
`egress_host` or `egress_address`. Both address rules give `egress_address`, and neither a resolved
address nor any part of the destination is returned ([T18](T18-security.md) T18-021; a stored URL is
write-only, ALR-062). A refusal is not retried.

*As built (#763), the editor:* one form per integration kind from a registry; it writes only the
settings it owns, so templates, a kind without a form and unknown members go back as they were read.
A secret is shown as set, with `last4` when the API gives it, and is kept, replaced or cleared. A test
runs against the saved integration: with unsaved changes the editor saves first, and it says when the
form or the stored version changed while the test ran. The first contact point is offered as the
default, since without one nothing is delivered. Not built: last-7-day counts with the latest failure
(needs a new aggregate), and choosing or previewing a template in the editor.

### 4.10 Endpoint catalogue implementation tiers

The product tiers are those of [07](../product/07-alerting.md) Table 7.1: **v1 at M-UI4**, **v2 at
M-UI5**. Each endpoint is built either as a **native** Go package implementing `Notifier`, or as a
**recipe**: a declarative HTTP recipe (URL template, headers, auth, body template, success
predicate, dedup field) run by the generic webhook engine, shipped as data and versioned.

| Product tier | Build | Endpoints |
|---|---|---|
| **v1** (M-UI4) | Native | Slack app (buttons), Microsoft Teams (app; workflows webhook one-way, as built #755), Google Chat, PagerDuty Events v2 (one-way as built, #754), Atlassian JSM Operations, incident.io (one-way as built, #756), ServiceNow (incident + event management, CI linking; events go through the webhook, documented in #757; incidents are #833), Jira / JSM (create, comment, transition: one-way as built, #757), email (SMTP with TLS/auth, Amazon SES, SendGrid; HTML + text; digest mode), Pulsus PWA web push, generic Webhook (templated body, HMAC signing, mTLS, custom headers, OAuth2 client credentials), Alertmanager-compatible webhook, forwarding to an external Alertmanager (`POST /api/v2/alerts`), Kafka (pure-Go client) |
| **v1** (M-UI4) | Recipe | **Webhook-based chat**: presets of the generic webhook for chats that accept an incoming-webhook JSON body. The recipe engine itself ships at M-UI4 |
| **v2** (M-UI5) | Recipe | Mattermost, Cisco Webex, Discord, Telegram, Rocket.Chat, Zulip; DingTalk, WeCom, Feishu/Lark, LINE, Threema; Splunk On-Call, Rootly, FireHydrant, xMatters, Squadcast, Zenduty, Better Stack, other external on-call / incident tools; BMC Helix, Freshservice, Zendesk; Vonage SMS, Amazon SNS SMS; Pushover, ntfy; Sensu Go; status pages (Atlassian Statuspage, Better Stack, instatus — **draft only**); outbound webhook to an external AI agent carrying the RCA card |
| **v2** (M-UI5) | Native | Twilio SMS and voice with TTS and DTMF ack; MQTT; AWS SNS / EventBridge, GCP Pub/Sub, Azure Event Grid / Service Bus; Pulsus public status page (draft only); MCP push to an external agent; automation endpoints (GitHub Actions `repository_dispatch`, GitLab pipeline trigger, Rundeck / PagerDuty Process Automation, Ansible AWX/AAP, Argo Workflows, StackStorm), each executed through the action framework ([T18](T18-security.md) §4.7), with the result posted to the incident timeline |

- **Two-way sync** (`two_way` capability): PagerDuty, JSM Operations and incident.io (ack/resolve)
  and ServiceNow and Jira (ticket status ↔ incident status) at v1; the v2 paging and ITSM recipes
  declare it where the provider API allows.
- **PWA push** payloads are rendered on the server into the binary envelope of T20 (draft), so the
  service worker's `push` handler parses nothing and stays within its 50 ms budget (PRF-041). The
  envelope as built is `PDP1` v1 (§4.9, #662); T20 adopts it.
- **Existing contact point import** maps contact-point types 1:1 to whatever is available at import time and lists
  the rest as unmapped ([T11](T11-postgres-schema.md) §4.10, ALR-059).
- Automation at v1 uses the generic webhook as the action transport (ALR-080).

### 4.11 Template engine

**Decision: Go's own `text/template/parse` parser with an in-house executor over its parse tree**, in
package `internal/gotmpl` ([ADR-0015](../adr/0015-go-bff.md)). The parser gives exact Go template
syntax and error positions; the standard executor is not used because we need things it does not
give us:

1. A **redaction hook** at value-output time (T16-019).
2. **Execution budgets** (T16-020).
3. **Error positions** for the editor ([T09](T09-query-editors.md)) and live preview through the BFF
   (ALR-064).
4. Exact Alertmanager function set: `toUpper`, `toLower`, `title`, `join`, `match`,
   `reReplaceAll`, `safeHtml`, `stringSlice`, `date`, `tz`, plus the commonly used helpers of other existing alerting systems,
   and our additions (`causalSentence`, `lensLink`, `chartImage`, `truncate`).

Supported syntax: actions, pipelines, variables, `if/else if/else`, `range` (with `$i, $v`),
`with`, `define`/`template`/`block`, comparison and logic functions, `printf` (a defined subset of
verbs). Correctness is checked against a committed **differential corpus**: Alertmanager's and
other existing alerting systems' default templates plus imported customer templates, rendered once with Go's
`text/template` and stored as golden outputs (a CI fixture, not a shipped dependency). The data
model is Alertmanager's (`.Status`, `.Alerts`, `.GroupLabels`, `.CommonLabels`, `.ExternalURL`, …)
plus `.Incident` and `.RCA` (sentence, impact, origin, change, evidence links, confidence).

**Preview** (ALR-064) renders the same template for each target format: Slack blocks, Teams
Adaptive Card, email HTML and text, and SMS truncated to 160 characters with a `…` marker.

*As built (#573 part A):*

- **Packages.** `internal/gotmpl` executes `text/template/parse` trees in-house: the standard
  executor's semantics with `missingkey=zero`, node by node; a closed function set (the standard
  ones, the reference alerting set, `lensLink`, `causalSentence`, `truncate`, `chartImage`); no
  reflection, clock, file, network or environment access (depguard `gotmpl-sandbox`); time zones
  from an embedded copy and `toDate` in UTC, so a render is the same on every host. `now`, `since`
  and `call` parse and are refused (`forbidden`). `printf` is narrowed at parse: a literal format,
  the verbs `s d f v q x`, the flags `-` and `0`, a literal width and precision of at most 4096.
  `internal/notify/templates` holds the data model (adding `.FiringCount`, `.ResolvedCount`, `.AlertName`,
  `.Incident`, `.RCA`, `.Test`), the embedded defaults and the `Engine` that the delivery worker,
  the preview and the contact points' save check share. The differential corpus is written
  in-house (`golden:gotmpl-differential`), not taken from another system.
- **Injection.** The worker renders once, from the alerts the integration will send (its selection
  and `maxAlerts` first), into the stored body (ADR-0074); a retry or a schema-14 body is sent as
  stored. The webhook carries the title and text as `title` and `message`. A body over 4 MiB drops
  alerts and renders again over the alerts kept, at most seven rounds, then takes the longest
  prefix that fits with the worst-case title and message (round 8).
- **Overrides.** A contact point's `templates` (`{"title"?, "text"?}`, 1 to 16 384 bytes each) are
  checked at save (parse, forbidden forms, execution on a sample notification:
  `contact.templates.<member>.invalid` or `.budget`). At send, an override that fails falls back to
  the default and records its code in `delivery_jobs.template_fallback` and every row of the job.
- **Preview.** `POST /api/dash/v1/alerting/templates/preview` renders a fixed sample (one firing,
  one NoData, one resolved alert) for `email`, `slack`, `teams` or `webhook` under the organisation's
  policy, with the SMS cut at 160 characters and each override's error (code, line, column, at
  most 80 bytes of template source, never data). The template library is #628 part 1, below; the
  rule and past-firing preview (§5.1) is #628 part 2.
- **Defaults.** Title `● Firing (N): <.AlertName> · <severity>` (#776, below); text: the RCA card when present,
  then at most ten alerts with glyph, summary, times and `lensLink`, then `… and N more`; Slack
  text in chat markup with `<url|Open in Alert Lens>`; email HTML with the card and the alerts as
  tables. The push default (T16-027's 178 characters) is #630 part A, below.
- **Wiki markup (#757).** Jira renders the text as its own markup: its mode puts `\` before `[`, `{` and `!` of a
  value, and writes `]`, `|` and a `\` that would undo that as entities; inside a bare URL all of them are percent-encoded. So no value
  makes a link, a mention, an image or a macro, or changes the target of a link that a template writes around it. Punctuation at an address's end is text; an IPv6 host does not survive.
- **Markdown (#756).** incident.io renders the text as Markdown: its mode puts `\` before the bytes of a value that
  could start or close a link, an image, a tag, code or emphasis, or undo such an escape (`[`, `]`, `` ` ``, `*`; `<` before
  a letter, `/`, `!`, `?` or at the end; `_` unless inside a word; `\` before punctuation or at the end; `#` or `~~~` at the
  start), and makes a line break a space. In a bare URL `_` and `*` stay, so that it opens. Nothing else is escaped, so that an ordinary alert reads the same where a receiver shows the
  source; bare URLs stay.

*As built (#776):*

- **The name in the default title** is `.AlertName`, worked out once per notification over the
  alerts selected for sending: the group's `alertname` when it has one; else the `alertname` the
  alerts share, or that of the lead alert and ` + N more`, N counting the other names. The lead
  (`model.LeadAlert`) is an alert that is new to the receiver before one it knows (#783, below), then
  the one that started first, ties by name, then by fingerprint; a held
  member (its rule is paused) leads only when nothing else fires. The push link opens the lead, and
  every list shows it first but the webhook's payload and a pipeline notification's, which keep
  their order; a webhook's `maxAlerts` cuts resolved members first, then held, then known ones. A
  notification with a firing alert names only the rules that fire. The all-resolved payload carries
  the members its last row listed as firing, with their starts, so it has the name of that message's
  repeat; nothing is stored for it. The exceptions are a rule renamed while it fires, in a group that is not by
  `alertname` (its resolved message has the new name), and a rule paused at the last firing message
  and resumed before the end (it may lead again). The name passes the policy under the key `alertname` before it is cut to 200
  characters, as `.Incident.Title` now does. Without any name (one of only spaces is none) the title leaves its place out.
  Overrides are not changed, and `.GroupLabels.alertname` keeps its meaning.

*As built (#783):*

- **A new alert leads.** A firing alert is new for an integration until a delivered message to that
  integration has carried it as firing in its current run. The delivery worker decides it from the
  alert history (§4.7: `alert_notifications` with the job log's outcome `delivered`) just before it
  freezes a body, so a failed or superseded message has told nothing, and the answer survives a
  failover and does not depend on the group. A run is unbroken firing, NoData and Error; the
  dispatcher puts its start in the payload (`runStart`) when it is earlier than the alert's own.
  A held member, a test send, a heartbeat and a meta notification are never marked.
- **Wording.** ` (new)` follows the name when the lead is new, another firing alert is not and no known
  one has the same name, and never in a group by `alertname`. The lists show the lead, the other new
  alerts, then the rest, and in a mixed message a new one's line starts with `New · `. Templates read
  `.New` and `.NewCount`; the webhook sets `new` on the alert, in its own order. PagerDuty's summary
  follows the same rule, so it can change while an incident is open: a trigger after somebody resolved
  the incident there opens a new one, which must name what joined. The resolved title is unchanged.
- **The lookup** is one statement in a transaction of its own, before the freeze's and so before the
  organisation's group-key lock, within 1 s a pass of the load (a contact point saved meanwhile makes a
  second pass). A failure leaves the message unmarked (`alerting_new_lookup_failed`,
  `dash_alerting_new_lookup_failed_total`), never unsent. An all-resolved message does none. A message is
  frozen after the one before it was delivered (#772, §4.9), so what that one told is known.
- **In a digest** a run start that one member carries holds for the same episode in the others.
- **The marks are stored** in the job's payload in the transaction that stores the body, so the
  notification preview renders the message that was sent.

*As built (#630 part A):*

- **Composition.** The push is composed in Go (no push override) when the render input has a push
  base, into the stored body, so a retry keeps its window. Parts in display order: the title (the
  title slot's raw output), the RCA impact, `⊕ ` origin, `Δ ` change and the causal sentence,
  joined by ` · `, then one space and the compact link, never cut. CR, LF and TAB become spaces;
  each part is trimmed; an empty part is absent. Within 178 runes (171 on a test send, then
  `[TEST] `): the link is reserved; each present part reserves its separator, decoration and
  `min(runes, 8)` (else `push link unavailable`); the spare runes go to origin, change, impact,
  sentence, then title, each up to its length; a part given `n` runes keeps its first ⌈(n−1)/2⌉
  and last ⌊(n−1)/2⌋ runes around `…`.
- **The compact link** is `<server.public_url>/a/<rule uid>/<fingerprint>/<from>.<to>`: the
  lead alert (#776: the one the default title names), with the window fixed at render
  time in whole minutes since the epoch, lowercase base 36 (from = start − 1 h rounded down; to =
  the end, or the render time while firing, + 15 min rounded up). Six digits per end cover every
  minute to the year 6108, the codec's whole range, so the longest path is 74 runes. A test send
  and a meta notification (`@meta`) have no alert window and link `<base>/alerts/rules`; any other
  link that cannot be built is `push link unavailable`.
- **The base budget:** `MaxBase` = 178 − 7 (`[TEST] `) − 56 (the five parts' minimum: title 8;
  impact 3 + 8; origin 3 + 2 + 8; change 3 + 2 + 8; sentence 3 + 8) − 1 (the space) − 74 = 40, so
  `server.public_url` is at most 40 characters (T19-002).
- **The route.** `GET /a/{uid}/{fp}/{win}` (§5.1) reads only the rule and answers a relative 302
  to the Alert Lens with the link's window; it reads no episode or notification state, so the
  link outlives their cleanup.
- **Preview.** The template preview's outputs carry `push`, the sample's push rendered at
  2026-01-01T00:30Z with the sample URL as its base.

*As built (#795 part 1):*

- **Every link opens a page.** The addresses in messages stay (`/alerting/rules/<uid>` with or
  without `?fp&from&to`, `/a/…`, `/alerts/rules`), so sent messages work and the push budget holds. The
  client's router replaces each with a page: a link that names an alert (`fp`) with the alert's own (T16-043, below), a
  bare rule link with the rule's, else the rule list. One function names the page (`alertLinkPage`).
- **The alert of a link (#792 part 3).** The link's `from` is the start less 1 hour. The client asks the event list for
  the rule, the fingerprint and that millisecond, or the whole minute when it is a full one (a push rounds
  down), to the last page. The runs that begin there win over one that only holds it. One: its page; several: the
  history with them, to choose; one that is over gives way to the newest run when that fires and its messages still name
  this start (pause, damping); none: the rule's history at the link's range, and one text for an alert that is past
  retention, never was or is out of reach. So a link holds after the run ended and after the rule was
  changed or deleted, and neither the messages nor the push budget change.
- **The tenant** is the one that the rule queries (`spec.tenant`) when the reader has it, else the
  reader's default one: rules belong to the organisation, and the links carry no tenant.
- **A refused `/a/` link** keeps its status and has no `Location`; a browser gets the client document in
  place of the envelope, the same bytes for every refusal, and the app reads the rule itself. An unknown,
  deleted, unreadable or out-of-scope rule gives one text, which names nothing of the rule (T16-036).

*As built (#628 part 1):*

- **The library.** An organisation's `notification_templates` (T11 §4.6) are named Go template
  sources: an entry's name and every name it `define`s are templates that overrides and other
  entries call with `{{template "name" .}}`. The defaults and every entry compile into one
  immutable `gotmpl.Set`; an override joins it with `Set.With`. A library template runs in its
  caller's budget, output hook and escaping mode (T16-019, T16-020), so a call from a Slack text
  is chat markup and every value passes the policy. Limits: 100 entries, 65 536 bytes each and
  512 KiB per organisation.
- **The save check** is static; nothing executes (a fragment's dot may be one alert). A name
  matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$` and is not reserved: a default template's name, the
  prefixes `pulsus.`, `override.` and `defaults/`, and `html`. The body is 1 to 65 536 bytes of
  UTF-8 that parse with no forbidden form; its defines are neither reserved nor another entry's;
  every name it calls resolves in the defaults, the library or its own defines. The keys are
  `template.name.{invalid,reserved,taken}`, `template.define.{reserved,taken}`,
  `template.body.{invalid,unresolved}` and `template.limit.{count,size}` (422). A write is also
  refused (409 `template_in_use` with the referrers, at most 100 of each) when it would stop
  another entry's calls resolving or a saved override member compiling: joining the library with
  no non-empty template defined twice and every call resolving. So a define that would collide
  with an override's own is refused as a stranded call is. A contact point save checks its
  overrides against the stored library the same way (an unresolved call, even in a branch the
  sample never runs, is `contact.templates.<member>.invalid`).
- **Serialisation.** A transaction-scoped advisory lock on `'pulsus.tpllib:' ‖ org`: a library
  write takes it exclusively and reads the library and every saved override under it; a contact
  point save with overrides takes it shared from its library read to its commit. Neither commits a
  dangling reference. Lock order: contact point row → library (shared) → secrets → audit; a library
  write takes library → audit and no contact point row.
- **Versions and audit.** An entry is a mutable row (T11-005): its ETag is the strong
  `"<id>.<version>"`, the id new on each create, so a tag is never repeated after the entry is
  deleted and created again; PUT and DELETE match the name, id and version (else 409 `stale` with
  `current`). The stored body again is `changed: false`, writing nothing. Each write is audited
  `notification_template.create`, `.update` or `.delete` (T11-017), the diff carrying the body.
- **The render.** A job without a body reads the contact point and, when it has overrides, the
  library in one statement. For a kind with secrets, the secrets' snapshot comes first and the
  statement's contact point version must equal the snapshot's before the body is stored: a save
  between them makes the run take the snapshot again once, and a second save releases the claim
  with no attempt counted. The body therefore never pairs old overrides or library with new
  settings or secrets. A body that is stored already is sent as stored (ADR-0074 §4). The library
  is cached per organisation and the rows' (id, version), hex SHA-256 of the organisation and the
  pairs in id order, LRU past 512 libraries or 32 MiB of source. A library whose rows do not
  compile together is cached broken, logged `alerting_template_library_unusable` (organisation
  and code), and renders the defaults alone. A call to a template the set lacks fails the override
  with `exec`: the default renders and the fallback is flagged (T16-020).
- **Routes and preview.** The five routes of §5.1 (`alert.contact.read` for reads,
  `alert.contact.write` for writes); bodies are strict (an unknown or wrong-case member, or a
  malformed `If-Match`, is 400 `template.schema.invalid`) and at most 160 KiB. The template
  preview takes `library: {name, body} | null`, a draft that replaces or adds that entry for this
  preview only: checked as a save is, each issue is an error of `template: library` (`parse` and
  `forbidden` positioned, any other issue `forbidden` at 0) and the stored library renders
  (`ok: false`); a clean draft renders with an uncached compile of the library and the draft.

#### T16-019 — Redaction at output time
**MUST** — Every interpolated value, including AI-generated text in `.RCA`, MUST pass the org's
redaction pipeline ([T18](T18-security.md) §4.10) before it reaches any outbound payload, chart
title or push envelope. There MUST be no template function that bypasses it.

*As built (#572):* the hook is `redact.Policy.Apply(key, value)`, passed to `Notifier.Render`.
Every string the body carries from the notification, the contact point or the configuration
(label and annotation keys and values, group and common label and annotation keys and values,
the receiver, the external URL, the notification reason, and each alert's `generatorURL`) passes
it before the body is stored. The fixed-format, service-generated values are exempt, so a tenant
rule cannot break the wire format: the statuses (`firing`, `resolved`), the fingerprints (16 hex
of `labels_hash`), the times, the counts, the idempotency key and `groupKey` (below). Keys fail closed like
values; they are taken in sorted original order, and a redacted key equal to one already kept
gets the first free suffix `#2`, `#3`, …, so both are kept and the rendering is deterministic.
The webhook's `groupKey` is the lowercase hex HMAC-SHA256 of the internal group key under the
organisation's group key (32 random bytes per organisation, created on first use under an
organisation lock and sealed in the secret store as an organisation-owned secret; rotation is
#603), a service-generated value outside the policy: the internal key embeds group label names
and values, which a policy over the whole string could not mask per key, and an unkeyed hash
could be guessed from low-entropy values. A key the secret store cannot unseal fails the job
closed.

- **Coverage.** Every string derived from alert, rule, label, annotation, template or
  tenant-configured content passes the policy; only service-generated, fixed-format fields from
  non-tenant inputs are exempt. Each integration keeps the two closed lists (applied, exempt) in a
  test that fails on an unclassified field (`TestRenderFieldsClosed` for the webhook,
  `TestSlackFieldsClosed`, `TestEmailFieldsClosed`).
- **Slack and email (#574).** Their bodies carry only the engine's finished outputs (title, text,
  email's HTML fragment and the document's `<title>`) and fixed values. Email's one further
  exemption is `exemptMailboxAddresses`: the configured mailbox addresses in the envelope frame
  and in `From`, `To` and `Cc`, which the relay and the recipients need verbatim. Display names are
  accepted in settings and **never sent**, so no tenant text reaches a header except the
  (redacted) title, written as encoded words when it has non-ASCII, `=?` or a control character.
- **The policy** is the organisation's ([T18](T18-security.md) T18-024, #604): the built-in floor
  plus its saved document, read at the version of the render's transaction.
- **Fail closed.** An unusable policy (a stored document this server cannot use) or an `Apply`
  error ends the job `failed` with `redaction policy failed` and one decision row (attempt 0,
  `failed`, `error_class` `redaction`); nothing is stored or sent. A failed read of the policy
  retries the job under the backoff with `redaction policy unavailable` and keeps one decision row
  per job (attempt 0, `retrying`, `error_class` `redaction_unavailable`) whose time each failure
  refreshes, so the contact point's health counts it while reads fail; a later successful render
  marks it `redaction policy recovered`. Nothing is sent until a render succeeds, and the
  delivery lifetime still expires the job.
- **Templates** (#573). Redaction runs three times: over the data model (label and annotation
  keys and values, the receiver, the external URL, the reason and each generator URL; statuses,
  fingerprints and times exempt), over every action's value (the executor's output hook, before
  escaping), and over each finished output. A hook failure is the policy's failure, never a
  template fallback. The finishing order per output (limit `L`: 250 characters for the title, 160
  for the SMS preview, 256 KiB for the text and HTML; `P` = `[TEST] ` on a test send): normalise a
  title's line breaks; cut to `L − |P|`; add `P`; redact; if longer than `L`, replace with the
  redacted `P + [redacted-oversize]` (a failure or a result still over `L` fails closed); if `P`
  was lost, add it back (over `L`: `test marker could not be preserved`). `P` is exempt service
  text; every other stored byte is a policy result. The webhook's `title` and `message` are on its
  closed lists as rendered fields.
- **Push link (#630).** The push's parts pass the policy before they are measured. Its compact link
  MUST pass the policy unchanged, and the finished push MUST still end with it; otherwise the
  render fails with `push link could not be preserved` (test reason `redaction_failed`), recorded
  like a lost test marker. No other link is substituted.

#### T16-020 — Template budgets
**MUST** — A template execution MUST be bounded (10⁵ steps, 256 KiB output by default); exceeding
the budget fails the render with a position, and the dispatcher falls back to the default template
for that target, flagged in the delivery row.

*As built (#573):* each execution has one budget whose failures are their own codes: `steps`
(10⁵: one per node, iteration and visited element, plus ⌈len/1024⌉ per write), `output` (256 KiB),
`memory` (4 MiB cumulative including argument lists, a 256 KiB cap on any one value, 10 000
visited elements, regexes of at most 2 000 expanded nodes), `depth` (64
template calls, 32 levels of a walked value) and `deadline` (1 s backstop; 2 s for a render's
executions). **Total charging:** no built-in, data-model field, escaper or collection method
allocates except through the budget, charged before it allocates: copies charge a visit and the
element's deep size per element (a self-sharing list costs as if unshared), `printf` counts its
exact output before it writes it (with a 9 KiB scratch charged once), case mappers charge 3 bytes
per byte, `reReplaceAll` its worst case. The fallback is the worker's (no dispatcher change): the
code is stored with the body in `delivery_jobs.template_fallback` and copied to every attempt row;
a default that fails fails the job (`notification could not be rendered`).

#### T16-027 — Default templates carry the RCA card
**MUST** — Default templates MUST include impact, ⊕ probable origin, the change, the causal
sentence when present, a deep link into the Alert Lens carrying entity and window
(`lensLink`), and ack/silence buttons where the endpoint supports them. The default push body MUST
be ≤ 178 characters (ALR-065) and the default chat first line SHOULD fit a lock-screen preview
(SCN-007).

*As built (#573 part A):* the chat (webhook, Slack), email and webhook defaults carry the causal
sentence, impact, `⊕` origin and change when present, and each alert's `lensLink` with its window
(start − 1 h to end + 15 min, or `now`); the title starts with the state glyph and the firing
count, then names the rules that fire (#776, §4.11). Ack and silence buttons come with the interactive integrations.

*As built (#630 part A):* the push default is the title, the impact, `⊕` origin, `Δ` change and
the causal sentence, in that order, cut by priority (origin, change, impact, sentence, title; each
keeps at least 8 runes and its head and tail around `…`), and the compact link, never cut: at most
178 characters, 171 + `[TEST] ` on a test send. The link carries the alert's rule, fingerprint and
a window fixed at render time (start − 1 h to the end, or the render time while firing, + 15 min);
a test send and a meta notification link the rules page instead; no other substitute exists. The
push transport (Web Push) is #662.

*As built (#709):* the notification preview (ALR-013, ALR-064, ALR-099; §5.1) renders a rule's
firing with the worker's own code, `notify.Previewer`: the worker's `job.render` over an in-memory
job per integration, in one `REPEATABLE READ, READ ONLY` transaction that also reads the policy,
the routing (`policy.Service.SimulateTx`, the routed version) and the contact points and library
(`ContactPointForRender`). Nothing is written: no stored body, claim, attempt, audit or secret (the
group id is 64 zeros until the organisation's group key exists, `GroupIDIfPresent`).
- **A backtested firing** is the dispatcher's first notification of it (`dispatch.PreviewNotification`
  over `buildPayload`, the evaluator's labels hash of the series), for each routed receiver, or for
  one contact point with the first match's group fields. A draft renders with the members sent
  beside it, never `ParsePreview`'s placeholders. An `@incident` route's group key is the
  simulator's placeholder: a backtested firing has no incident.
- **A past job** renders its stored payload through the current templates for its own contact
  point only; the integration that sent it uses the stored idempotency key and carries the stored
  size and `body_hash` with `matches` (never the stored bytes).
- **A digest job** renders exactly the members its body carried: the one `k` whose deduplicated
  alerts of members `1..k` equal the frozen `alert_notifications` rows, cut before anything renders
  and packed with `packDigest(…, fixed = k)` (the worker's `prefixFits` bound, then the notifier's
  render; failing either is `digest_no_longer_fits`, never fewer members). Zero or several matching
  `k` answer `as_sent` (metadata only). Members after the prefix are never rendered.
- **Alerts of rules the caller cannot read** withhold the render (counted). An override that fell
  back is reported by member, code, position and `gotmpl.Message` through the policy; never its
  source. A body over `maxBody` is `too_large` (the worker fails the same render as before); the
  answer is at most 16 MiB, the rest `deferred`.

### 4.12 Server-side chart images

Images come from the **same wgpu renderer running natively and headless**
([T02](T02-vis-engine.md), [ADR-0003](../adr/0003-wgpu-rendering.md)): a render pool
(`pulsus-dash render-worker`, Vulkan where a GPU exists, `llvmpipe` otherwise) takes a vis spec plus
Arrow data (the rule's expression over the last hour with threshold and firing band) and returns a
PNG, 800 × 320 at 2×, from the Rust `pulsus-dash-render` binary called by the Go notifier (§0). Budget p95 ≤ 300 ms on `llvmpipe`; cached by `(rule,
fingerprint, eval_ts)`. Images are stored as artefacts (object storage when configured, else
Postgres, 7 days; [T11](T11-postgres-schema.md) §4.15) and referenced by a signed URL with a 7-day
expiry, or attached directly (email CID, Slack file upload) where the endpoint needs it. If
rendering exceeds 2 s the notification is sent without the image (ALR-066, SHOULD).

### 4.13 Interactive callbacks

#### T16-021 — Callbacks are verified and act as the linked user
**MUST** — Every inbound callback MUST be authenticated (provider signature or JWT, 5-minute replay
window), MUST be mapped to a Dash principal through `identity_links`, MUST be authorised as that
principal (`alert:ack`, `alert:silence`, `incident:assign`) and MUST be audited under it.
Unlinked or unauthorised users get an ephemeral reply and nothing changes.

- **Slack**: interactivity request URL `/hooks/slack/interactions`; the signing-secret HMAC
  (`v0:timestamp:body`) is verified; the Slack user is mapped to a Dash user by the linked identity
  (email via SCIM, or a one-time "link your account" flow); the action (`ack`, `silence 1h`,
  `assign`, `open RCA`) is applied and the message is updated in place to "ACK <name>", origin
  found, or Resolved (ALR-057).
- **Teams**: Adaptive Cards with `Action.Execute` delivered through a registered bot
  (`/hooks/teams/messages`, Bot Framework JWT validation). Workflow-webhook-only Teams
  integrations are one-way. Exact Teams app requirements are to be confirmed in M-UI4.
- **PagerDuty / JSM / incident.io**: ack/resolve sync both ways through their webhooks, keyed by
  the dedup key = incident id, applied within 10 s of the provider event (ALR-058).
- **ServiceNow / Jira**: ticket state changes arrive by webhook (or 30 s poll where webhooks are
  not available) and map to incident status; Dash status changes transition the ticket.
- **Service-account tokens** (automation) can ack and silence through the same API and are audited
  as the service account (ENT-002).

### 4.14 Migration to the PulsusDB ruler (R15)

When PulsusDB evaluates alerting rules ([R15](pulsusdb-requirements.md)):

1. **Compile**: Threshold (PromQL/LogQL) and SLO burn rules compile to standard rule-group YAML;
   entity templates compile to their vectorised form. Anomaly rules (they read the Postgres-backed
   `pulsus_anomaly_score`), TraceQL journey rules and composite rules stay in Dash (the PulsusDB
   ruler kinds are `logs` and `metrics` only, and it cannot read Dash's virtual sources).
2. **Shadow**: PulsusDB evaluates in parallel; Dash compares transitions per instance for 14 days.
3. **Cut over per rule kind**: PulsusDB notifies Dash's **Alertmanager-compatible receiver**
   (`/hooks/alertmanager`), and Dash derives transitions from the received alerts into
   `alert_transitions`, so routing, incidents, templates, delivery and history stay in Dash
   unchanged. The evaluator then only runs Dash-only kinds.

#### T16-024 — The UI does not expose the evaluator
**MUST** — No authoring screen or API field MAY depend on where a rule is evaluated; the evaluator
location appears only in rule evaluation health (ALR-004, ALR-047).

### 4.15 Alert-set feed for the seven views

All seven views of [07](../product/07-alerting.md) §5, the Lens header, chips, Home, the global
counter, the NOC wall and the mobile PWA render **one feed**: the live alert set filtered by Context
(tenant, environment, team, time) and the alert filter (severity, state, `show_silenced`,
`show_acked`).

- **Subscribe:** WS `alerts.subscribe {context, filter}` returns a snapshot as an Arrow record
  batch ([ADR-0005](../adr/0005-arrow-wire-format.md)), then deltas. One row per instance:
  `rule_uid, fp, entity_id, target_entity, state, flags, severity, health, stale_for, incident,
  role, value, threshold, state_since, owner_team, acked_by, silence_id, notify_status[],
  labels`, plus one row per incident: `incident, number, severity, origin_entity, care_score,
  unowned_since, alert_count, entity_ids`.
- **Derived fields:** `health` per T16-005 and T16-003 (NoData/Error → Unknown); `stale_for` is the
  age of the last sample for instances without data and keep-last ones (ALR-024 "stale 6 min");
  `target_entity` is the workload for workload-targeted rules, which the view expands to pods via
  [T12](T12-entity-catalogue.md) (ALR-031); `notify_status` is the latest status per integration from
  `notification_deliveries`; `care_score` follows [01a](../product/01a-audiences-and-perspectives.md)
  ordering and drives ranked lists and the NOC queue.
- **Containers** (region, cluster, segment cell, super-node, district) are aggregated in the
  browser from the entity hierarchy: worst `health`, distinct `incident` count and alert count, so
  every view switch is local and the morph needs no fetch. Filtering silenced instances out
  unless `show_silenced` is set (ALR-019) is applied in the feed, not hidden in the UI.
- **Size:** 100k instances ≈ 8 MB Arrow snapshot (dictionary-encoded labels), then deltas of
  changed rows only.
- **History** (ALR-021): `GET /alerting/state-at?t=&context=` returns the same snapshot shape as it
  was at `t` ([T11](T11-postgres-schema.md) §5.3); moving the time window into the past (header
  picker, or the Time Ribbon in Space views) switches the views to it and marks the page header
  "history". *As built (#666, the API):* `GET /alerting/state-at?t&rule…` answers JSON
  `{t, rows}`, feed rows as of `t` (no `value`, no `lastEvalAt`) of the non-normal instances of the
  rules created by `t` and not deleted at `t` that the caller may read, each rule authorised as its
  head was at `t` (T16-036). A row is the instance's opening row (state, since, timers, flags, data
  status, labels), the head's severity at `t`, and its episode's newest ack evidence in the window
  (a human row or a carry). The read is one READ ONLY snapshot (10 s statement timeout) over
  `[t − 48 h, t]`; pages of 1 000 rows are prepared in it and encoded after it. It answers `422`
  rather than a state it cannot prove: `outOfRetention` (before the later of the `alert_history`
  and `eval_health` floors + 48 h), `incomplete` with `beforeCoverage` (the replay coverage starts
  inside the window), `evaluatorGap` (a run over 21 h without a replay hour), `ruleGap` (a readable
  rule with such a run without an evaluated hour), `olderRelease` (an opening row of the previous
  release, without `state_since`), and `tooBroad` (over 1 000 000 window rows of the readable
  rules). `context=`, the Arrow snapshot, the counters and the client's history mode are not built
  yet.
- **Timeline** (ALR-039): per incident, the state intervals of its alerts from `ALERTS`, 📣 from
  `notification_deliveries`, ⚙ and ◆ from the change feed, on one axis.
- **Counters** pushed on the same socket: `my_unacked_incidents` (un-acked incidents of the
  caller's teams, ALR-042) and `context_firing_count` (firing alerts on the current Context's entity
  set and their dependencies, IA-018). Which one the chrome's `⚠ n` shows is a product decision
  (§13, T16-7); the feed serves both.

**v1 as built (#640).** The first feed is JSON over a WebSocket (`GET /api/dash/v1/alerting/feed`,
same-origin only, `alert.rule.read`, a full data scope): `alerts.subscribe {id, filter:
{ruleUids?}, resumeSeq?}` answers a snapshot of the live instances (state ≠ Normal) of the
readable live rules in frames of 500 rows (`seq`, `reset`, `resumed`, `last`; any size, streamed
under backpressure), then `alerts.delta {upsert, remove}` and `alerts.ack` frames. A row is the
part A `AlertInstance` without annotations and last notification (redacted labels, derived ack).
Every instance write NOTIFYs `dash_alert_feed` (a trigger, any writer, any release); each replica
LISTENs once, re-reads the changed keys in batches and fans them out. Each ack and unack is its
own `alerts.ack` frame in the organisation's commit-ordered seq (`alert_ack_log`), delivered page
by page before the batch's rows, so an ack and an unack never collapse into the row. A reconnect
resumes with `resumeSeq` (the frames after it when the log still holds them, then a snapshot), and
a dropped LISTEN or a pruned page resyncs. The Arrow snapshot, the Context filter, incident rows
and the counters come later; `alerts.ack` is the v1 form of `alert.flag`. Since #670 a snapshot
reads its live rows as spans of 5 000 rows in key order, read concurrently (4 per snapshot, 8 page
reads per replica), each page encoded outside its transaction, and sent by one consumer in key
order; `bench:alert-feed-100k` enforces the §7 alert feed budget.

**Incidents as built (#695 part 1).** The feed and the API serve the incident rows. A socket may
send `incidents.subscribe {id}` (the same id space and 16-subscription cap; `alerts.unsubscribe`
ends it) and gets `incidents.snapshot {id, reset, rows ≤ 500, last}` of every open incident visible
to the caller, read in pages of 500 (each in its own snapshot, no cap), then `incidents.delta {id,
upsert, remove: [INC-n]}` and `incidents.counters {id, myUnacked}`; errors are `alerts.error`. Every
write of `incidents` or `incident_alerts` NOTIFYs `dash_incident_feed` (`org:incident id`); a
member inserted or changing `active` also notifies its instance on `dash_alert_feed`, whose row
gains `incident` (`INC-n`, its newest active membership; never set by state-at). **Visibility and
derivation:** R is the members whose rule the caller may read and A its active ones; R empty is
hidden (never listed or sent; the unknown incident's 404). The list's status and window filters
apply to the derivation from R after the read check (a page scans at most 10 × limit). `id`, `number`, `ackedBy`, `ackedAt`
are stored; `status` is open iff A ≠ ∅, else resolved at R's latest `left_at` (`resolvedBy` then);
`severity` R's highest head severity; `openedAt`, `lastOnsetAt`, `lastActivityAt` over R;
`unownedSince` null when acked or A = ∅, else max(`unacked_at`, A's earliest `last_enter_at`);
`careScore` the interim score (open: w × (0.5 + 0.05 × min(\|A\|, 10)), w = 1.0, 0.7, 0.4, 0.2 for
SEV1 to SEV4; resolved 0); `alertCount` \|R\|, `activeAlertCount` \|A\|; `title` and `firstEntity`
R's earliest-joined member's (redacted); `originEntity` the entity of R's earliest-joined member
with role `origin` (redacted, absent when none; #693); `entityIds` R's redacted entities (≤ 50);
each detail member carries its `role` (`origin`, `victim`, `none`); `mergedInto` (the detail only)
names the survivor of a merged incident, which no list, snapshot or rule notice includes (#693). The stored severity, title, status, times and owner team never reach the wire.
Per subscription a **held set** keeps every visible open incident sent (its row hash, acked,
mine, its rules); a batch re-reads the changed incidents once per organisation and sends an upsert
only for an open row that differs, a held incident's resolved row once as it leaves the set (a
resolved incident never held is not sent), a remove for a held one no
longer visible, and the counter when `myUnacked` (unacked and the caller's, over the held set:
every incident until teams exist, D12) changes; a hidden member's change sends nothing. A rule
notice re-reads every open incident of the rule and every held one listing it. The detail's
**timeline** (ALR-039 data) is per member: state spans, acks and notifications over
`[openedAt − 15 min, resolvedAt or now]` (at most 7 days; > 500 or > 200 rows: truncated). Not
built: `context_firing_count`, the Context filter, the Arrow snapshot, and the client's incidents
room (#695 part 2).

#### T16-026 — Acks propagate within one second
**MUST** — An ack (or unack) from any view, the Alert Lens, the mobile card, Slack/Teams or a
paging integration MUST commit as an unfenced flag transition from any API replica (the ack
columns only, [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md)), reach every subscribed
feed as its own frame in commit order (`alerts.ack`, the v1 `alert.flag`) and the in-place chat
update within 1 s p95. It MUST be audited with the actor ([11](../product/11-enterprise.md)
ENT-017).

### 4.16 History views, ops metrics and hygiene

All computed from Postgres history and incidents; definitions are fixed here so reference
computations are testable.

| Measure | Definition |
|---|---|
| Fired count | Transitions with `to_state = 'firing' AND from_state <> 'firing'` in the window (entries into Firing; flag and data-status rows of a firing instance do not count) |
| Median duration | Median of `Firing → Resolved` interval lengths |
| MTTA | Per incident: first ack − `opened_at`; per rule: first ack − `fired_at`, over the Firing episodes that started in the window and were first acked before its end (the mean of first ack − the episode's start, from the human flag rows; `acked` is their count, #640) |
| MTTR | Per incident: `resolved_at − opened_at` |
| No-action firing | A firing episode that resolved with no ack, no action, no timeline note and no silence |
| Flap count | Flap onsets in the window: rows of either kind that set the `flapping` flag (bit 3) where it was clear (`flags_before & 8 = 0 AND flags_after & 8 <> 0`); the sixth change of a flapping run is usually a state row, so state rows count (#576) |
| Last evaluation | `alert_rules.last_eval_at` and status; missed ticks from `rule_eval_stats` |
| Pages per on-call shift | Delivered pages to paging integrations per shift; shifts from the synced paging schedule, else per calendar day |
| Out-of-hours pages | Pages outside the team's `working_hours` |
| Alerts per incident | Mean `incident_alerts` count per incident (the grouping ratio) |
| % actionable | Incidents with an ack and at least one of: action, timeline note, human resolution |
| Incident-hours (segment trends) | Σ `(resolved_at or now) − opened_at` per incident, attributed to the segment of its origin entity |

- **Rule history** (ALR-045): value (re-queried), state band from `ALERTS`, notifications from
  deliveries, ✎ markers from `alert_rule_versions` with diff summary and author, and the summary
  line above. **Per-instance grid** (ALR-047): `ALERTS` grouped by fingerprint.
- **Calendar heatmap** (ALR-048): `count(*)` of incidents by `date_trunc('day', opened_at)` and
  team or segment, 1 week to 1 year.
- **Transition explorer** (ALR-049): the `kind="alert_transition"` stream, paged by keyset; "top
  flapping rules" is an aggregate over the same window.
- **Incident archive** (ALR-052): full-text search over incidents and investigations, with
  root-cause category, origin, duration, impact, post-mortem and flight-recorder links.
- **Noise report** (ALR-082, M-UI5): a monthly singleton job per team writes `noise_reports` with
  the eight sections of [07](../product/07-alerting.md) §9 (no-action rules, flapping rules, rules
  that never fire, alerts without runbooks, uncovered tier-1 services from [T12](T12-entity-catalogue.md), failing
  contact points, silences re-created ≥ 3 times with the same matchers, alerts-per-incident trend).
  **One-click fixes** (ALR-083) open the rule editor with the change prefilled and its
  before/after backtest (§4.5).

### 4.17 Authoring paths, links and drift

Owner requirement (2026-11-30); product rules [07](../product/07-alerting.md) §4 (ALR-088 to
ALR-104); decision [ADR-0069](../adr/0069-alert-rules-own-their-queries-and-links.md). A rule made on
a panel and a rule made from a query are one entity. The spec (§5.3) gains an optional `links` list
and a typed `condition`. Nothing is added to the board spec.

```
 board save / delete / restore (boards module)          rule save (alerting module)
   └─ same tx: recompute alert_rule_links rows             └─ same tx: insert alert_rule_versions n+1,
      WHERE board_uid = $uid  (T16-032)                        rewrite alert_rule_links from spec.links,
                                                               compute rule_query_hash and link_state
 alerting leader ─────── loads spec WITHOUT links (T16-030) ── plans queries[] with vars, filters,
                                                               plan_step_ms (§4.2) ── state machine (§4.4)
 board page ── GET …/alerting/boards/{uid}/overlays?from&to (one request, T16-035)
            └─ WS alerts.subscribe {filter: {rule_uids}} for live badge and lane deltas (§4.15)
 Explore ──── GET …/alerting/explore/overlays?tenant&hash×4&from&to (the shown query, T16-035)
```

**Table 4.17a — Link state** (computed, never stored in the spec)

| State | Condition | Badge / list |
|---|---|---|
| `unverified` | Not yet checked against its board: the board's spec is of a newer schema than the server reads, or the row was written by the previous release; the link sweeper retries it (#579) | — |
| `inSync` | Board head has the panel and refs; panel hash = `source.queryHash` = rule hash | — |
| `drifted` · `panel` | Panel hash ≠ `source.queryHash`; rule hash = source | ≠ "Panel query changed since this alert was created" |
| `drifted` · `rule` | Rule hash ≠ source (rule edited, or pinned to a panel with another query); panel hash = source | ≠ "This chart shows a different query" |
| `drifted` · `both` | Both differ | ≠, both messages |
| `unlinked` · `boardDeleted` / `panelRemoved` / `refRemoved` / `boardMissing` | Board soft-deleted; panel id absent from the head; a linked ref absent; no board has the uid | "Unlinked · ‹reason›" in the list; nothing on any board |

**Table 4.17b — Lifecycle**

| Event | Rule spec | `alert_rule_links` | Evaluation |
|---|---|---|---|
| Add alert / Inspector / promote (ALR-089, ALR-090) | v1 with queries copied and one link (`origin: true`) | Row `inSync` | Starts |
| Panel query edited, board saved | Unchanged | `drifted · panel` | Unchanged |
| Re-sync (ALR-096) | v n+1: linked refs' texts from the board head; `source` = head version and hash | `inSync` | Re-planned from the new queries; instance state kept where fingerprints match |
| Pin (ALR-101) | v n+1 with one more link (`origin: false`) | New row, state by hash | Unchanged, state kept (T16-030) |
| Detach | v n+1 without the link | Row deleted | Unchanged, state kept |
| Panel removed / board deleted | Unchanged | `unlinked` | Unchanged |
| Board restored / panel restored | Unchanged | Recomputed | Unchanged |
| Panel or board duplicated | Unchanged | No new row (new panel ids) | Unchanged |

Detach uses its route, `DELETE …/rules/{uid}/links/{board}/{panel}` (#530, §5.3): a caller who can
read the rule sends `If-Match` and gets the save (200); a board editor who cannot read it detaches
by `board.write` alone, `If-Match` ignored (the current head), and gets 204 with no content. Pin
uses `POST …/rules/{uid}/links` (#579): an existing panel is linked with the given refs, source the
board head and the panel's hash; `newPanel` adds a `line` panel titled as the rule, showing the
closure of the condition ref (one query as `query`, more as `queries`), 12 × 8 at x 0 below the
last panel of the first section (else of the top-level panels), id `al-` and 8 characters of
`[a-z0-9]`, as the board's version n+1 (`board.update`; the board's ETag is not asked), and links
it with the condition ref. A client may still pin by saving the spec with only `links` changed
(`PUT …/rules/{uid}` with `If-Match`; #528): the same versioning, and the same T16-030 effect (no
evaluation change, state kept). A stale ETag re-applies the pin or detach to the current version,
never the old spec. *As built (#627):* the standalone rule editor pins, to an existing panel or a
new one, through `…/links` only: the link's state is the route's answer, so a pin to a panel of
another query reads `drifted · rule` from its first answer; a pin whose answer is lost is never
sent again (the rule is read again). It still detaches by saving `links`. Its backtest is the
alert drawer's (§4.5, one client hook for both): 7 d by default (else 1 d within the tick
limit), its handle committing the Condition's value with no new read, a Fired lane only for a
linked rule (its first link's board), and a condition the core cannot simulate shown with the
preview instead. Save paused is one create with `?paused=true` (§5.3). Re-sync (`…/resync`) replaces the language and text of each rule query whose
ref is in the panel's closure of the link's refs (a missing ref is appended with the panel query's data interval as its
`scrapeMs`, [ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md); a replaced one takes the panel's if that is longer), raises an expression's own `scrapeMs` to the largest of its inputs', and otherwise keeps `rate`,
`planStepMs`, `scrapeMs`, `vars`, `varAll`, `fanOut` and `filters`, and sets the link's source to the head; a
board variable the rule does not bind in a changed query is refused (`rule.resync.var.unbound`), and so is one that is the data interval of an
appended query (`rule.resync.interval.unbound`; a replaced one keeps its own if it has one, else it is refused too). A variable bound to an All (`varAll`, any pattern) that a query it brings uses
otherwise than as the whole value of a `=~` matcher is refused (`rule.resync.var.every`), unless the board still sends that pattern: the rule would watch other series. Compare says every
such refusal before, and names a linked rule narrower than the panel and a query that stays on a variable that has changed or gone. A new panel has the queries' data intervals.

**What holds after a re-sync** (#883). After a re-sync the rule watches everything that its panel shows of the linked queries, for the choice of variables it was made for,
or Compare says what it doesn't. A rule that could fire before never becomes silent through it: that is refused. From this follows:

- What counts is what the condition reads, not whether a text is new. A query is *brought* if its text is new, or if an expression with a new text names it now, itself or through others, and did not before.
- A brought query MUST NOT use an All that the board no longer sends otherwise than as a whole `=~`: that finds nothing, or only series without the label.
- The rate window follows the slowest input. A brought query takes the panel's data interval if that is longer, and so does one that stays when its expression loses the input with the longest interval.
- An interval that the rule can't know is never guessed: refused, unless the rule's query states its own. That word stands, and Compare says that slower data can be missed.
- What was as wrong before the re-sync as after is named, not refused: a refusal wouldn't help it.

Two limits: a pattern of its own can't be told from a text that was typed, and a fan-out's variable has its own rule (T16-034). `unit:alert-resync-random` checks the invariant.

The request MAY carry `expect {boardVersion, panelHash}`, the board head version and panel hash of
the drift the caller compared (#674): under the link lock, a drifted link whose head version or
panel hash is not `expect`'s is refused with `409 conflict`, `hint.reason` `panelChanged`, and
nothing is written; a link in sync is unchanged whatever `expect` says. Without a body the re-sync
copies whatever the head is. The client's Compare and Re-sync dialog always sends `expect`, with
the ETag of a rule head read together with the drift (equal ETags), and previews before and after
the exact spec it would save.

**Restore** (#682). A rule import whose document names a deleted rule's uid restores it under the
same id (uids stay unique, deleted rules included): version n+1 always (source `import`), the rule
live again and paused with a new pause span, its ETag and `eval_epoch` moved, audit
`alert_rule.import.restore`. Its instance rows are kept. The epoch fences the evaluator:

| Concern | Behaviour |
|---|---|
| State | Same id, the instance rows kept. A cache refresh that saw the delete gives the rule a new generation and reloads it; inside one refresh, the same generation, state from the rows |
| A tick that read the epoch before the restore committed | Each tick reads `(paused, eval_epoch)` as it starts (`RuleTickState`; a deleted rule is not paused); its marks carry the epoch, and `MarkEvaluated` moves a mark only while the rule's epoch is still it (it locks the chunk's rules in byte order of their uids, waits there on the restore, then checks), whatever the tick's time. `WriteEvalBatch` returns the rules whose mark did not move (`stale`); the commit drops their results and marks them dirty, so they are reloaded (rows and mark) before they run again |
| The first tick after the restore, paused or not | Reads the new epoch and `starts_fresh` (migration 52). It MUST first end every instance that is not Normal or was last told as something else, with one record to `paused` whatever damping says, and take its result from Normal: no timer, flap, hold or acknowledgement of before the deletion counts. It MUST NOT be of a time before `restored_at` (or a resume after that and before the tick, so that the tick settles the span), rounded up to a millisecond, which is by the database's clock: an earlier due tick is moved up to it, and while the evaluator's clock is behind it the rule has no due tick, so neither the frontier nor the idle mark (ADR-0084) waits. Nothing was missed |
| What was firing | Told again if its condition holds and `closeDeleted` had ended it; the same episode if it had not (a paused record holds an episode, the next one goes on with it or ends it) |
| Spans, `closeDeleted` | A paused restore opens a span. Episodes are ended at `deleted_at` if a deadline saw the deletion |
| Watchdog, event list | The restore is a reference time, as a resume |

A create under a deleted rule's uid (T11 §4.3) is a restore too, live or paused as asked, at the top of Shared, audited `alert_rule.restore`.

#### T16-030 — Links are not evaluation input
**MUST** — The evaluator, backtest, router and notifier MUST load the rule spec without `links`.
A version whose canonical spec differs from its predecessor only in `links`, `title` or
`annotations` MUST keep every instance's state, `active_at` and flags, and MUST NOT emit a
transition. Links MAY reach templates only as `.Rule.Links` (board and panel URLs, §4.11).

#### T16-031 — A rule owns its queries
**MUST** — A rule created from a panel MUST store the panel's refs needed by its condition (each
expression with the refs it names, T07 §4.14), the bound variables (`vars`), the board filters in
effect (`filters`), the panel's `plan_step_ms` and each query's data interval (`scrapeMs`, where it has one).
Evaluation MUST NOT read `boards` or
`board_versions`. Expression refs are expanded server-side by the v1 rule of
[T07](T07-scene-query-planner.md) §4.14, sharing `wire/fixtures/expressions/expand.json`.

#### T16-032 — Drift is a hash comparison in the save transaction
**MUST** — `queryHash` is SHA-256 over the canonical JSON (RFC 8785) of the linked refs and the refs
they name, sorted by ref, each `{ref, lang, text}` with `text` byte-exact; `legendFormat`, `vis`,
variables and filters are excluded. The rule save MUST rewrite the rule's `alert_rule_links` rows
and the board create, save, delete and restore MUST recompute the rows `WHERE org_id = $org AND
board_uid = $uid`, each in the same transaction as the head move, per Table 4.17a. Every writer of
a board's rows MUST first take that board's link lock (a transaction-scoped advisory lock on the
organisation and the uid), the distinct uids sorted, once per transaction, after its row locks and
before any board read for a state; each row records the board head it was computed from, and a
sweeper MUST recompute the rows whose recorded head is not the committed one (#579). An Explore viewport is
covered by a rule (ALR-040) when its query's hash equals the rule's hash for one ref: Explore hashes
its one query under each ref A–D (`[{ref, lang, text}]`, refs `[ref]`), and a rule is covered when
one of those equals the rule's hash of one of its refs, for the request's tenant binding (a rule
without a tenant: the organisation's first binding by slug, as the evaluator resolves it). Go
(`internal/alertlinks`) and TS (`client/src/alerts/links/`) share `wire/fixtures/alert-links/hash.json`.

#### T16-033 — Unlinking never deletes, pauses or copies
**MUST** — No board or panel operation MUST delete, pause, re-own or duplicate a rule, or change its
spec. Board and panel duplication MUST NOT create `alert_rule_links` rows. A permanently purged
board leaves its links `unlinked · boardDeleted` until a user detaches them. So does a deleted board whose uid is given to a new one: the links that rules had
to it MUST NOT bind to the new board until they are made anew; a link made after the deletion binds when the board comes (`board_gone`, T11 §4.3). A marked link keeps the `id` of the board it was made for, through saves of the rule too (`board_gone_id`), so that a board that is brought back gets
its own links again and no others. A link marked without a board counts as the returning board's only if the uid never was given to another one.

#### T16-034 — Variables are bound, or fanned out on one label
**MUST** — At save, every `$name` and `${name}` in the copied texts that is a board variable MUST be
recorded in `vars` with its values in effect (`bind`), and planned with them by `prom.Plan` as the
panel would be. `fanOut` MAY name one variable whose every use is the whole value of a positive
selector matcher (`label="$v"` or `label=~"$v"`, also `${v}`, in a PromQL selector or a LogQL stream
selector; negative matchers, surrounding text, line filters, label-filter stages and the top level
do not qualify): the evaluator plans it as `label=~"<the T07-031 regex rendering>"` (a `=` with
several values or All is written `=~`; one value keeps `=`), with the values or, for All, the stored
marker `fanOut.allValue` (the variable's `allValue`, else `.+`). The evaluator reads only the spec,
never the board. The save, and again the plan, MUST be refused with `rule.fanout.partialUse` when
another use exists; the save with `rule.fanout.tooMany` for a second fan-out, and
`rule.fanout.labelDropped` when the backtest's first chunk returns a series without the label.
A variable's board selection is stored as the board sends it (§5.3): literal values (`$__all` is a
literal) or All, its `varAll` marker holding the regex. An All of listed values (board spec v38, SRF-017) is stored as the marker
`.+` where every use in all of the panel's queries, not only those that the condition needs, is the whole value of a `=~` matcher
(`=` isn't enough here), else, or on request, as the listed values ([ALR-098](../product/07-alerting.md#alr-098--board-variables-are-bound-or-fanned-out-on-request)). Macros (`$__interval`, `$__rate_interval`, `$__range`) follow
`plan_step_ms` (§4.2).

#### T16-035 — Overlays are one read per board, filtered by permission
**MUST** — `GET …/alerting/boards/{uid}/overlays?from&to` (both required, ms, `from < to`, `to` at
most 1 min after now, at most 400 days, else `400 overlays.window.invalid`; an unknown or deleted
board `404`) MUST return every linked rule of the live board the caller can read (T16-036), once,
in uid order and without a cap: its uid, kind, `for`, redacted title (T16-019), severity, `paused`,
the head spec's condition verbatim (the client draws the chip), its query refs, every panel it is
linked to with the refs, link state and drift reason, its state (`paused`, else the worst live
state, else `normal`), live instance counts by state, and its proven history in `[from, to)`:
`spans` (≤ 200; past that the newest 199 behind one `unknown` span), `steps` of the firing count
(`null` where unproven; ≤ 1 000), `onset` and `resolved` `marks` (≤ 200), `problemKeys` with
`problem` `exact` or `unknown`, and `truncated` when a cap was hit (an output cap, the window
scan's cut or the boundary scan's overflow). Each batch of linked rules
MUST pass the rule read filter before any other read of them; rules the caller cannot read MUST be
absent from rows, counts and `truncated`. A restricted data scope MUST answer `200 {rules: []}`.
The read is one `READ ONLY REPEATABLE READ` snapshot with a 5 s statement timeout; `503` as the
history routes. Its weak ETag MUST be computed after the scope, the rule filter and the redaction
have produced the body, and `304` answered only when that fresh tag matches `If-None-Match`. While
the client reads a new window of the board it keeps the last answer where that covers the window but for its last minute, which is Unknown, so a refresh moves no
chart; over time that wasn't read it draws nothing, and a failed read hides every rule at once (#856).

**Explore** (#647): `GET …/alerting/explore/overlays?tenant&hash&from&to` (`x-permission:
alert.rule.read`) checks, in order, the tenant (`400 tenant.invalid`), the window (as above), one to
four `hash` values of `^sha256:[0-9a-f]{64}$`, duplicates folded (else `400 overlays.hash.invalid`
at `/hash`), and the binding (`404` for an unknown tenant). In the same kind of snapshot it scans
every live rule head by id, 500 a batch, hashes each rule's refs (T16-032; a rule whose queries do
not decode is skipped), keeps the matches whose tenant (a tenantless rule: the first binding by
slug) is the request's, passes them through the rule read filter in chunks of 500 before any read
of their counts, instances or history, and answers every readable match in uid order without a cap
as `{tenant, from, to, rules}`: each rule the board read's image above with exactly one synthetic
panel `{panel: "explore", refs: <matched refs, asc>, link: {state: inSync}}`, never any query text,
with the same caps, redaction, restricted-scope answer, `503` reasons and ETag order. The client
reads only the query of the displayed result while it is the URL's query and the chart is in 2D and has a time axis (#856: line, bars, heatmap,
state timeline; a bar chart and a pie, planned as a line, for their badge),
keyed by tenant, scope epoch, language, the hash of ref A and the window, polled every 15 s and
failing closed; nothing is read per keystroke, and a pending or failed run of another query hides
every rule. A rule matched on a ref its condition does not compare draws its lane, tint and marks
but no line, and its lane options and list row name the condition's query ("Threshold on query C").

**Evidence** (what the history may claim; #526): the proven start `s` is `from`, or the
`alert_history` floor when later, and `[from, s)` is `unknown` (a floor at or after `to` makes the
whole window one `unknown` span, steps `null`, no marks). Each instance's state just before the
proven start is its first window row's from-state, else its first row at or after `to` (either
kind; this covers instances evicted since), else its live row when that row was current then.
Window rows are read newest first up to 5 001: past the cap the oldest kept time `c` cuts the
window, `[from, c]` is `unknown` and nothing at `c` makes a mark. The scan after `to` reads up to
5 001 rows: when it overflows, unseen instances may exist, so time without full proof is
unconstrained (steps `null`; the lane `firing` where a proven instance fires, else `unknown`). The
lane takes, at each instant, the worst of firing, error, nodata, pending, silenced, maintenance;
equal neighbours join. A span reaching `to` is open only when `to` is within a minute of now, the
scan after `to` was complete and no instance has a row at or after `to`. An `onset` is a proven 0
becoming ≥ 1 firing; a `resolved` a proven ≥ 1 becoming 0 where every row leaving firing goes to
`resolved` or `normal`; flags, clipping and caps never make marks. Any cap, the cut, an overflow or
a late start makes `problem` `unknown`; otherwise `problemKeys` are the raw `labels_hash` of every
instance with a proven firing, silenced or maintenance segment.

The board reads it once per window through its query cache and polls it every 15 s until the
§4.15 feed (#640) replaces the poll; its first failure hides every badge, row and overlay (fail
closed). Live changes then come from the §4.15 feed filtered by `rule_uids`.

**Overlay drawing** (the client, [T27](T27-time-series-style-axes-and-overlays.md) T27-013): the
alert line takes the rule's condition value on the left axis; a range rule two lines and a band;
the alert lane per rule, at most three lanes and a "+n" lane; ⚠ at Firing onsets and ✓ at
Resolved; a series whose labels equal a firing instance's labels, ignoring `alertname`, the rule's
own labels and `entity_id`, is a problem series (T27-009).

**Inline editor** (ALR-095): the drawer edits a draft spec held in the board page store. The
enlarged panel requests `POST …/alerting/backtest` (§4.5) for the draft and passes the result and the
draft condition to the chart as overlays, so the backtest is drawn by the same chart. The handle is
the VIZ-059 threshold gesture; its value change re-runs the TS state machine only (§4.5 step 2).
*As built (#527 part A):* the panel's alert window (the kit's workspace window): the panel's own
chart on the left, kept running, and a 400 px drawer on the right (link chip with the board version
seen, entity chip, condition, the bound variables read only, "Only this series", details,
notifications, rows; Save, Mod+S; Esc and Cancel drop the draft without a prompt). The draft is the
window's own state. A save whose answer is not known freezes the draft and its Idempotency-Key in
memory; a retry resends them only within 23 h of the first send on both the monotonic and the wall
clock (and while they agree to within an hour), else the outcome is "could not confirm" with Check
alerts; a 409 whose current spec is the one sent is that save's success. *As built (#673):* the
window's chart is the rule's backtest (§4.5.1) over 1, 7 or 30 days ending when the window opened,
drawn in the panel's kind and style when it is a line or bars (an `auto` panel's resolved kind),
else as a line in the panel's unit and colours captioned "Backtest shown over time"; a DOM layer
over the plot ([T27](T27-time-series-style-axes-and-overlays.md) T27-013 (d)) draws the alert line
with its handle (keys step 1 % of the axis span, Shift 10 %; a drag snaps to a hundredth of it and
commits on release), and under the plot a 12 px lane of the rule's own firing spans (edit) and one
of when the draft would have fired, with a text table. The drawer shows the switcher of the panel's
linked rules (a dirty draft asks first) and the four figures. A change of the threshold, `for`,
keep firing, severity, routing or notify re-simulates; only the query, interval, filters and window
read again. Drag-to-create: a board line or bars panel's display threshold steps carry handles that
open the window seeded at the dragged value and the thresholds' direction; the board is not
changed.

**Promotion** (ALR-090): one draft per display threshold step; the dialog posts them with one
`POST …/alerting/rules/batch` that creates all or none. *As built (#527 part A):* the drafts are
built in the client from a seed (the series, its `entity_id`, the window, a threshold over the
visible values) and the panel (`draftFromPanel`: every ref at `max(1000, the run's step)`, the
variables as the panel sends them (T16-034), the board's filters; the save keeps the closure of the
condition's ref and links the panel at the board version seen with the panel's query hash). Every
step but Watch is checked; Failing SEV1, Degraded SEV2, Watch SEV4; title "‹panel› · ‹label or
state› ‹above|below› ‹value›". `rules/prefill` is not used for promotion or the panel entries; it
stays the route for entity, SLO and owner prefill (ALR-001, ALR-015, T12). *As built (#673):* the
dialog shows one backtest chart of the chosen ref (one read, one engine) with one rule per checked
step (the dialog's For), each with its alert line and handle (a drag moves that step only), its own
labelled lane in step order (no merging; the lanes host grows 12 px a lane) and "would fire n×" on
its row. The Re-sync window's before and after cards each show the four figures of the head's and
the re-synced spec (each query in its own language) over 7 days on the rule's grid (ALR-096 AC 3).

## 5. Interfaces

### 5.1 HTTP and WS

| Interface | Purpose |
|---|---|
| `GET/POST/PUT /api/dash/v1/alerting/rules`, `…/rules/{id}/versions` | CRUD, versions (JSON; T11 versioning). A create may carry an `Idempotency-Key` (#629; 1–255 visible ASCII characters): the organisation's key is kept 24 h with the SHA-256 of the canonical spec; the create's 201 answer (uid, ETag, body) is stored with it in the create's transaction, and a repeat with the same spec writes nothing and answers that 201 verbatim with `Idempotent-Replayed: true`, even after the rule is edited or deleted, to a caller with `alert.rule.read` on the stored rule (live or deleted; #530), otherwise 403 `forbidden` with `reason: idempotency_replay_forbidden` and no body, uid or ETag (#527; was 422); another spec (or the other `paused` flag, #627, §5.3), or a key a batch holds live, is 422 `idempotency_key_reused`; the key's advisory lock is taken first, so concurrent repeats wait and replay (T11 §4.6 `alert_rule_idempotency`) |
| `POST /api/dash/v1/alerting/rules/batch` | 1 to 8 specs created in one transaction, all or none (#527, ALR-090): each spec checked as a create (fields at `/rules/<i>/spec`, a link's board at `/rules/<i>/spec/links/<j>/board`), 201 `{rules}` in request order without `ETag` or `Location`. Keyed as a create in its own table (T11 §4.6 `alert_rule_batch_idempotency`; hash of `batch\n[` and the canonical specs in order): a replay to a caller who can read every rule it made, else 403 `idempotency_replay_forbidden`; other specs, or a key a create holds live, 422. Both creates take the key's advisory lock before reading either table |
| `POST /api/dash/v1/alerting/rules/prefill` | `{viewport query, entity, context, source?: {board, panel, refs, vars, filters}, promote?: {ref, steps}}` → draft rule (one per step when promoting) with kind (SLO burn if the entity has an SLO), suggested threshold from the visible data, route from owner, runbook and, with `source`, the link of §4.17. *#527:* the panel entries and promotion build their drafts in the client (§4.17); this route stays for entity, SLO and owner prefill (ALR-001, ALR-015, T12) |
| `POST /api/dash/v1/alerting/rules/preview` | `{draft, from, to}` → the draft's condition ref planned as a tick of the saved rule (the evaluator's planner, `PlanWith`, in the interactive class) and run as a range query on the exact grid of the planned step (`planned`, `window`, range frames). No verdict; the backtest is `…/alerting/backtest`. `alert.rule.write`; at most 256 KiB, 7 d steps and 11 000 steps; every refusal before the run makes no PulsusDB call (#528) |
| `POST /api/dash/v1/alerting/rules/blast-radius` | Template → instantiation count + currently-breaching list |
| `POST /api/dash/v1/alerting/backtest` | One chunk (§4.5.1, #578): `{draft, ownerTeam, from, to, ruleUid?, pastMs?}` → the draft's condition ref planned as the preview's and read on the rule's grid (the saved rule's offset grid, else the epoch grid), shifted back by `pastMs`; DSF or the range JSON body, at most 10 000 points and 500 series (`backtest.series_cap`); a chunk with no tick 200 `{"ticks":0}` with `X-Pulsus-Ticks: 0`. `alert.rule.write` on the owner team; `PriorityBacktest` (T16-010); every refusal before the read makes no PulsusDB call |
| `POST /api/dash/v1/alerting/backtest/context` | `{ownerTeam, title, severity, labels?, series: [{labels}] (1 to 501), from, to}` → `{groups: [{key, waitMs, intervalMs, repeatMs}], seriesGroups, policyVersion, history}`: each series routed through the routed policy version, the incident history of their entities (`{available:false}` until #678). `alert.rule.write` on the owner team |
| `POST /api/dash/v1/alerting/preview` | The notification preview (#709, §4.11; `alert.rule.read`, `alert.contact.read`; `Cache-Control: no-store`): `{rule: {uid?, draft?, ownerTeam?, title?, severity?, labels?, annotations?, notify?}, firing: {job} \| {backtest: {labels, startMs}}, contactPoint?, integration?: {contactPoint, uid}}`. A draft carries its owner team, title and severity (and optionally labels, annotations, notify) beside it, as `backtest/context` does: they render and route it, and `alert.rule.write` on the owner team is required (403 `request_access {owner_team}`); a uid alone takes no such member (`field.unexpected`). A past job takes `{uid}` only (400 `preview.draft.jobFrozen`) and renders for its own contact point (another is 400 `preview.contactPoint.jobFixed`). → `{renderedAt, identity, notify, source, status, alerts, policyVersion, groupIdPlaceholder, truncated, targets: [{routeId, routePath, contactPoint, integrations: [{uid, kind, status, reason, sent, withheld, members, fallback, stored, errors, kept, truncated, size, sha256, payload}]}]}`; statuses `rendered`, `as_sent`, `too_large`, `deferred`, `withheld`, `failed`, `disabled`, `unsupported`, `settings_invalid`; a payload ≤ 4 MiB, the answer ≤ 16 MiB serialized (the rest `deferred`, fetched with `integration` as a new preview: 400 `preview.integration.notEligible` when the pair is not eligible in that snapshot). 404 `/rule/uid`, `/firing/job` (hint `notification_expired`, `contact_point_deleted`), `/contactPoint`; 503 `redaction_policy_failed`, `store_unavailable` |
| `POST /api/dash/v1/alerting/templates/preview` | `{kind, templates, library?}` → the sample notification rendered for the kind under the organisation's policy: title, text, HTML, a 160-character SMS cut, the push (#630), and each override's error with its position (#573); `library` is a draft library entry for this preview only (#628) |
| `GET, POST /api/dash/v1/alerting/notification-templates`; `GET, PUT, DELETE …/notification-templates/{name}` | The organisation's template library (#628 part 1, §4.11): list, create (201, `ETag` `"<id>.<version>"`), read with `defines`, `calls` and `usedBy`, save under `If-Match` (`changed`), delete; 409 `template_exists`, `stale` with `current`, or `template_in_use` with `refs` |
| `GET /a/{uid}/{fp}/{win}` | A push's compact link (#630; `alert.rule.read`): reads only the rule, in the caller's organisation and through the rule read filter (a rule unknown, in another organisation or filtered is the same 404); a relative 302 to the Alert Lens with the link's fixed window (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`); only the 302 has a `Location`; a refused HTML navigation gets the client document with the refusal's status (#795) |
| `POST /api/dash/v1/alerting/routing/destinations` | Where the rules' alerts go, and what a draft policy moves (#764, §4.8.4) |
| `POST /api/dash/v1/alerting/routing/simulate` | Route simulator; each match and step carries `at`, its place in the tree (#764); each match carries `ownerOfOrigin` (#703: `receiver` is then the fallback, §4.8.2); `sources?` and the answer's `inhibition` (#635, §4.8.3) |
| `POST /api/dash/v1/alerting/notification-policy/import?dryRun`, `GET …/notification-policy/export?version` | YAML route-block import (dry run `alert.policy.read`, commit `alert.policy.write` with `If-Match`; 400 `policy.import.yaml` with the line, 413, 415, 422 fields with lines) and export (#635, §4.8.3) |
| `GET /api/dash/v1/alerting/instances?rule&state&labels&limit&cursor` | The current instances of live rules (#576 part A): the rule's uid and redacted title, state, flags, data status, value, redacted labels; opaque instance ids and encrypted cursors under the organisation's instance key; label filters on the redacted labels; weak ETag |
| `GET /api/dash/v1/alerting/events?from&to&state&severity&rule&labels&q&fp&limit&cursor` | The alert events that overlap the range, of the rules the caller can read, deleted ones too (#792, T16-043): `state` `firing`, `resolved`, `interrupted`, `nodata`, `error`; `limit` 1–200 (50); at most 5 000 rows or 1 s a page, then `searchedTo` with a cursor; the first page's `firingNow`, `historyFrom`, `gaps`, `gapsKnownFrom`, `staleSince`, `overdue`, `noRules`; weak ETag |
| `GET …/alerting/events/{rule}/{instance}/{at}` and `…/series?from&to` | One event by its address (T16-043), with its log (≤ 500 rows), its rule's condition then and texts now, the readable linked panels, the events beside it, `stale`, `canAck`; and its series, as the rule preview answers. `GET …/rules/{uid}/notifications?instance&event` lists its messages with `startsAt`, `skipped` and `toldBefore`; `POST …/ack` and `/unack` take `since` (409 `alerts.ack.moved`) (#792) |
| `GET /api/dash/v1/alerting/rules/{uid}/instances/{instance}` | One instance with its last notification (#576 part A) |
| `POST /api/dash/v1/alerting/rules/{uid}/instances/{instance}/{ack,unack}` | Ack or unack one instance in its current episode (#640; `alert.ack`, no body): 200 the instance as a read shows it (already so: nothing written); 409 `alerts.ack.notActive` outside Firing, NoData and Error; 403 a restricted scope; 404; 503 (a lock wait over 1 s is `query_timeout`) |
| `GET /api/dash/v1/alerting/feed` (WebSocket) | The live alert-set feed, v1 JSON (§4.15; #640): `alerts.subscribe {id, filter: {ruleUids?}, resumeSeq?}`, snapshots, deltas and `alerts.ack` frames; same-origin, 1 000 sockets per replica, 16 subscriptions per socket |
| `GET /api/dash/v1/alerting/push/vapid-key` | The organisation's VAPID public key (#662; `alert.contact.read`): `{publicKey}`, 87 base64url characters, created on first use; `Cache-Control: private, no-cache` (#603: the key can be replaced after a KEK loss); 503 `secret_store_unconfigured` without a KEK |
| `GET /api/dash/v1/alerting/status` | T16-039: leader, members, lease, clock offset, tick and outbox health; any replica, from Postgres |
| `GET /api/dash/v1/alerting/state-at?t&rule` | The state at a past time (#666, §4.15): `{t, rows}` of feed rows as of `t`; `rule` ≤ 50; 400 `alerts.query.t.invalid` (absent, repeated, not epoch ms, after now + 1 min) and `alerts.query.rule.invalid`; 422 `alerts.stateAt.outOfRetention` (`hint.oldest`), `alerts.stateAt.incomplete` (`hint.reason`), `alerts.stateAt.tooBroad`; 403 a restricted scope; 503 as the history routes; `alert.rule.read`, `Cache-Control: no-store`, streamed (a failure after the first byte aborts the connection) |
| `GET /api/dash/v1/alerting/incidents?status&from&to&limit&cursor` | The incidents visible to the caller (#695 part 1, §4.15): number descending, the derived status (`open` default, `resolved`, `all`), `limit` 1–200 (default 50), a cursor bound to status and window; `alert.rule.read`; 400 `alerts.query.<param>.invalid`, `history.cursor.invalid`; 403 a restricted scope; 503 as the history routes |
| `GET /api/dash/v1/alerting/incidents/{id}` | One incident (`INC-n`) with at most 200 members of R and their lanes (ALR-039 data); a malformed id, an unknown, another organisation's or a hidden incident is one 404 |
| `POST /api/dash/v1/alerting/incidents/{id}/{ack,unack,resolve}` | #695 part 1 (`alert.ack`, no body; 200 the incident as the write's transaction reads it; one audit event each): ack (409 `alerts.incident.notOpen` when resolved for the caller), unack, resolve (403 `forbidden` `incident.partialRead` after the 404 when a member's rule is unreadable; waits at most 1 s for a grouper visit, else 503 `query_timeout`); an incident ack acks no member |
| `POST /api/dash/v1/alerting/incidents/{id}/{assign,merge,split,escalate}`, bulk variants | List and mobile actions (merge and split: #695 part 3) |
| `GET/POST /api/dash/v1/alerting/silences`, `POST …/silences/preview`, `GET …/silences/labels`, `GET/PUT …/silences/{uid}`, `POST …/{uid}/{end,extend}` | Silences ([ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md), §4.8): reads `alert.rule.read`, the rest `alert.silence` (Responder). The uid may be the caller's (409 `silence.uid.taken`); `PUT` needs `If-Match` (409 `stale` with `current`), an end and an extension take it; 409 `silence.confirm` with the counts; 400 and 422 name the code and the place; 503 when the lock is not free within 2 s, nothing written. Audited as `silence.create`, `.update`, `.extend`, `.end` |
| `POST /api/dash/v1/alerting/escalation-chains` | Not built |
| `GET/POST /api/dash/v1/alerting/contact-points`, `GET/PUT/DELETE …/contact-points/{uid}` | Contact point CRUD (#600): write-only secret slots (`SecretInput` in, `SecretStatus` out), `If-Match` on save and delete, soft delete; the uid of a deleted one can be used again (T11 §4.3); `managedBy` on a read and a list item, and a list item's `routeCount`, the routes its used-by lists (#763; absent while the policy cannot be read) |
| `POST /api/dash/v1/alerting/contact-points/{uid}/roles/{role}` | Moves the default, fallback or heartbeat role from the holder the caller was shown (`from`) in one transaction (#764): no read sees none or two; another holder is 409 `holder_changed`, a repeat `changed: false`, a provisioned contact point 409 |
| `POST /api/dash/v1/alerting/contact-points/{uid}/integrations/{integration}/test`, `GET …/{uid}/used-by` | Real test send (T16-028); blast radius (#635, §4.8.3: routes, rules by basis, scope, digest); `DELETE …/{uid}?confirm=` of a contact point routes use: 403 `org_wide_required`, 428 `confirm_required`, 409 `used_by_changed` |
| `GET /api/dash/v1/alerting/rules/{uid}/history?from&to&instance&kind&limit&cursor` | A rule's transitions newest first in a window (default 24 h, at most 400 d, carried in the cursor), the window's summary (fired, flaps, last evaluation, acked and MTTA, #640) on the first page; deleted rules by uid with `rule.deleted` (#576 part A, ALR-045, ALR-047) |
| `GET /api/dash/v1/alerting/rules/{uid}/notifications?from&to&instance&limit&cursor` | What was sent per alert: the frozen jobs' members with their integration and outcome (#576 part A, ALR-068) |
| `GET /api/dash/v1/alerting/jobs/{job}/attempts?limit&cursor` | A frozen notification job's sends (attempt ≥ 1), oldest first (#576 part A, T16-016) |
| `GET /api/dash/v1/alerting/ops-metrics`, `/alerting/noise-report` | §4.16 |
| `/api/dash/v1/prom/api/v1/*` | Prometheus-compatible read of virtual series (ALR-086) |
| `/hooks/slack/*`, `/hooks/teams/*`, `/hooks/pagerduty`, `/hooks/jsm`, `/hooks/incidentio`, `/hooks/servicenow`, `/hooks/jira`, `/hooks/alertmanager` | Inbound callbacks |
| Bus out | `alert.transition`, `alert.flag`, `incident.created/updated` (T15, T17, T12 health) |
| Bus in | `rca.stage1.ready` (T15), `catalogue.diff` (T12, template coverage) |

### 5.2 Cross-doc interfaces

| Counterpart | Interface | Assumption |
|---|---|---|
| [T06](T06-bff-architecture.md) | Modules `dash-alerting` (evaluator, grouper), `dash-notify` (dispatcher, workers); lease primitive | T06 maps modules to roles; leases are Postgres-based either way |
| [T07](T07-scene-query-planner.md) | Budget classes `alerting` (top priority) and `backtest` (interactive); virtual sources for `ALERTS`, `ALERTS_FOR_STATE`, `pulsus_anomaly_score`, `{source="pulsus-dash"}` | T07 implements the resolver over `HistoryRepo` with the §4.7 label contract |
| [T12](T12-entity-catalogue.md) | `view`, `selector_for`, ownership, freshness, workload → pods | |
| T15 (draft) | `rca.stage1.ready`; stage-1 explained set used in grouping | Stage 1 < 5 s (AI-002) |
| T17 (draft) | Incident timeline events (transitions, notifications, acks); Slack/Teams thread ids per incident | T17 owns channel mirroring |
| [T02](T02-vis-engine.md) | Native headless renderer `render(spec, arrow) -> Png` | |
| T10 (draft) | Rule owner's scope for evaluation queries; permissions `alert:*`; identity links | |
| [T18](T18-security.md) | Secrets (write-only, Vault refs); `dash-egress`; redaction; action framework for automation endpoints | |
| [T11](T11-postgres-schema.md) | All tables in §6 | T11 holds DDL |
| [T09](T09-query-editors.md) | Template editor gets errors and preview from the BFF (`internal/gotmpl`) | |
| T20 (draft) | Push envelope format; ack/silence/escalate API | |

### 5.3 Rule spec, links and routes (OpenAPI)

Design only: these components and paths go into `api/openapi.yaml` with the implementation issues,
in its style (`x-permission` per operation, T06-023; `ErrorEnvelope` errors). The same JSON Schema
is the YAML `spec` of `kind: AlertRule` ([T11](T11-postgres-schema.md) §4.9).

```yaml
components:
  schemas:
    AlertRuleSpec:
      type: object
      additionalProperties: false
      required: [title, ownerTeam, kind, queries, condition, interval, for, severity]
      properties:
        title: { type: string, minLength: 1, maxLength: 200 }
        ownerTeam: { type: string }                     # team uid; unchanged by pin and detach
        tenant: { type: string, pattern: '^[a-z0-9-]{1,40}$' }   # binding slug; absent = the org's default binding (#524)
        kind: { type: string, enum: [threshold, sloBurn, entityTemplate, anomaly, absence, journey, composite] }
        queries: { type: array, minItems: 1, maxItems: 4, items: { $ref: '#/components/schemas/RuleQuery' } }  # one data language (rule.queries.lang.mixed)
        condition: { $ref: '#/components/schemas/RuleCondition' }
        interval: { type: string, pattern: '^[1-9][0-9]{0,4}[smh]$' }   # >= 30s (rule.interval.min)
        for: { type: string, pattern: '^(0|[1-9][0-9]{0,4}[smh])$' }
        keepFiringFor: { type: string, pattern: '^(0|[1-9][0-9]{0,4}[smh])$' }
        severity: { type: string, enum: [SEV1, SEV2, SEV3, SEV4] }
        noData: { type: string, enum: [ignore, alert] }   # absent: ignore (T16-003)
        error: { type: string, enum: [alert, ignore, keepLast, ok] }
        notify: { type: boolean }
        damping: { type: boolean }
        labels: { type: object, maxProperties: 32, additionalProperties: { type: string, maxLength: 1024 } }
        annotations: { type: object, maxProperties: 16, additionalProperties: { type: string, maxLength: 16384 } }
        vars: { type: object, maxProperties: 32, additionalProperties: { type: array, maxItems: 200, items: { type: string, maxLength: 200 } } }  # bound values, T16-034; every value literal ($__all too); [] with a varAll marker
        varAll: { type: object, maxProperties: 32, additionalProperties: { type: string, minLength: 1, maxLength: 4096 } }  # #570: All markers, a key of vars → the regex sent (rule.varAll.unknown, .invalid, .values)
        filters: { type: array, maxItems: 20, items: { type: object, additionalProperties: false, required: [label, value], properties: { label: { type: string }, value: { type: string } } } }
        fanOut: { $ref: '#/components/schemas/RuleFanOut' }
        sloRef: { type: string }                         # SLO objects, later: refused (rule.sloRef.unsupported)
        links: { type: array, maxItems: 8, items: { $ref: '#/components/schemas/RuleLink' } }  # absent or [] = standalone
    RuleQuery:   # the panel's PanelQueryRef shape plus planning inputs (T11 §4.6, ADR-0021)
      type: object
      additionalProperties: false
      required: [ref, lang, text]
      properties:
        ref: { type: string, enum: [A, B, C, D] }
        lang: { type: string, enum: [promql, logql, expression] }   # traceql and sql join with their data sources
        text: { type: string, maxLength: 16384 }
        rate: { type: string }
        planStepMs: { type: integer, minimum: 1000 }     # from a panel; absent = plan with interval
        scrapeMs: { type: integer, minimum: 15000, maximum: 86400000 }   # the data interval (#888); absent = 15 s; a rule with it is stored at version 2 (T11-001)
    RuleCondition:
      type: object
      additionalProperties: false
      required: [type]
      properties:
        type: { type: string, enum: [threshold, range, change, noData, anomaly, sloBurn] }   # 07 Table 4.3
        ref: { type: string, enum: [A, B, C, D] }        # every type; sloBurn: an error ratio, 0 to 1 per series
        op: { type: string, enum: [above, below, inside, outside, increase, decrease] }
        value: { type: number, format: double }          # threshold
        low: { type: number, format: double }            # range
        high: { type: number, format: double }
        by: { type: number, format: double }             # change
        byMode: { type: string, enum: [absolute, percent] }
        over: { type: string, pattern: '^[1-9][0-9]{0,4}[smhd]$' }   # change window; noData duration
        minScore: { type: number, format: double, minimum: 0, maximum: 1 }   # anomaly
        objective: { type: number, format: double }      # sloBurn: per cent, 0 < objective ≤ 99.9999
        windows:                                         # sloBurn: 1 to 4 pairs (T16-041)
          type: array
          minItems: 1
          maxItems: 4
          items: { type: object, additionalProperties: false, required: [long, short, factor],
            properties: { long: { type: string, pattern: '^[1-9][0-9]{0,4}[smhd]$' },
              short: { type: string, pattern: '^[1-9][0-9]{0,4}[smhd]$' }, factor: { type: number, format: double } } }
          # each a whole multiple of interval, short < long, long ≤ 10 000 ticks; 0.001 ≤ factor ≤ 1000
          # and round(factor × 1000) × budgetQ < 10¹¹; a pair at most once
    RuleFanOut:
      type: object
      additionalProperties: false
      required: [variable, label, values]
      properties:
        variable: { type: string, pattern: '^[A-Za-z_][A-Za-z0-9_]{0,63}$' }
        label: { type: string }
        values: { type: array, minItems: 0, maxItems: 200, items: { type: string } }   # literal; 1 to 200, or [] with allValue (rule.fanout.values.count)
        allValue: { type: string, minLength: 1, maxLength: 4096 }   # #570: present = fan out over All, the regex sent (rule.fanout.allValue.invalid)
    RuleLink:    # unique (board, panel) per rule (rule.links.duplicate)
      type: object
      additionalProperties: false
      required: [board, panel, refs, origin, source]
      properties:
        board: { type: string }                          # board uid
        panel: { type: string, pattern: '^[a-z0-9-]{1,40}$' }
        refs: { type: array, minItems: 1, maxItems: 4, uniqueItems: true, items: { type: string, enum: [A, B, C, D] } }  # each in queries (rule.links.ref.unknown)
        origin: { type: boolean }                        # true: made on this panel; false: pinned
        source:
          type: object
          additionalProperties: false
          required: [boardVersion, queryHash]
          properties:
            boardVersion: { type: integer, format: int64 }
            queryHash: { type: string, pattern: '^sha256:[0-9a-f]{64}$' }   # T16-032
    RuleLinkStatus:   # read-only, computed (Table 4.17a)
      type: object
      required: [board, panel, state]
      properties:
        board: { type: string }
        panel: { type: string }
        state: { type: string, enum: [unverified, inSync, drifted, unlinked] }   # unverified: saved, not yet checked (#524)
        drift: { type: string, enum: [panel, rule, both] }
        reason: { type: string, enum: [boardDeleted, panelRemoved, refRemoved, boardMissing] }
        boardTitle: { type: string }                     # absent when the caller cannot read the board
    AlertRulePin:     # #579; closed
      type: object
      additionalProperties: false
      required: [board]
      properties:
        board: { type: string, pattern: '^[a-z0-9-]{1,40}$' }
        panel: { type: string, pattern: '^[a-z0-9-]{1,40}$' }          # with refs; or newPanel
        refs: { type: array, minItems: 1, maxItems: 4, uniqueItems: true, items: { type: string, enum: [A, B, C, D] } }
        newPanel: { type: boolean, enum: [true] }
    AlertRuleLinkDrift:   # #579
      type: object
      required: [link, source, ruleHash, refs]
      properties:
        link: { $ref: '#/components/schemas/RuleLinkStatus' }
        boardVersion: { type: integer, format: int64 }                  # the live head; absent when deleted or missing
        source: { type: object, required: [boardVersion, queryHash] }
        ruleHash: { type: string }
        panelHash: { type: string }                                     # inSync or drifted
        refs: { type: array, items: { type: object, required: [ref, same], properties: { ref: { type: string }, rule: { $ref: '#/components/schemas/AlertRuleLinkQuery' }, panel: { $ref: '#/components/schemas/AlertRuleLinkQuery' }, same: { type: boolean } } } }   # the union of both closures, by ref
```

**`tenant`** (#524 Part A): the PulsusDB tenant binding the rule queries, by slug. It is checked
against the organisation's bindings at save (`rule.tenant.unknown`); absent means the
organisation's default binding (the bootstrap's `default_tenant`, first by slug), resolved
at evaluation (row 5) so an exported rule stays portable.

**Validation (#524 Part A).** Go (`internal/alerting/spec`) and TS (`client/src/alerts/spec.ts`)
run the same three passes over the same fixtures (`wire/fixtures/alert-rule-spec/`), each stopping
the later ones: a raw pass on the bytes (invalid UTF-8, a leading BOM or an unpaired surrogate
escape → `"" rule.text.malformed`); a shape pass in document order (`rule.json.{invalid,
duplicateKey,unknownKey,required,null,type}`, `rule.text.nul` for U+0000 in any key or string,
`rule.queries.planStepMs.{notInteger,outOfRange}`, `rule.queries.scrapeMs.{notInteger,outOfRange}` (15 000 to
86 400 000) and `rule.links.source.boardVersion.{notInteger,
outOfRange}` on the raw token within [minimum, 2^53 − 1], `rule.fanout.tooMany` for a second
`fanOut`); then the rules, keyed `rule.<member>.<reason>` (`title.invalid`, `kind.unsupported`,
`queries.lang.mixed`, `queries.expression.chained`, `condition.kind.mismatch`,
`condition.<field>.required`/`unexpected`, `interval.min`, `labels.key.invalid`,
`links.duplicate`, `links.origin.multiple`, `links.ref.unknown` and the rest of plan #524 §3.2).
In v1 the kinds are `threshold` and `absence` and the conditions `threshold`, `range`, `change` and
`noData`; the other kinds and conditions, and `sloRef`, are refused as `…unsupported` until their
stores ship.

| Route | `x-permission` | Purpose |
|---|---|---|
| `GET /api/dash/v1/alerting/rules?q=&link=linked\|standalone\|unlinked\|drifted&board=&team=&folder=&kind=&severity=&state=&limit=&cursor=` | `alert.rule.read` | List and search (ALR-102); permission-filtered in SQL (T11-024). `facets` count per link value over the rules matching every filter but `link`, `state` and the cursor. `team` is the head spec's `ownerTeam` and `folder` a folder uid, each exact; `kind` and `severity` are comma-separated lists. `board` lists nothing unless a live board has the uid and the caller holds `board.read` on it (#529). Each item carries `ownerTeam`, `etag` (the `If-Match` of a write of the rule) and `links: {count, boards, drifted, unlinked, reason?}` (stored link rows, distinct boards, rows drifted and unlinked, the reason of the first unlinked row by (board, panel), #579); `unlinked` and `drifted` keep the rules with a row in that state and are counted in `facets` |
| `GET /api/dash/v1/alerting/rule-filter-options?field=board\|team\|folder&q=&limit=&cursor=` | `alert.rule.read` (+ `board.read` per board offered) | The values of the list's Board, Team and Folder filters (#529): the live linked boards, owner teams or folders of the readable live rules whose label or value contains `q`, in keyset pages of at most 50 by (label, value) in byte order. A value stays only while a rule carrying it passes the read check as the read's snapshot saw it (#530; its first three contributors by id, then further ones 50 at a time), a board only with `board.read`; `next` is the key of the last option returned. One `READ ONLY` snapshot under one 5 s deadline over the whole request, started before the readable set is asked (that call, the transaction, every page, every authoriser call); past it, or on an authoriser error, 503 with no items |
| `POST /api/dash/v1/alerting/rules[?paused=true]`, `POST …/rules/batch` | `alert.rule.write` (+ `board.read` per link board) | Create one, or 1 to 8 all-or-none for promotion (#527: `AlertRuleBatch` `{rules: [{spec}]}` → `AlertRuleBatchCreated` `{rules}`; keyed with its own table; an unreadable replay is 403 `idempotency_replay_forbidden` on both). A single create's `paused=true` (#627, ALR-099 Save paused) creates the rule paused in the same write: the row paused, an open pause span, one `alert_rule.create` and no `alert_rule.pause`; `false` or absent is live; any other value or a repeated parameter is 400 `/paused rules.paused.invalid` before the body is read. The Idempotency-Key's request hash binds the flag (a paused create's is `SHA-256(spec hash ‖ "\x00paused")`, a live one's the spec hash as before), so the same key with the other flag is 422 `idempotency_key_reused` |
| `GET` / `PUT` (If-Match) / `DELETE …/rules/{uid}` | `alert.rule.read` / `alert.rule.write` | Head with `linkStatus[]`, optional `folder` (the folder's uid) and `managedBy` (`git:<repo>` or `terraform`, absent when not managed; also on list items, #672); `409` on a stale ETag; `409 managed` per T11-019, checked under the row lock after read, write and the ETag (a non-reader gets 404 first), nothing written |
| `POST …/rules/{uid}/pause`, `…/resume` (If-Match) | `alert.rule.write` | Pause or resume (#616): no version, the ETag moves; already in that state is unchanged; `409 managed` per T11-019, checked before that no-op (#672). The first tick that reads the rule after a resume settles the pause, also one that was due before it; it keeps its own time |
| `GET …/rules/{uid}/versions`, `…/versions/{n}` | `alert.rule.read` | Versions (ALR-046), link changes included |
| `POST …/rules/{uid}/links` (If-Match) `AlertRulePin` `{board, panel, refs}` or `{board, newPanel: true}` | `alert.rule.write` + `board.read` (`board.write` for `newPanel`) | Pin (ALR-101, #579); a new version, audit `alert_rule.pin`. 400 `invalid pin`, the first of: `rule.json.*`; `rule.pin.target.invalid`, `.refs.required`, `.refs.unexpected`, `.ref.unknown`, `.links.tooMany`, `.duplicate`, `.newPanel.ref` (a new panel for a condition whose closure is one query of a ref other than A: its single query would read as A); `.board.unknown`, `.panel.unknown`, `.panel.notData`, `.lang.mismatch`, `.panel.refMissing`, `.board.full` (200 panels); `409 managed` per T11-019 |
| `DELETE …/rules/{uid}/links/{board}/{panel}` (If-Match) | `alert.rule.write`; `x-permission-any: [alert.rule.write, board.write]` (`board.write` on `{board}`) | Detach (ALR-101, #530); a new version authored by the caller, audit `alert_rule.detach`. A caller who can read the rule needs `If-Match` and gets 200 with the save; a board-write-only caller gets 204 with no content, `If-Match` ignored. A rule the caller cannot read answers 404 (unknown rule, link not on the head and every refusal of such a caller: one body); `409 managed` per T11-019 |
| `GET …/rules/{uid}/links/{board}/{panel}/drift` | `alert.rule.read` + `board.read` | `AlertRuleLinkDrift`: both query sets by ref, the hashes and the link state against the board head (ALR-096), the rule's ETag |
| `POST …/rules/{uid}/links/{board}/{panel}/resync` (If-Match) | `alert.rule.write` + `board.read` | Re-sync from the board head (ALR-096); a new version, audit `alert_rule.resync`; in sync: unchanged. Optional body `AlertRuleResync {expect?: {boardVersion ≥ 1, panelHash ^sha256:[0-9a-f]{64}$}}` (closed; 400 `rule.json.*`); a drifted link whose head moved from `expect`: `409 conflict`, `hint.reason` `panelChanged`, nothing written (#674). `409 conflict` with `hint.reason` `unlinked` for an unlinked link; 400 `rule.resync.var.unbound` and the spec's keys; 403 `scope_denied` |
| `GET …/alerting/boards/{uid}/overlays?from=&to=` | `board.read` (rules filtered by `alert.rule.read`) | Panel overlays (T16-035) |
| `GET …/alerting/explore/overlays?tenant=&hash=&from=&to=` | `alert.rule.read` (rules filtered) | Explore overlays (T16-035) |
| `GET …/alerting/rules/export?q=&link=&board=&team=&folder=&kind=&severity=&state=` | `alert.rule.read` | Multi-document YAML, canonical (ALR-103, #672): one `kind: AlertRule` document per readable live rule matching the list's filters (the list's checks and order, 400 `rules.<name>.invalid`; `limit`/`cursor` sent → 400 `rules.limit.unexpected` / `rules.cursor.unexpected`), by uid in byte order, `application/yaml; charset=utf-8`, `Content-Disposition: attachment; filename="alert-rules.yaml"`, empty for no rules. Read filtering as the list (T11-024, per-row re-check); `scope_denied` for a restricted scope. One `READ ONLY` snapshot, 5 s statements, 20 s in all. Over 500 rules: 422 `too_broad` `{reason: "export.tooMany", count, max: 500}`; over 16 MiB: 422 `too_broad` `{reason: "export.tooLarge", count, maxBytes}`; 503 on a store or authoriser error, the deadline, or a spec of a newer schema. Titles not redacted; no audit event. The static path is routed before `{uid}` |
| `POST …/alerting/rules/import?dryRun=true\|false[&digest=sha256:<hex>]`, body `application/yaml` | `alert.rule.write` (+ the save's permissions per document) | Dry run first (T11-020, #682): part A's YAML read strictly ([T11](T11-postgres-schema.md) §4.9), each document checked as a save and classified, the first failure answering: `invalid` (parse, envelope or spec errors), `reservedUid` (`export`), `duplicateUid` (an earlier document's), `unknownFolder` (the root is made by a commit; a deleted folder too, for a new rule; a personal one always), a rule the caller cannot read taken as no rule (T16-036: item and digest as an unused uid's), `forbidden` (write on the target, then on a new team; without a target write on the team; `board.read` per added or changed link), `managed` (T11-019, also when unchanged), `invalid` tenant, `folderMove`; else `create`, `restore` (deleted), `unchanged` (same content hash) or `update`. `boardMissing` lists the links to no live board (saved unlinked). The `AlertRuleImportReport` `{dryRun, committable, digest, counts, items}`; the digest is SHA-256 over the items' index, uid, action, reason, content hash, folder, target ETag (0 for none) and missing links. A commit sends the digest: in one transaction, a `pg_advisory_xact_lock` per document uid in byte order, the targets read and read-checked, their rows locked `SKIP LOCKED` (3 tries, 100 ms apart; a row held or no longer readable is the same 409 an unused uid taken meanwhile is), the link locks, the items again: another digest → 409 `conflict` `importChanged`, a refused item → 422 `import.refused` with the report, else every item written (new and restored rules paused, versions `source='import'`, audits `alert_rule.import.*`), all or none. 400 `rules.dryRun.invalid`, `rules.digest.required`, `rules.digest.invalid`, `import.yaml.syntax` `{document, line}`; 413 over 16 MiB (its own limit, T06-021); 415 unless `application/yaml`; 422 `too_broad` over 500 documents; 503 on a store or authoriser error, a newer schema or 60 s |

**Personal boards (#879, ALR-101).** Every route above answers about a board in a Personal area ([T11](T11-postgres-schema.md) §4.3) as about
a uid that never existed, for its owner too: a link is stored `boardMissing`, a pin is `board.unknown`, overlays are 404, the filters and
their options leave it out. A personal folder is unknown to the import and the `folder` filter. A move to Personal recomputes the links and
takes the rules filed there to the root in its transaction, without a new rule version or a change of evaluation state; a rule left in a
personal folder by a race reads as one in the root.

The rule paths above take `{uid}`, like boards; the §5.1 rows that say `{id}` mean the rule uid.

**Notification policy fields (#703).** `PolicyTree` and `PolicyRoute` gain `ownerOfOrigin?: boolean`
(inherited, the root's default false; needs the effective `groupBy` `["@incident"]`, §4.8.2), and
`RoutingSimulation.matches[]` the required `ownerOfOrigin: boolean`.

## 6. Data & storage

| Data | Store |
|---|---|
| Rules (versioned, with optional links), `alert_rule_links` (derived, §4.17), SLOs, contact points, routes, inhibition rules, silences, templates, escalation chains | Postgres |
| `alert_instances` (current state); `job_leases` rows `alerting/leader` (with `vacant_since`) and `alerting/watchdog` (seeded, unused since ADR-0078), `members` ([ADR-0073](../adr/0073-leader-elected-alert-evaluation.md)); shard leases only after §4.2.1 | Postgres |
| `alert_events` outbox, `delivery_jobs`, `nflog`, `escalation_timers` | Postgres (outbox rows pruned 7 d after consumption) |
| `alert_transitions`, `notification_deliveries`, `notification_job_log`, `alert_notifications` | Postgres, monthly partitions, 13-month default retention |
| `rule_eval_stats`, `noise_reports`, incidents | Postgres |
| `ALERTS`, `ALERTS_FOR_STATE` | **Nowhere**: computed on read by the planner from the two history tables |
| Chart images | Artefacts (object storage or Postgres), 7 d |
| Evaluator self-telemetry | Dash self-telemetry ([T19](T19-deployment.md) §4.10) |

## 7. Performance budget

| Path | Target |
|---|---|
| Evaluation capacity | 2,000 rules, 50,000 instances, 1-min interval per tenant-cluster (owner, #744); ≤ 2 vCPU per 5k rules excluding query time |
| Tick lag | p99 < 10 s from scheduled time to state written |
| Firing → page delivered | p95 ≤ 15 s: `group_wait` 10 s (stage 1 normally ready at < 5 s), hold capped at first firing + 12 s, delivery p95 2 s ([13](../product/13-core-flow-storyboard.md) SCN-007) |
| Failover | Leader replaced ≤ 20 s after a crash (ttl 15 s + poll 2 s + load ≤ 3 s at 50k instances), ≤ 2 s on graceful release; no duplicate page; a failover makes at most one tick late and none missed at the 30 s minimum |
| Leader write transaction | ≤ 2 s (`statement_timeout`), so renewals are never held back longer |
| Ack propagation | p95 ≤ 1 s to every feed and the chat message (T16-026) |
| Inbound two-way sync | ≤ 10 s from provider event to Dash state |
| Heartbeat | One delivery per ≤ 60 s while healthy |
| Backtest | Fetch 30 d ≤ 4 s for a single series (was 3 s: #814 reads 32 requests of 23 h instead of 5, for data near the evaluator's; measured 3.5 s on the dev PulsusDB, whose data covers about 16 of the 30 days), ≤ 8 s for 500 (not measured since); 7 d of a rate read cold about 7 s (estimated from the times of single requests), with a count of the requests answered; re-simulate ≤ 16 ms per drag frame |
| Alert feed | Snapshot of 100k instances ≤ 500 ms server time; deltas ≤ 250 ms after commit |
| `ALERTS` over 24 h for 5k instances | ≤ 150 ms BFF time (T11 §7 + step conversion) |
| Chart image | p95 ≤ 300 ms |

## 8. Security, tenancy & RBAC

#### T16-023 — Rules evaluate under their owner's scope
**MUST** — Rule queries MUST run as the rule's `owner_sa_id` with the owning team's data scope (T10
(draft)), so a rule cannot read data its authors couldn't. Alert instances, history rows and virtual
series MUST be filtered by the viewer's scope on `entity_id`/`tenant_binding_id` before they leave
the BFF.

#### T16-036 — Authoring and link permissions
**MUST** — Every route of §5.3 MUST declare its `x-permission` and check it before any read or
write; a link to a board MUST also check `board.read` on that board at pin and re-sync, at save on
each link the save adds or changes (its board and panel new to the head, or its `refs` or `source`
changed; #530), and `board.write` for a new panel. Detach MUST pass with `alert.rule.write` on the rule or `board.write`
on the link's board. A rule MUST NOT be created or re-synced when the caller's data scope does not
cover its queries (T16-023 at save, not only at evaluation). Overlays, facets and counts MUST
exclude rules the caller cannot read. Under D12 the local principal holds every permission; the
relations come from the authorisation designs (#391 schema, #392 identities, #393 enforcement),
which MUST provide: rule `owner_team` and `folder` (read, write), board read and write, and the
`alert:ack` and `alert:silence` permissions ([11](../product/11-enterprise.md) ENT-004).

#### T16-022 — Secrets and egress
**MUST** — Contact-point secrets MUST be read only through `SecretStore::get_for_use`
([T18](T18-security.md) §4.8), and every outbound request MUST go through `dash-egress`
([T18](T18-security.md) §4.9). Webhook bodies support HMAC signing, mTLS and OAuth2 client
credentials.

- All inbound callbacks verify signatures (T16-021); every ack and silence is audited under the
  human's or service account's identity.
- Redaction runs on every outbound payload (T16-019).
- Action-type endpoints and "Revert config"-style buttons in notifications run through the action
  framework with its approval policy ([T18](T18-security.md) §4.7).

## 9. Failure modes & degradation

| Failure | Behaviour |
|---|---|
| PulsusDB query error/timeout | `Error` state per policy (alerting after 2 consecutive); rule evaluation health shows it |
| PulsusDB unreachable for a whole tenant | All rules go `Error`; one meta-alert "alerting blind" through the fallback route; the Watchdog still fires (it does not query PulsusDB) |
| PulsusDB ingest disabled or rejecting | No effect: alerting never writes to PulsusDB (T16-008) |
| Postgres unavailable | The leader cannot renew and stops at its local deadline; uncommitted transitions are discarded and nothing is notified for them; the heartbeat stops, so the external dead-man's switch pages; on recovery a candidate acquires a new token, reloads state and applies T16-037 (newest tick late, older ticks missed) |
| Leader crash or pause | Lease expires ≤ 15 s; a standby acquires, restores Pending timers, resumes the durable groups (ADR-0076) and evaluates immediately; a resumed old leader fails its guard and steps down |
| Leader cut off from PulsusDB only | Rules go Error; the leader yields to a candidate that reaches PulsusDB (ADR-0073 §8) |
| Delivery worker crash | The claim expires; another worker retries with the same idempotency key (T16-038) |
| Endpoint failing | Retries, then `integration_failing` to the fallback contact point (T16-017); per-alert ✖ in List |
| Rate limit exceeded | Excess coalesced into one digest (T16-015) |
| T15 slow | Page sent at the deadline without the origin; updated in place when it arrives |
| Renderer slow | Send without image |
| Rule stops evaluating | `rule_not_evaluating` after 2 intervals, seen within one watchdog visit gap (T16-011) |
| No leader for more than 30 s | `no_leader` to the bootstrap organisation's fallback, from any replica (ADR-0078) |
| Dispatcher stuck while the outbox drains | `dispatch_stalled` after 120 s without a progress stamp (ADR-0078) |

## 10. Testing

- `prop:alert-core-prometheus-parity`: property tests for `for`/`keep_firing_for` on generated
  series against golden transitions of the reference rule semantics (captured once); the Go and TS
  implementations produce identical transitions on the shared corpus.
- `prop:flapping-damping`: the 8-minute crossing series of ALR-008.
- **SLO burn** (#684, T16-041):

  | Gate | Setup | Asserts |
  |---|---|---|
  | `prop:alert-burn-twin` | `wire/fixtures/alert-burn/cases.json` (hand-made, exact scores) and `random.json` (seed 684, 200 cases × 300 ticks, 1–4 pairs, NaN and ±Inf, written by the Go core); a burn equal to its factor after 0, 997 and 9 999 seeded ticks | the TS scores equal the file's bit for bit; a tie holds in neither core, one unit more in both |
  | `itest:alerting-slo-burn` | the evaluator over the PulsusDB source and a fake answering range reads from `alert-burn/live.json` (2 series, 1 min, 8 h, Page) | the transitions equal the file's `expect`, which the TS backtest of the same file (6 h lead) also gives; only query routes are called |
  | `e2e:alert-drawer-burn` | the panel drawer, SLO burn on C = A / B over 7 d (#684 part 2) | a factor edit re-simulates with no backtest request; a longer window fetches the lead once |
- **Routing parity** (`itest:routing-parity`): the captured routing corpus (`wire/fixtures/routing`:
  trees and label sets with expected receivers, groups and timings captured once from the
  reference routing semantics, stored as data) saved through the API and delivered by the
  dispatcher, including `continue` and (#635) the inhibition fixtures 14–17, each case in its own
  organisation with its sources fired first; time intervals join later.
- **Routing part B** (#635): `itest:routing-simulator-parity` (the simulator's `inhibitedBy` equals
  the dispatcher's over live and given sources), `itest:contact-point-used-by` (3 routes and 41
  rules listed, the confirmed delete), `itest:policy-yaml-roundtrip` (durations byte-equal through
  import, export and re-import), `itest:alert-ha-failover`'s chunked cut (a leader killed after a
  chunk or before the last commit), and `bench:policy-cutover` (`DASH_BENCH=1`: 20 000 and
  100 000 open keys, each chunk transaction at most 1 s, the cut at most 20 s; blocking);
  `bench:policy-route` (report-only: one alert through 500 routes, one target under 100 inhibition
  rules over 20 000 sources, each at most 50 µs).
- **HA chaos**: `chaos:leader-kill` is 3 replicas and 20 SIGKILLs of the leader; at least 10,000
  firings derived from the input (a pure function of rule, series and tick) and the tick grid, each
  matched to exactly one outbox row and one transition row (rule, series, from, to and tick
  checked); 0 missed ticks. It asserts nothing at a receiver. The receiver side is stated
  separately: `itest:alert-ha-failover` (dispatch part) kills the leader at C1–C5 and requires the
  received `Idempotency-Key`s to equal the 8 derived job keys (one job per group and seq);
  `itest:delivery-claim-expiry` kills a worker after its send and before recording, and expects the
  job re-claimed (`claim_token + 1`) and sent again with the same key: two requests, one key, two
  attempt rows (the residual duplicate of ADR-0073 §4, deduplicated by an endpoint that honours the
  key).
- **Leader lease** ([ADR-0073](../adr/0073-leader-elected-alert-evaluation.md)):

  | Gate | Setup | Asserts |
  |---|---|---|
  | `itest:lease-fencing` | Two processes on one Postgres; A leads; A is paused (SIGSTOP) for 20 s | B acquires token f + 1 within 17 s; resumed A commits no row after B's acquisition (counted, not timestamped) and stops leading (`lost` at its local deadline or `fenced` at its guard, whichever runs first); with A's clock held (no local deadline), A's next transaction fails its guard, writes no row, and A reports `fenced`; a takeover `UPDATE` issued while A holds the guard's share lock waits until A's transaction ends |
  | `itest:lease-renew-keeps-token` | A leads for 60 s | Token unchanged across 12 renewals; a write started before a renewal commits after it |
  | `itest:lease-graceful-handover` | A leads, B standby; SIGTERM to A | A's pass is blocked inside a fenced transaction at SIGTERM: that transaction rolls back, A releases, and B acquires within 2 s of SIGTERM; no tick missed; A writes nothing after the release |
  | `itest:leader-catchup` | Rule every 30 s; leader killed at t; Postgres writes paused for 70 s in a second run | Kill: one late tick, no missed tick. Pause: the newest due tick evaluated at its scheduled time, 1 missed tick in `rule_eval_stats`, no transition at a missed tick (the newest due tick is evaluated at its scheduled time, which falls inside the outage, ADR-0073 §6) |
  | `itest:alert-replay-at-t` | A corpus of four rules on one day: fires, a query failure, two rule edits, deletions, an eviction, acks and unacks | The state at 12:23 equals `api/fixtures/state-at/expected.json`; with it the error sides, the edit's severity and labels, the rule filter, the eviction and the ack episode, the carry's ack snapshot, every refusal, authorisation at `t`, the cap over the readable rules only, and equality with a reference over every stored row at 50 random times (`TestStateAtMatchesReference`) |
  | `itest:alert-replay-cost` | 13 past monthly leaves, 2 000 instances in 300-day episodes with daily carries, 400 000 other rows, 50 rules | Correct rows and acks at the oldest time answerable and now − 1 h, one rule and all; per statement at most 2 leaves per class, no window row before `t − 48 h`, ≤ 49 coverage rows, ≤ 49 stats rows per rule |
  | `itest:state-at-old-binary` | Schema 30: the previous release leads, then this one, then the previous one again | The previous release serves (`/readyz` 200); one rule carry per live instance and per edit; `state-at` 422 `beforeCoverage`; the previous release's history and instance list byte-equal to a control database without the carries |
  | `itest:outbox-idempotency` | The same tick's transaction committed twice (ambiguous commit simulated); every dispatcher transaction committed twice | One `alert_events` row; one `nflog` row and one delivery job per integration; one POST |
  | `itest:dispatch-webhook` | A default contact point with a webhook; a rule fires at T and resolves at T + 5 s | Two POSTs valid against `webhook-v4.schema.json`: `first` (`startsAt` T), then `all_resolved` (`endsAt` T + 5 s), same fingerprint and `startsAt` |
  | `itest:alert-ha-failover` (dispatch part) | Two producers, one delivery worker never killed; 4 rules × 5 series fire and resolve; the leader crashed before an ingest's COMMIT, after an ingest, after `InsertNflog`, after a `first` and after an `all_resolved` | Per group seq 1 `first`, seq 2 `all_resolved` on one lineage; the received `Idempotency-Key`s equal the job keys `JobKey(NflogKey(org, lineage, seq), 0)`; nothing unconsumed |
  | `itest:delivery-claim-expiry` | A worker claims a job, sends, and is killed before recording | The job is re-claimed with `claim_token + 1` and sent with the same `Idempotency-Key`; two attempt rows |
  | `chaos:pg-failover` | Three replicas, Postgres with a synchronous standby, primary killed | One leader afterwards; no duplicate at the fake receiver; every firing in the corpus notified once |
  | `unit:lease-clock-offset` | Fake clocks with ±5 s skew between replicas | Both compute the same tick grid and idempotency keys |
  | `itest:alerting-status` | Single replica, then two | `members` 1 then 2; one `isLeader`; leader `null` while no lease is held |
  | `bench:leader-capacity` | One leader at 8 vCPU (`GOMAXPROCS=8`, no `-race`, `DASH_BENCH=1`) on PostgreSQL 16: the full leader with delivery on and 1,500 bindings (the prober at its bound); 2,000 rules, 50,000 instances, 1 min interval, `pulsus-fake` answering in 50 ms; 2 % of instances change state per tick | Tick lag p99 < 10 s; leader write transactions p99 < 500 ms; renewals never late (token unchanged, successive renewals ≤ 7 s apart, the last ≤ 7 s old at the window's end); state load on takeover ≤ 10 s (the successor's first commit), no missed tick across it; the oldest unconsumed outbox row ≤ 60 s old, no `outbox_stalled` or `dispatch_stalled`; every binding probed every 15 s across the whole window, both boundaries included (≥ 19 starts inside, no gap > 30 s, p99 jitter ≤ 1 s), every probe answered, no `failingSinceMs` |
- **Pipeline watchdog** (#577 part A, [ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md)):

  | Gate | Setup | Asserts |
  |---|---|---|
  | `itest:meta-alert-fallback` | Contact point A's webhook answers 400 after 10 deliveries; fallback B; 3 failing notifications | B gets one `first` with `pulsus_meta=integration_failing`, `contact_point=A`, `why=consecutive`; no meta job for A; the status shows A failing |
  | `chaos:rule-not-evaluating` | 2 replicas; a 30 s rule whose query ignores cancellation | enqueued in (L + 60, L + 60 + G] of the last completed tick L, received within 11 s |
  | `chaos:leader-paging` | 2 replicas: (a) SIGTERM, then kill -9, the leader; (b) every acquire stalled after the leader is killed | (a) no `no_leader`; (b) `no_leader` enqueued in (V + 30, V + 30 + G] of the vacancy V, received within 11 s |
- **Rate limits and digests** (#633, T16-015):

  | Gate | Setup | Asserts |
  |---|---|---|
  | `itest:rate-limit-digest` | Limits active; a webhook limited to 30 per interval; 45 rules fire in one tick | 30 jobs and 15 `coalesced` rows naming one digest job; no digest job before its due time; 31 webhook-v4 POSTs, the last `notificationReason` `digest`, `Digest: 15 notifications`, 15 alerts, `truncatedAlerts` 0; the contact point healthy. With it: spread arrivals, no overtaking, pending until frozen, host limits and their due time, unknown hosts (repaired, or failing closed), lossless splits, replays, pauses, a deleted contact point, tenancy |
  | `itest:email-digest` | An email integration in digest mode for SEV4 every hour; SEV2 and SEV4 rules fire at T, the SEV4 one resolves at T + 10 min | SEV2 mailed at once; 2 `schedule` rows; at T + 1 h one mail `Digest: 2 notifications`, no `In-Reply-To`, `[1/2]` and `[2/2]`, two `<h3>` |
  | `itest:rate-limit-activation` | An older binary's heartbeat (the schema-21 upsert) and claim beside this release | Nothing enforced while it is live, and until TTL + lease after its last heartbeat (test clock); its heartbeat deactivates atomically after every open mark that read active; digest jobs never claimed by it, delivered once by capable nodes after a foreign lease; a digest job's lifetime starts at its first capable claim and is the one stored at enqueue; a resume wakes a held digest job; the rollback drains the digests |
- `chaos:heartbeat-stops` (#645): stop each of evaluator, dispatcher, delivery worker and Postgres in turn;
  the fake heartbeat receiver sees no heartbeat within 2 min each time, and ≤ 60 s intervals when
  all run.
- `itest:alerting-no-ingest`: the full alerting suite with a PulsusDB proxy that rejects every
  write; every test passes and the proxy records no write attempt from the alerting path.
- `itest:virtual-source-alerts`: the ALR-085 acceptance queries match the transition table; the
  PulsusDB query log contains neither request.
- Template differential corpus (`golden:gotmpl-differential`); endpoint contract tests against
  recorded provider responses (`contract:endpoints-v1`, v2 at M-UI5).
- Templates (#573): the defaults with and without the RCA card (`golden:default-templates-rca`),
  the sandbox fuzz target (`fuzz:gotmpl-sandbox`), rendering into the stored body, fallbacks,
  `[TEST]`, `maxAlerts` and the 4 MiB rounds (`itest:template-delivery`), the preview
  (`itest:template-preview`), and `bench:template-render` (report-only).
- **Authoring and links** (§4.17, ALR-088 to ALR-104):

  | Gate | Setup | Asserts |
  |---|---|---|
  | `unit:rule-spec-links` | Go `validate_test.go` and TS `alerts/spec.test.ts` on `wire/fixtures/alert-rule-spec/` | 9 links, a duplicate (board, panel), a link ref not in `queries`, mixed languages, a condition ref not in `queries`, two fan-outs → each named error; a standalone and a linked spec valid |
  | `unit:rule-query-hash` | `wire/fixtures/alert-links/hash.json`, Go and TS | Equal hashes for reordered refs and changed `legendFormat`; different for one changed byte in `text`; expression closure included |
  | `itest:rule-links-not-evaluated` | Rule firing, then a links-only version, then a title-only version | No transition row, `active_at` unchanged, planned text byte-identical with and without links |
  | `unit:link-state` | Table 4.17a cases, a legend-only edit, a widget, a collapsed section, an expression whose ref is gone, a board of a newer spec | Each state, drift and reason; legend-only `inSync`; widget `refRemoved`; newer spec `unverified` |
  | `itest:rule-link-lifecycle` | Board with panel P, rule linked to P (board v42) | Query edit → `drifted · panel`; re-sync → v n+1, `inSync`, source v43; panel removed → `unlinked · panelRemoved`, still firing; board restored → `inSync`; board duplicated → rule count and link rows unchanged; pin to a different-query panel → `drifted · rule`; pin errors and permissions; a board's creation racing a link to its uid → `inSync`; two writers blocked on one board's link lock never hold the other's; mixed concurrent writes never deadlock; the sweeper's budget and backoff never starve a board, and it fixes rows of the previous release in any commit order (#579) |
  | `itest:rule-variables-bind-fanout` | Panel `{service="$service"}`, `pulsus-fake` series for 3 services | Bind: board variable change leaves the planned text unchanged; fan-out 3 values → 3 instances; `$__all` + a 4th service → 4 instances next tick; `sum(...)` → `rule.fanout.labelDropped` |
  | `itest:rule-conditions` | One rule per 07 Table 4.3 condition on the replay corpus | Each fires at its expected timestamp; anomaly on an unmapped metric refused with its reason |
  | `itest:board-overlays-read` | 20 linked rules × 300 spans, 1 rule unreadable by the caller | One request; ≤ 200 spans per rule with `truncated`; the hidden rule absent from rows and counts; ≤ 50 ms server time |
  | `itest:explore-overlays-read` | The Explore read (#647): a rule that fired twice in the window; 25 matches; a match on A with the condition on C; a denied, another tenant's, a tenantless and a deleted rule; restricted scope, stricter mask and a broken policy; 2,000 live rules of 4 queries | One rule with the synthetic `explore` panel, both spans and marks, a tag and its 304; every match, no cap; no query text in the body; only readable matches of the request's binding, the filter asked about matches only; never 304 for a narrower view, 503 for the policy; 3 matches × 300 spans ≤ 50 ms and 2,000 matches ≤ 150 ms (median of 5) |
  | `itest:rule-list-filters` | 85 rules: 34 linked, 51 standalone, 2 unlinked, 3 drifted | Facet counts; board filter; query-text search |
  | `itest:rule-create-idempotency` | A keyed create whose answer is dropped, its retry, the key with another spec, 8 concurrent creates with one key (#629) | One rule and both answers carry its uid; 422 with nothing written; one rule for the 8 |
  | `unit:rule-yaml-canonical` | `wire/fixtures/alert-rule-yaml/cases.json` (standalone, linked, escapes, numbers, empty lists; hand-written expected texts), Go `internal/alerting/ruleyaml` and TS `client/src/alerts/ruleYaml.ts` (#672) | Each document byte-identical in both; Go reads each back losslessly; keys sorted by UTF-16 code units whatever the insertion order; a stream by uid; a null refused |
  | `itest:rule-yaml-roundtrip` | One linked (pinned), one standalone rule; a second organisation without the board (#682) | Export → delete → import (both `restore`) → export byte-identical, the board's overlays list the linked rule; the same file in the second organisation creates them, the linked one `boardMissing` (list reason `boardMissing`), its export byte-identical; a Git-managed rule refuses the import (`managed`, 422) and a pin (`409 managed`) |
  | `itest:rule-link-rbac` | Principals per 07 Table 4.4 (fixture principals until #393's matrix generator) | Each row's allow and deny; detach by a board editor authored as them |
  | `e2e:panel-add-alert` | Board with a multi-query panel | Panel menu "Add alert…" prefilled; save → badge within one delta; disabled with its reason while the panel is unsaved |
  | `e2e:promote-thresholds` | Thresholds 80 watch, 95 failing | Only 95 checked; one SEV1 rule linked; thresholds edited later → no drift |
  | `e2e:panel-alert-overlays` | Seeded transitions | Badge texts for each state; alert line chip; lanes with ⚠ and ✓; hover text; "+2" lane at five rules; Inspector and menu lists agree |
  | `golden:panel-alert-overlays` | Line panel with two display thresholds, one threshold rule and one range rule | Dark, light, greyscale and forced colours; the alert line is the only solid horizontal line |
  | `e2e:viewport-firing-bands` | Explore over the http-mode BFF, the overlay read routed (#647, ALR-040 acceptance) | Two ⚠ at the onsets, the alert line and chip, a tint behind each firing interval, the lane's options; no read per keystroke; a delayed run of another query hidden while pending, then one read; 503 "Alerts unavailable"; a LogQL metric query's layer; axe clean in both themes |
  | `e2e:alert-drawer-backtest` | Linked rule opened from the badge | Drag and ↑ update figures and hatched spans; Save → v n+1 ✎; Esc discards |
  | `e2e:rule-drift-resync` | Panel query edited and saved | ≠ badge, list message, Compare diff, Re-sync with before/after preview (backtest figures with #673) |
  | `e2e:standalone-rule-editor` | Tenant without boards | A, B, C = A / B; the backtest chart and its four figures; the handle's ↑ changes the Condition's value with 0 backtest reads, saved as v1 at that value; each condition; save → "Standalone"; Save paused → `paused: true`, Resume → live at v1; pin → New chart: the board's version n+1 with an `al-…` line panel of A, B, C, In sync, its badge and "Alerts (1)"; pin to a panel of another query → `≠ This chart shows a different query` before any reload; Detach all → gone (#627) |
- End-to-end storyboard test (`e2e:storyboard-f0`): the F0 timeline on the replay corpus, page
  content and time asserted.

## 11. Rollout

| Milestone | Ships |
|---|---|
| M-UI4 | All rule kinds, leader-elected HA evaluator (ADR-0073), backtest, incidents, routing with simulator, silences, quiet hours, escalation, v1 endpoints (native + webhook-chat recipes), templates, chart images, Slack/Teams interactivity, two-way sync, history in Postgres with virtual series and event streams, Prometheus-compatible read API, heartbeat, evaluation watchdog, existing contact point and rule import |
| M-UI5 | v2 endpoints (recipes and native), noise report and one-click fixes |
| When ADR-0073 §12 triggers | Sharded evaluation (§4.2.1) on the same lease |
| After R15 | Shadow mode and per-kind cutover to the PulsusDB ruler |

## 12. Alternatives considered

| Alternative | Why not |
|---|---|
| Embed an existing open-source rule evaluator and alert router | Can't evaluate LogQL/TraceQL or entity templates, no incident grouping; we reuse Go's template parser instead (§4.11) |
| Sharded evaluation from the first release (v1.4 §4.2) | Three more coordination tables and rebalancing before any deployment needs them; kept as §4.2.1 on the same lease ([ADR-0073](../adr/0073-leader-elected-alert-evaluation.md)) |
| A session advisory lock for leadership | Takeover bound by TCP keepalive, broken by poolers and Postgres failover, and it still needs a fencing row (ADR-0073 §1) |
| Gossip clustering (Alertmanager-style) | Postgres is already required; leases + fences give stronger no-duplicate guarantees with less code |
| Raft (e.g. `openraft`) for state | Extra consensus layer next to an HA Postgres; not needed at this write rate |
| Backtest fully server-side | Every threshold drag would be a round trip; the TS state machine in the browser is instant |
| Go's `text/template` executor as is | No output-time redaction hook and no step budget (T16-019, T16-020) |
| History as OTLP logs + `ALERTS` remote write into PulsusDB (the draft) | Rejected with ADR-0010; consumes customer ingest, depends on ingest being enabled, and splits product state across two stores ([ADR-0012](../adr/0012-derived-state-in-postgres.md)) |
| Materialising `ALERTS` as stored samples in Postgres | §7's 50,000 instances × 1 sample/min is 7.2 × 10⁷ (72 million) rows/day; intervals give the same answers at transition volume |
| SLO burn via mandatory PulsusDB recording rules (the draft) | The ruler is off by default (ALR-004 requires evaluation with it disabled); kept only as an opt-in accelerator |
| A direct heartbeat ping from a singleton (the draft) | Masks an evaluator or router outage, contradicting ALR-070 |
| A retained `push_links` table behind a short push id (#630) | A migration, a write per push and a retention rule, for what a stateless path with a fixed window carries |
| The full `lensLink` in a push (#630) | Over 85 characters plus the base, and `to=now` moves the window after the push |
| Millisecond window tokens in the push link (#630) | Two more characters each, for precision the Alert Lens does not need |
| A separate push link base key (#630) | `server.public_url` is the URL users open; one validated key instead of two |
| A third-party Web Push library (#662) | Its own HTTP client bypasses the egress policy (T18-021); the crypto is small and pinned by the RFC 8291 vector |
| Encrypting the push at render (#662) | The stored body would depend on the subscription's secrets (T16-022); encrypting per attempt keeps it secret-free |
| Disabling the integration on a 410 (#662) | Edits user configuration; a gone state per endpoint version is undone by saving a new endpoint |
| A VAPID key table (#662) | The organisation's secret slot already exists, with its audit and AAD binding |
| JSON push payloads (#662) | The service worker would parse JSON in its 50 ms budget (§4.10, PRF-041) |
| The group key as the push `Topic` (#662) | A push service replaces an undelivered message with the next one of the same topic, so an offline device would lose the firing push to its resolution |

## 13. Open questions

| # | Question | Leaning |
|---|---|---|
| T16-1 | Incident-grouping thresholds (score 0.45, 15 min, 3 hops) | Tune on the replay corpus and NOC interviews |
| T16-2 | Run evaluator/dispatcher as a separate deployment role | Yes for large tenants; same binary ([T19](T19-deployment.md)). Until split roles ship, every `all` replica is a leader candidate (ADR-0073) |
| T16-3 | Teams interactivity requirements (bot registration per customer?) | Confirm in M-UI4 |
| T16-4 | Is installing SLO recording rules into a customer's PulsusDB ruler (opt-in, §4.1) acceptable under ADR-0012? It writes rule definitions, not series, but PulsusDB then stores derived series in the customer tenant | Leaning: allow, off by default; product owner to confirm |
| T16-5 | "Pages per on-call shift" (ALR-051) needs shift boundaries; without a synced paging schedule we fall back to calendar days | Confirm the fallback with the product owner |
| T16-6 | The 178-character push limit (ALR-065) awaits product-owner confirmation per 07 | Implement as a configurable constant |
| T16-7 | ALR-042 defines the chrome's `⚠ n` as un-acked incidents for the user's teams; IA-018 defines it as firing alerts relevant to the current Context | Product owner to reconcile; both counters are served |
| T16-8 | Owner of origin (#703 part 2, #723): a team's contact point is a T10 team default, or a Dash mapping by team uid? | Product owner to decide before part 2; part 1 builds the seam (§4.8.2) |

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-18 | Promoted from plans/ draft; history moved to Postgres per ADR-0012; aligned with formal 07; formal design rules; Satisfies table |
| 1.1-rc | 2026-11-19 | [ADR-0015](../adr/0015-go-bff.md), [ADR-0014](../adr/0014-typescript-react-web-client.md): new §0; T16-001 revised (one specification, Go and TS implementations, shared transition corpus); `Notifier` and endpoints in Go; templates parsed by Go's `text/template/parse` with an in-house executor; preview through the BFF; chart images from the separate Rust renderer |
| 1.2-rc | 2026-11-21 | [ADR-0021](../adr/0021-query-planning-is-server-side.md): §4.2 evaluation queries are planned by `prom.Plan` with the rule interval as step and the rule's stored `vars` and `rate`; a rule made from a panel stores the raw query and inputs |
| 1.2-rc | 2026-11-21 | Design review r2 of the ADR-0021 PR: a rule created from a panel stores the panel's planning step (`plan_step_ms`) and is planned with it; the evaluation interval only sets the cadence; a hand-written rule plans with its interval; `unit:plan-parity` panel-to-rule case |
| 1.3-rc | 2026-11-30 | Owner requirement (2026-11-30), [ADR-0069](../adr/0069-alert-rules-own-their-queries-and-links.md): new §4.17 (authoring paths, links, link state, lifecycle, overlays, inline editor, promotion) with T16-030 to T16-035; §5.1 prefill takes `source` and `promote`; new §5.3 rule spec, link schema and routes; §6 `alert_rule_links`; §8 T16-036 authoring and link permissions; §10 authoring gates; Satisfies rows for ALR-088 to ALR-104, ALR-010 and ALR-040 extended |
| 1.4-rc | 2026-12-01 | #543: §4.5 the evaluator and the backtest send no `rank`: a top-k evaluates per step (T07-032) |
| 1.5-rc | 2026-12-02 | Owner direction (2026-12-02), [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md): §4.2 one fenced alerting leader replaces sharded leases (T16-006 revised: guard with a share lock, token increments on acquisition only); new T16-037 (late and missed ticks, no backfill, Postgres time), T16-038 (idempotent delivery: keyed jobs, claim tokens, keys sent to endpoints), T16-039 (status API and metrics); §4.2.1 sharding later on the same lease; T16-011 watchdog on its own lease off the leader; §4.3 outbox idempotency key, ack columns written unfenced by API replicas; §4.6 grouper and §4.8 dispatcher on the leader, groups rebuilt from persisted times, T16-013 one fenced transaction; §4.9 residual duplicates per endpoint; §5.1 status route; §6, §7, §9, §10 (lease gates), §11, §12 updated. Removed: `evaluator_members`, `rule_shard_leases`, `dispatch_leases`, dispatcher sharding, and §9's "keep evaluating in memory with Postgres down". #568 plan review: §4.2 offset from a prompt `clock_timestamp()` sample; §10 `itest:lease-fencing` (held-clock guard case, commit counts) and `itest:lease-graceful-handover` (blocked pass cancelled, ≤ 2 s from SIGTERM) |
| 1.7-rc | 2026-12-02 | #567 (evaluator core): §4.4 wording, no MUST changed: policy *OK* is a false condition, the policies act from the first failure (only *alert* waits for two), absent policies are *alert*, damping holds every outbox event until two evaluations agree, `for: 0` is one Normal → Firing transition, *ignore* freezes the lifecycle clocks and *keep last* keeps Resolved, Acked comes from the API's ack columns, every instance carries a data status (Unknown health while data is missing or failing unless *OK*), a skipped tick still updates flags and data status; §4.16 fired count counts entries into Firing |
| 1.8-rc | 2026-12-02 | #569 (evaluator loop): §4.2 query deadline min(interval, 30 s, `alerting.evaluator.query_timeout`), a rule whose call has not returned is not dispatched (missed, `queryRunning`), sources must honour cancellation, more than 4 × workers abandoned calls make the process abdicate; T16-037 clarification: missed ticks are grid ranges (first, last, count) with a reason, never truncated; §4.3 instance identity is the series labels, the placeholder has its own key and flag, absent instances are deleted only after 15 min fully idle and never when acked; §10 `itest:leader-catchup`: "no transition at a missed tick" replaces "no transition timestamped before the outage ended" (ADR-0073 §6 evaluates the newest due tick at its time) |
| 1.9-rc | 2026-12-03 | #570 (rule queries): §4.2 the v1 query source (instant queries at the tick, `/api/logs/v1/query`, BFF expression expansion, `Past` at t − over, `$__range` refused, reads only) and the alerting class as its own lane; T16-010 notes (`rate` values, types unavailable is an error, truncated, duplicate, non-instant and skipped native-histogram answers are errors, the lane and its budget); T16-034: the fan-out variable is the whole value of a positive selector matcher, `=` with several values or All written `=~`, `rule.fanout.partialUse` at save and at planning (was `rule.fanout.notMatcher`), All is the stored marker, the evaluator never reads the board; §5.3 `varAll` and `fanOut.allValue` (lists always literal, `fanOut.values` `minItems` 0 with `allValue`); ALR-088 and ALR-098 rows add the #570 tests |
| 1.6-rc | 2026-12-02 | #524 Part A (rule store and spec): §5.3 `AlertRuleSpec` gains optional `tenant` (a binding slug checked at save; absent = the default binding, resolved at evaluation), the validation passes and message keys, and the v1 kinds and conditions (others `…unsupported`); `RuleLinkStatus.state` and Table 4.17a gain `unverified` (saved, not yet checked; every link until #579) |
| 1.10-rc | 2026-12-03 | #571: T16-028 returns the status, a content kind enum (`json`, `text`, `html`, `xml`, `other`, `none`), the response length and the result class; no body excerpt and no header text |
| 1.13-rc | 2026-12-03 | #600: T16-028 the integration uid replaces `{n}`; the answer adds `outcome`, `job`, `latencyMs` and `reason`, is given by start + timeout (`pending` with the job once COMMIT is issued, else 503 `test_timeout`), the job's `expires_at` is absolute and a test job is never sent at or after it, one pending test per integration; §5.1 the contact point CRUD routes |
| 1.11-rc | 2026-12-03 | #572, [ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md): T16-038 per-organisation claims of `3 · timeout + 10 s`, the pre-send check, the fenced send mark, `unknown` rows resent uncapped until the delivery lifetime, one row per HTTP attempt; T16-016 the content type class and length instead of a response excerpt, `in_flight`, `unknown` and `expired` rows; T16-014 "5 retries (6 attempts)" and `Retry-After` up to the lifetime; §4.9 `Notifier.Render`, secrets inside one `UseAll`, the webhook wire, no redirects; T16-019 the `redact.Policy` hook, fail closed, the default policy (tenant policy #604) |
| 1.12-rc | 2026-12-03 | #604: T16-019 the coverage rule with closed applied and exempt lists per integration; the organisation's policy at the render's version; an unusable policy fails the job with a `redaction` decision row, a failed read retries it with one refreshed `redaction_unavailable` row |
| 1.14-rc | 2026-12-03 | #601, #617, [ADR-0076](../adr/0076-notification-episodes-and-lineages.md) (Proposed): §4.8 the dispatcher folds the outbox into durable episodes and decides each deadline as of its time; the `GroupWait` contract (from the evaluator's pre-COMMIT `visible_at` stamp; a stall between stamp and COMMIT shortens it); cutoffs; empty groups restart from a future episode; the interim default route; T16-013 sent identities, random-id lineages, outbox consumed at ingest, one fenced transaction per deadline; T16-029 `notify` off retires the lineage, back on sends a fresh `first`, through `notify_revision`; §4.3 and §9 a new leader resumes the durable groups (no rebuild); §4.9 the labels on the wire (`pulsus_state`); new T16-040 (delivery needs a KEK); §10 `itest:dispatch-webhook`, `itest:alert-ha-failover` (dispatch part), `itest:outbox-idempotency` per integration |
| 1.15-rc | 2026-12-03 | #580: T16-039 the status route's statistics are the requesting organisation's, read from Postgres under row-level security (evaluation, outbox and delivery backlog, per-contact-point health) instead of the leader's cross-organisation stats; tick lag p99 is the `dash_alerting_tick_lag_seconds` metric; the route also reports `postgres.synchronousStandby`; ADR-0073 §11 amended to match (the `refused` change reason, the tenant-scoped statistics) |
| 1.16-rc | 2026-12-04 | #573 part A: §4.11 as built (packages, the narrowed `printf`, injection into the stored body, overrides and their save check, the template preview route, the defaults); T16-019 the three redaction passes and the finishing order with the exempt `[TEST] ` marker; T16-020 the budgets, total charging and the stored fallback flag; T16-027 the chat, email and webhook defaults (push deferred to #630); §5.1 the template preview route |
| 1.17-rc | 2026-12-04 | #528 (Part A): §5.1 `POST …/alerting/rules/preview` (a draft's condition ref planned as a tick, run on the exact grid of its step); §4.17 under Table 4.17b, pin and detach as saves of `links` until #579's link routes; Satisfies ALR-099 adds `itest:rule-preview` |
| 1.18-rc | 2026-12-04 | #574 part A: §4.9 the Slack (incoming webhook) and email (SMTP relay) notifiers as built, the kind binding of jobs; T16-014 SMTP replies (4xx retried, 5xx and local stops permanent); T16-019 `TestSlackFieldsClosed` and `TestEmailFieldsClosed`, only mailbox addresses exempt, display names never sent |
| 1.19-rc | 2026-12-04 | #575 part A, [ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) (Proposed): §4.8 routing (groups by receiver reference and label set, copies, placement at open and switch, the dispatcher-assigned boundary, merged timings, catch-up, per-rule notify and holds); T16-013 the boundary; T16-025 defaults only for unset root timings, durations at most 365 days; T16-029 per rule in a shared group; §3 and §10 `itest:routing-parity` |
| 1.20-rc | 2026-12-04 | #576 part A: §4.7 membership at freeze (the alerts each frozen body carries, the payload's alert `key`) and the job outcome kept by a `delivery_jobs` trigger, `notification_job_log` and `alert_notifications` in the T16-009 table; §4.16 the flap count is flap onsets on either kind of row; §5.1 the instance, instance list, history, notification and attempt routes (`state-at` and the live feed are part B); §6 the two tables |
| 1.21-rc | 2026-12-04 | #577 part A, [ADR-0078](../adr/0078-pipeline-watchdog-on-every-replica.md): T16-011 the pipeline watchdog runs lease-free on every replica (one per organisation through a row lock), pages `rule_not_evaluating` after 2 intervals, collapses into `evaluation_stalled`, and raises `no_leader`, `outbox_stalled` and `dispatch_stalled`; the leader gap from `vacant_since`; T16-017 the integration verdict (consecutive failures from a trigger, the exact 15-minute ratio, no floor) and meta-alerts enqueued directly on serialised lanes to the fallback contact point; T16-039 the status's `pipeline` member; T16-018 moves to #645 (part B); §3, §9 and §10 (`itest:meta-alert-fallback`, `chaos:rule-not-evaluating`, `chaos:leader-paging`) |
| 1.22-rc | 2026-12-08 | #629: §5.1 the rule create's `Idempotency-Key` (24 h, replay with the same canonical spec, 422 with another, concurrent repeats serialised on the key); §10 `itest:rule-create-idempotency` |
| 1.23-rc | 2026-12-08 | #630 part A: §4.11 as built (the push composition and budget, the compact link and its fixed window, `MaxBase` = 40, the preview's `push`), replacing the "push follow-up" sentence; T16-027 the push default as built (transport #662); T16-019 the push link passes the policy unchanged or the render fails; §5.1 `GET /a/{uid}/{fp}/{win}`; §12 the rejected push link alternatives |
| 1.24-rc | 2026-12-08 | #645 (part B of #577), [ADR-0079](../adr/0079-heartbeat-synthetic-tick-outside-the-groups.md): T16-018 the Watchdog is a synthetic per-organisation rule whose tick commits in its own fenced transaction; the dispatcher's `@heartbeat` send schedule (targets P = 60 s − W apart, freshness decided at the enqueue statement's clock) replaces the dedicated route; parked jobs with strict expiry; T16-006 names the heartbeat's leader writes; T16-039 `pipeline.heartbeat` and `pipeline.deploymentHeartbeat`; the alert pack moves to #659 |
| 1.25-rc | 2026-12-08 | #633: T16-015 as built (integration and host limits, host limits empty until measured; admission and send logs; no overtaking until a digest's body is frozen; lossless splits; an unknown host fails closed; email digest mode; test and meta jobs exempt; capability-gated activation, the atomic deactivation, digest jobs invisible to N−1, the rollback procedure); T16-017 the `rate_limits_inactive` kind; §10 `itest:rate-limit-digest`, `itest:email-digest`, `itest:rate-limit-activation` |
| 1.26-rc | 2026-12-09 | #640: §4.3 acks belong to an episode (the `episode` trigger), the ack transaction, Normal-only deletion; T16-026 an unfenced flag transition (as ADR-0073) delivered as `alerts.ack` frames in commit order; §4.8 the ack as a second outbox writer, consumed without folding, cutoff and cutover unchanged; §4.15 the v1 JSON feed as built; §4.16 MTTA per rule; §5.1 the ack and unack routes, the feed's upgrade, the summary's `acked` and `mttaMs`. Historical replay (`state-at`) moves to #666 |
| 1.27-rc | 2026-12-09 | #530: T16-036 checks `board.read` at save on each link the save adds or changes; §4.17 and §5.3 the detach route ships (`x-permission-any`, 200 for readers, 204 with `If-Match` ignored for board-write-only callers, `alert_rule.detach`; unreadable rules answer 404), the "until #579" note keeps pin only; §5.1 a keyed replay needs `alert.rule.read` on the stored rule, otherwise 422 with no body |
| 1.28-rc | 2026-12-09 | #529: §5.3 the rule list's facets count over every filter but `link`, `state` and the cursor; the `team`, `folder`, `kind` and `severity` filters as built; a board filter needs a live board with `board.read`; list items carry `ownerTeam` and `links: {count, boards}`; new route `GET …/alerting/rule-filter-options` (the readable rules' live readable boards, teams or folders; keyset pages ≤ 50; the read check on contributors) |
| 1.29-rc | 2026-12-12 | #527 part A: §4.17 promotion builds its drafts in the client from a seed and the panel, `rules/prefill` kept for entity, SLO and owner prefill; the inline editor as built (the workspace window, the frozen submission and its two-clock retry window; the backtest and handle are #673); §5.1 and §5.3 `POST …/rules/batch` (1 to 8, all or none, keyed as a create in its own table, cross-checked under the key's advisory lock), and a keyed replay the caller cannot read answers 403 `idempotency_replay_forbidden` (was 422) |
| 1.30-rc | 2026-12-12 | #579: Table 4.17a `unverified` is a link not yet checked (a newer board spec, a row of the previous release), retried by the sweeper; T16-032 board create recomputes too, the link locks and the checked head; §4.17 the pin route ships (`newPanel` layout) and re-sync's copy, keep and `rule.resync.var.unbound` rules; §5.3 `AlertRulePin`, `AlertRuleLinkDrift`, the pin keys (`rule.pin.newPanel.ref` included), 409 `unlinked`, the list's `unlinked` and `drifted` filters, facets and link summary; §10 `unit:link-state` and the lifecycle gate's race, lock order and sweeper |
| 1.31-rc | 2026-12-12 | #674: §4.17 and §5.3 re-sync's optional `expect {boardVersion, panelHash}`: a drifted link whose head moved from it is `409 conflict` `panelChanged`, nothing written; no body copies the head as before; §10 `e2e:rule-drift-resync` shows before/after previews (backtest figures with #673) |
| 1.32-rc | 2026-12-12 | #578: new §4.5.1 as built: the per-chunk backtest route on the evaluator's offset grid (`ruleUid`), `pastMs`, the zero-tick answer, the 500-series cap, `PriorityBacktest`; the client's chunking and join; the context route (`RouteSets`, the tenant-scoped `core.IncidentSource`, unavailable until #678); tick inputs, the event-driven simulation, the figures and pages, the approximations; §5.1 the backtest and context rows replace the draft's backtest row |
| 1.33-rc | 2026-12-12 | #670: §4.15 v1 as built, the snapshot's live rows as concurrent key spans (4 per snapshot, 8 page reads per replica) encoded outside the transaction and sent in key order; the §7 alert feed budget (100k snapshot ≤ 500 ms server time) is enforced by `bench:alert-feed-100k` ([T05](T05-testing-and-performance.md) §7.1) |
| 1.34-rc | 2026-12-12 | #672: §5.3 the export row (filters, read filtering, snapshot and deadline, limits of 500 rules and 16 MiB with their `too_broad` hints, order, headers); the pause and resume row with `409 managed`; the managed check's place in the order of checks; `AlertRule.folder` and `managedBy` (and on list items); §10 `unit:rule-yaml-canonical`, Satisfies ALR-103 |
| 1.35-rc | 2026-12-13 | #682: §5.3 the import row as built (the strict reader, the order of checks, unreadable rules as unused uids, the digest, the commit's locks and its 409, 413, 415, 422 and 503 answers); §4.17 Restore under the same id with the `eval_epoch` fence (`RuleTickState`, the epoch-checked mark, `stale` results dropped and reloaded); §10 `itest:rule-yaml-roundtrip` with a second organisation and the managed refusal |
| 1.36-rc | 2026-12-13 | #684: §4.1 SLO burn as an inline policy (objective, 1–4 window pairs) on an error-ratio ref, the core windowing the per-tick series and the evaluator's scope-keyed buffer instead of per-window instant queries; the ruler acceleration kept for SLO objects; new T16-041 (burn windows are computed in the core); §4.5 the burn backtest's lead (≤ 10 000 ticks, no fetch while it covers the windows); §5.3 `ref` on every condition type, `objective`, `windows`; §10 `prop:alert-burn-twin`, `itest:alerting-slo-burn`, `e2e:alert-drawer-burn`; Satisfies ALR-001, ALR-004, ALR-011, ALR-100 |
| 1.37-rc | 2026-12-13 | #673: §4.5 step 2 "within one frame" (clean workloads on (b) current within one frame of the handle's frame, none skipped; skipping only on noisy workloads, report-only; another value's result only as updating); §4.5.1 the sharded simulation (main thread up to 500 000 samples, else a pool of shard workers over shared or copied data, latest-wins runs keyed by rule, reuse on a threshold move, merged figures equal to one simulation, no silent fallback, the gap-keeping decimation); §4.17 the inline editor and promotion as built with the backtest chart (kinds, caption), handles, lanes, switcher and drag-to-create |
| 1.38-rc | 2026-12-13 | #684 part 2: §4.5.1 the SLO burn lead as built: one lead query per data key on the ladder, grown only, debounced 400 ms; the backtest unsupported until the lead covers the longest window; per-shard score buffers reused across policies; the burn placeholder's presence of finite values |
| 1.39-rc | 2026-12-13 | #627: §5.3 `createAlertRule` takes `paused` (one write: pause span, no pause audit), and the Idempotency-Key's request hash binds it (§5.1 too); §4.17 as built: the rule editor pins (both forms) through `…/links` with the link state from the answer, draws the drawer's backtest through one shared hook (30 d default, Fired lane only for linked rules, the preview for a condition the core cannot simulate), and Save paused |
| 1.40-rc | 2026-12-14 | #678: new §4.6.1 (the grouper as built: `origin` false and the `hops` seam; the time term `at ∈ [start − 10 min, last onset + 10 min]` with chained onsets, was \|Δonset\| ≤ 10 min; entering and leaving states, re-entry and resolution; the watermark, L = 2 min, and late events; deletions in event time; one fenced visit; the outbox prune bounded by the cursor, the 14-day cap and the clean-cut recovery with `gap_until`, both Postgres time; late Enters decided by the open incidents only; the N-1 prune check on the last visit); §4.5.1 the history filtered to the caller's data scope; §4.5.1 the context's history from `incidents` and its unavailable states; §3 ALR-011 and AI-039 rows add `itest:backtest-route` (real-source case), `itest:incident-grouping` and `prop:incident-fold-batching` |
| 1.41-rc | 2026-12-14 | #666: §4.3 carries (rule and interval, overdue carries at any tick), the row timers, `history_version` and `carry_since`, the replay hours and coverage, and the window bound; T16-009 table adds them; §4.15 the state at a past time as built, with its refusals (`outOfRetention` on the later of the two floors, `incomplete`, `tooBroad`); §5.1 the `state-at` route; §10 `itest:alert-replay-at-t`, `itest:alert-replay-cost`, `itest:state-at-old-binary` |
| 1.42-rc | 2026-12-14 | #662: §4.9 push delivery as built (settings, the `PDP1` v1 envelope T20 adopts, encryption per attempt, VAPID per organisation over the T20 draft, the job's `Topic`, the gone state per endpoint version ordered by the send sequence); residual duplicates for push; T16-014 as built (404 and 410 recorded gone); §4.10 the envelope; §5.1 the VAPID key route; §12 six rejected alternatives; §3 ALR-044 and ALR-055 with the push itests |
| 1.43-rc | 2026-12-14 | #628 part 1: §4.11 the template library as built (named sources compiled with the defaults into one set, the static save check and its keys, the in-use refusal by referrers that stop compiling, the advisory library lock and lock order, `"<id>.<version>"` ETags and audit, the render's one statement checked against the secrets' snapshot, the cache and the broken-library fallback, the preview's draft entry); §5.1 the five library routes and the preview's `library`; Satisfies ALR-064 adds `itest:template-library` |
| 1.44-rc | 2026-12-14 | #694 ([ADR-0080](../adr/0080-incident-groups-wait-for-the-grouper.md)): §4.6.1 the evaluator's frontier and floor, the frontier in Settle and the deletions, written organisations first, the stamps and the instance mapping with the recovery's; new §4.8.1 (routing by incident as built: `["@incident"]`, the keys, the bounded ingest gate, placement with `incident_routes` and rule fallbacks, the id-only payload, the new-route default, the simulator; `owner_of_origin` to #703; no stage-1 hold); §3 ALR-074 adds `itest:incident-routing`, SCN-006 `e2e:one-page-per-incident` |
| 1.45-rc | 2026-12-14 | #709: §4.11 the notification preview as built (the worker's render in one read-only snapshot, past jobs for their own contact point, digests' recovered prefix or `as_sent`, withheld alerts, template errors without source, the 4 MiB payload and 16 MiB answer); §5.1 `POST …/alerting/preview` as built, the draft's members beside it as `backtest/context`; Satisfies ALR-013 adds `e2e:rule-notification-preview`, ALR-064 `itest:notification-preview-parity` |
| 1.47-rc | 2026-12-14 | #693 part 1 ([ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md), Proposed): new §4.6.2 (origins, merges, roles and topology hops as built: stage-1 results as timed Analysis events stamped at their first read, the origin term, merge sets less sticky and human-resolved incidents, the lowest number survives, combined members, path compression, roles, the write order, routing untouched, the topology seam and its metric, the reads, the roll); new T16-042 (merges keep the lowest number and never re-route); §4.6.1 the score's seams and the Analysis kind in the fold order; §4.15 `originEntity`, member `role`, `mergedInto`, merged incidents never listed; §3 AI-039 and SCN-006 add `TestIncidentStoryboardGrouping` |
| 1.48-rc | 2026-12-15 | #707 part 1: §4.6.2 adds the topology cache as built and not wired in `serve`: the graph snapshot and its hop balls (equal to `GraphHops`), the answers and their expiry (`ErrTopologyLoad`, `ErrTopologyStale`, `ErrNoGraph` as `SameEntity`), scheduling from the job's start with bounded workers, one job per organisation, a never-loaded organisation queued by its first ask, results past `JobTimeout` counted as errors, abandonment and stuck organisations, EST-046's 60 s as the nominal start cadence with the Standard and Large tiers' completion bounds, the loader contract, the metrics and the failure log |
| 1.49-rc | 2026-12-15 | #706 ([ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md), Proposed): §4.6.2 the writer: `OnCommit` after committed visits, fold-time validation of a result's origin episode (`dash_alerting_incident_origin_obsolete_total`), the origin term only for a live origin episode at most an hour old, the clear, the recovery deleting the run records, the schema-35 roll; AI-001 cites [T15](T15-ai-rca-engine.md) and `itest:rca-stage1`; the production graph and `e2e:storyboard-f0` moved to #720 |
| 1.89-rc | 2026-12-29 | #883: §4.17 a re-sync is refused where it would misuse an All that the board no longer sends, and what holds after one, and raises a replaced query's data interval; the marks of a batch are locked in byte order of the uids; §5.1 and §5.3 the title of an alert's rule, `etag` in the list of rules |
| 1.96-rc | 2026-12-31 | [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md) §11: §4.8 what was muted when is recorded, and how long it is kept |
| 1.97-rc | 2027-01-01 | #990: T16-033 a marked link knows the board it was made for |
| 1.98-rc | 2027-01-01 | #990: T16-033 a marked link of which nobody knows the board |
| 1.95-rc | 2026-12-31 | [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md): the API of silences: §4.8 who may, what is broad, the confirmed count, an end that always works, rules that cannot be judged now, masks that are no values, nothing told of rules that the caller cannot read; §5.1 the routes; the simulator's `silencedBy` |
| 1.98-rc | 2027-01-01 | Owner decision: T16-003 a rule tells of missing data only if asked to, after its `for` and 3 evaluations; a firing alert without data is held for an hour and then gone, without a message; §4.4, T16-043 and the API schema follow; an alert that fired is over only when an evaluation saw it fine: it goes on through Error, NoData and a pause, and what it opened outside stays open until then |
| 1.99-rc | 2027-01-02 | T16-017 the watchdog warns of a copy of the audit log that stands still (ENT-019) |
| 1.94-rc | 2026-12-31 | [ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md) §10: §4.9 nothing older than what was sent, checked at the mark of every notification; T16-015 a digest needs no rule of its own |
| 1.93-rc | 2026-12-31 | [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md) §4 built: T16-015 half of each limit and a digest of their own for messages after a silence; §4.8 what a ticket hears at its end |
| 1.92-rc | 2026-12-30 | [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md) §1 to §3 built: §4.8 silences read at each deadline and look, `unmuted`, looks beside the regular deadlines; an edited contact point hears the ends of what it was told; §4.9 a silence never ends an episode |
| 1.91-rc | 2026-12-30 | §4.8.3, §4.9 an inhibited alert that changes its state, its group or its contact point is not told as ended while it runs: carried by alert, not by episode ([ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) §8) |
| 1.90-rc | 2026-12-30 | [ADR-0098](../adr/0098-silences-are-decided-at-the-deadline.md): §4.8 silences decided at the deadline, planned work as a silence, quiet hours on a route; §4.3 the evaluator sets neither flag; §5.1 no maintenance or mute timing routes |
| 1.87-rc | 2026-12-28 | #888 part A3f: T16-034, how an All of listed values is stored; §4.17, a re-sync that would misuse every value is refused |
| 1.88-rc | 2026-12-28 | §4.17 every way back of a deleted rule starts from Normal, and a create under its uid is one; T16-033 a uid used again binds no old link; §4.8.4 the policy is stored as it is sent, without the new-route default; §5.1 the uid of a deleted contact point |
| 1.86-rc | 2026-12-28 | #888 part A3e ([ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)): §4.17, a re-sync's added query and a pin's new panel keep the data interval |
| 1.85-rc | 2026-12-27 | #888 part A3d ([ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)): §4.2, T16-031 and §5.3: a query's data interval `scrapeMs`, spec version 2 only with it; the gauge `dash_alerting_rules_skipped` |
| 1.84-rc | 2026-12-26 | #879: §5.3 personal boards are missing boards to alerting, personal folders unknown ones |
| 1.83-rc | 2026-12-26 | #877: §5.3 the import refuses a new rule for a deleted board folder (`unknownFolder`) |
| 1.82-rc | 2026-12-26 | #856: T16-035 the Explore read runs for every chart with a time axis (line, bars, heatmap, state timeline); the board keeps the last answer while a refreshed window's is read |
| 1.81-rc | 2026-12-23 | #757 ([ADR-0088](../adr/0088-a-tickets-create-is-stamped-before-it-is-sent.md), Proposed): §4.9 tickets (the stamp, the hold, the flow) and Jira as built; T16-014 its 409 and its several requests; §4.10 and §3 ALR-055: ServiceNow events through the webhook, its incidents not built (#833); §4.11 the wiki mode |
| 1.80-rc | 2026-12-23 | #806 ([ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md) §9, [ADR-0074](../adr/0074-delivery-claims-marks-and-stored-bodies.md) §4): T16-015 a digest that its receiver refuses is sent once more in a short form |
| 1.79-rc | 2026-12-23 | #792 part 3 (#794, #795 part 2): §4.11 the links of messages open the alert itself |
| 1.78-rc | 2026-12-23 | #792 part 2: T16-043 the event by its address, its messages, its series, an ack that names its run; §5.1 the routes |
| 1.77-rc | 2026-12-23 | #814: §4.5 the default window is 7 d; §4.5.1 requests of one length (6 h up to 7 d, 23 h above) with dropped points, three at a time for all reads, a timed-out request sent again once, Retry for what is missing, when a backtest says that its data is averaged; the route's deadline 10 s; the fetch targets |
| 1.76-rc | 2026-12-23 | #789 ([ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md) §8, Proposed): T16-015 a digest leaves out what a later message of the group told; §4.9 |
| 1.75-rc | 2026-12-23 | #771: §4.8.3 a policy version holds a contact point only while it can still send; the delete makes the switch when nothing goes by the routed version |
| 1.74-rc | 2026-12-22 | #765: T16-016 the 7-day counts and the latest failure from the outcome trigger, the mark "Last message failed", a message without a try counts once, as unsent, and never for a paused rule |
| 1.73-rc | 2026-12-22 | #790 ([ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md) §7, Proposed): §4.9 a refused message that took alerts over is sent again without them, after the older message; T16-014 that refusal can cut the older one's `Retry-After` short |
| 1.72-rc | 2026-12-22 | #792 part 1: new T16-043 (an alert event, the event list and what it says is unknown, overdue rules too); §5.1 `GET /alerting/events` |
| 1.71-rc | 2026-12-22 | #756: §4.9 incident.io as built (one-way: the fixed host, the token bound to its source, the event, the refusals by kind, what is not verified, the roll); T16-014 a 409 with the reason `conflict` is retried; §4.11 the Markdown mode; §4.10 and §3 ALR-055 |
| 1.70-rc | 2026-12-22 | #772 ([ADR-0086](../adr/0086-messages-of-a-group-are-claimed-in-order.md), Proposed): §4.9 the messages of a group in order for every kind but PagerDuty (the lane by group key, the claim, the ends taken over at the freeze, the mark, stuck jobs, the limits, the roll); T16-014 what a retry holds back; T16-015 digests excepted; T16-038 the claim's order; §4.11 a resolved message looks nothing up |
| 1.69-rc | 2026-12-22 | #795 part 1: §4.11 every link of a message opens a page of the app (the old addresses stay and the client replaces them, the tenant, the time range); §5.1 a browser's refused `GET /a/{uid}/{fp}/{win}` gets the client document |
| 1.68-rc | 2026-12-22 | #764 part B: §5.1 moving a role between contact points; §4.8.4 YAML import and export on the Routing page |
| 1.67-rc | 2026-12-22 | #783: §4.11 a new alert leads the default title (` (new)`), the push link and the lists: new for an integration until a delivered message carried it in its current run, read from the history before the freeze, the marks stored in the job's payload, `runStart` from the dispatcher, `.New`, `.NewCount` and the webhook's `new`; §4.7 the worker reads the membership for wording only |
| 1.66-rc | 2026-12-22 | #764: §4.8.4 where a rule's alerts go and what a draft moves (`routing/destinations`), `newRoutes=asWritten`, the Routing page as built; §5.1 both; §3 test ids |
| 1.65-rc | 2026-12-22 | #776: §4.11 the default title names what fires whatever the group is by (`.AlertName`: the group's or the rule's name, or the lead alert's and `+ N more`), under the policy key `alertname`; the push link and the lists take the same lead alert; T16-027 points to it |
| 1.64-rc | 2026-12-22 | #767: T16-028 a test the egress policy refused names the rule, never the destination |
| 1.63-rc | 2026-12-22 | #763: §4.9 the contact point editor as built; §5.1 the contact point reads give `managedBy` and the list `routeCount`; §3 test ids |
| 1.62-rc | 2026-12-22 | #754 code reviews r3 and r4: §4.9 an ordered integration gets no resolve while an inhibited member is carried; a routed rule that stops notifying retires no lineage; a superseded job with a known failed attempt counts that failure unless a newer job of its lane was delivered; the pause and meta notes; the fallback edit in admin edits |
| 1.63-rc | 2026-12-22 | #603: the VAPID key route is revalidated on every use (`private, no-cache`), as the key can be replaced after a KEK loss |
| 1.61-rc | 2026-12-21 | #755: §4.9 Microsoft Teams as built (one-way through a Workflows webhook: the URL as a credential, the Adaptive Card, its size limit, answers, the roll); T16-014 its HTTP rows; §4.10 notes it; §3 ALR-055 adds `itest:teams-delivery` and `itest:teams-contact-point` |
| 1.60-rc | 2026-12-22 | #754 code and plan reviews r2: §4.9 PagerDuty's dedup key per integration and lineage, latest-wins order lanes (`order_key`, `order_seq` under the group's lock, supersede by a newer job, hold behind an in-flight one), the claim bound on ordered sends and the accepted residual, the retirement resolve (`retired`, `emptied`), admin edits, the refusals and the roll at migration 41; §3 ALR-055 adds `itest:pagerduty-resolve-handoff` and `itest:delivery-order` |
| 1.59-rc | 2026-12-17 | #754: §4.9 PagerDuty Events API v2 as built (one-way: settings, the event stored without the routing key, the group id as dedup key, severity mapping, digests one member per event, failure classes, the roll); T16-014 its HTTP rows; §4.10 drops Opsgenie (end of sale) from the v1 tier and the two-way list, JSM Operations stays; §3 ALR-055 adds `itest:pagerduty-delivery` and `itest:pagerduty-contact-point` |
| 1.58-rc | 2026-12-17 | #602 ([ADR-0085](../adr/0085-credential-requests-in-webhook-delivery.md), Proposed): §4.9 webhook client certificates and OAuth2 client credentials as built (settings, the binding, credential requests before the mark, the token cache, `not_sent`, the roll-out gate); T16-014 the token budget, the `oauth2_token` and `token_rejected` rows, receiver attempts less `not_sent_attempts`; §3 ALR-055 adds `itest:webhook-mtls` and `itest:webhook-oauth2`; the proxy is #602 part B (#750) |
| 1.57-rc | 2026-12-17 | #647: T16-032 Explore hashes its query under each ref A–D and is covered on the request's tenant binding (a tenantless rule: the first binding); T16-035 the Explore read `GET …/alerting/explore/overlays` (every readable match, no cap, the synthetic `explore` panel, no query text; a match on a ref the condition does not compare draws no line); §4.17 diagram, §8 route row; Satisfies ALR-040 gains `itest:explore-overlays-read` and `unit:rule-query-hash` |
| 1.56-rc | 2026-12-17 | #744 (owner): §7 evaluation capacity is 2,000 rules and 50,000 instances per tenant-cluster (was 20k and 500k, never an owner decision); §4.2 the worker sizing note (33 ticks/s needed), §4.2.1 and ADR-0073 §12's switch criteria, §10 `bench:leader-capacity` at the new size; T16-018's heartbeat writer bound restated (independent of the rule count; 960 organisations is the boundary at 64 workers and 2 s); §12 the `ALERTS` sample volume at 50,000 instances |
| 1.55-rc | 2026-12-16 | #737 ([ADR-0084](../adr/0084-leader-liveness-is-scheduler-progress.md), amending ADR-0073 §2): §4.2 liveness is the evaluator's progress (a mark per committed chunk of ordinary rule ticks and per confirmed idle), the interleaved `Step`, `ErrNoProgress` joined with the other errors; the evaluator's queue (32 × workers), jobs bound to their term's token, superseded ticks, the per-term guard and call gate; §4.6.1 indexed fold candidates, the visit goroutine and its overrun skip, the adaptive batch, one numbering statement per visit |
| 1.54-rc | 2026-12-16 | #591 code review r1: §10 `bench:leader-capacity` checks probe coverage across the whole window with both boundaries (≥ 19 starts inside, no gap > 30 s, p99 jitter ≤ 1 s) and the last renewal's age at the window's end |
| 1.53-rc | 2026-12-16 | #591: §10 the HA chaos bullet states `chaos:leader-kill` as built (3 replicas, 20 SIGKILLs, ≥ 10,000 derived firings each matched to one outbox row and one transition row, 0 missed ticks; nothing asserted at a receiver) and the receiver-side proofs separately (`itest:alert-ha-failover`'s dispatch part, `itest:delivery-claim-expiry`); `bench:leader-capacity` runs the full leader (delivery on, 1,500 bindings, the prober at its bound) on PostgreSQL 16 with `DASH_BENCH=1` and adds the lease, dispatch, prober and takeover checks; §3 ENT-029's `chaos:leader-kill` evidence reworded |
| 1.52-rc | 2026-12-16 | #635 ([ADR-0077](../adr/0077-policy-groups-by-receiver-and-label-set.md) amended): new §4.8.3 (inhibition rules in the policy document, versioned sources read as of W with the rule heads in effect at W, carried members, the inhibited decision row; used-by with `rule_routes` and the confirmed delete; the YAML import and export; the chunked cut planned from one snapshot, its durable freeze and the sources guard); §4.8 points to it; §5.1 the import, export, used-by and simulate rows; §10 routing parity with inhibition, the part B gates and the `bench:policy-cutover` budgets |
| 1.51-rc | 2026-12-16 | #593: §4.2 clarifies the PulsusDB-partition yield of ADR-0073 §8 as built: an answer is headers counted at receipt; the 60 s window with a call in it; the `runtimeinfo` probe per PulsusDB binding of every organisation with a rule, in its own slot at phase + k·15 s, 5 s timeout, in the binding's reserved alerting probe slot; the scale bound of 1,500 bindings per process with its log and `dash_alerting_probe_over_capacity`; `okAtMs` in Postgres time; the peer test (heartbeat ≤ 15 s, not wedged, `okAtMs` ≤ 30 s); the generation re-check at acceptance; `NOTIFY`, ≤ 1 yield per 5 min; the targeted handoff (code review r1 #1): the freshest peer is the successor, `job_leases.successor` and `handoff_until` for one TTL enforced by the `job_leases_handoff_bar` trigger for every binary, barred candidates retry at `handoff_until`, the 2·TTL hold-off, no release by holder after a failed yield statement; §3 ENT-029 adds `itest:alerting-pulsusdb-yield` |
| 1.50-rc | 2026-12-15 | #703 part 1 ([ADR-0083](../adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md), Proposed): new §4.8.2 (owner of origin as built behind the `Owners` seam: `ownerOfOrigin` and its validation, `@owner:` keys, the bounded per-pass view, the entity fixed at the first page, the receiver pair, the supersede, the send gate at the mark and at a digest's freeze, gated rows, the lock order, residuals, the roll); §4.8.1 `owner_of_origin` points to it; T16-038 the superseded exception; §5.1 and §5.3 the wire fields; §13 T16-8 (part 2's team contact points); §3 ALR-073 adds `itest:owner-send-gate` |
| 1.46-rc | 2026-12-14 | #695 part 1: §4.15 incidents as built (`incidents.subscribe`, the paged snapshot, resolved rows only for held incidents, the list's filters on R, deltas, `incidents.counters`, the held set, rule notices, the alert row's `incident`; visibility from R and the derivation table; the interim care score; the detail's timeline; `origin_entity` waits for #693, `firstEntity` meanwhile); §4.6.1 the human resolve, the resolve guard, no re-entry of a human resolve, a reopen clears the ack; §5.1 the list, the detail, ack, unack and resolve; §3 ALR-042 and AI-039 add `itest:incident-feed` and `itest:incident-api` |

**Changes versus the draft:**
1. **§4.7 rewritten (ADR-0012).** The draft wrote transitions and notifications as OTLP logs to
   PulsusDB and `ALERTS`/`ALERTS_FOR_STATE` by remote write, with a 30-day Postgres hot copy. Now
   transitions and deliveries live only in Postgres (13-month default retention), and `ALERTS`,
   `ALERTS_FOR_STATE` and the `{source="pulsus-dash", kind=…}` streams (replacing
   `service.name=pulsus-dash`, `pulsus.event.kind=…`) are virtual sources computed by the planner
   and **not written anywhere**. The label contract is fixed here. The Sankey reads Postgres; the
   recovery fallback to `ALERTS_FOR_STATE` in PulsusDB is replaced by Postgres reconciliation.
2. **No ruler dependency.** SLO burn ratios are evaluated by Dash; PulsusDB recording rules are an
   opt-in accelerator only (ALR-004, ALR-087). Anomaly rules read the Postgres-backed
   `pulsus_anomaly_score`, not a written-back series, and stay in Dash after R15.
3. **Heartbeat (ALR-070).** The draft's direct singleton ping is removed, because it would keep the
   heartbeat alive with the evaluator or router stopped. The Watchdog emits a heartbeat outbox event
   every tick.
4. **States, views and flapping** aligned to 07 Tables 3.2 and 3.3: state names and glyphs, severity
   → health, NoData/Error → Unknown with a `stale` flag for keep-last, flapping ≥ 6 transitions per
   60 min with damping until two evaluations agree. New §4.15 alert-set feed for the seven views, ack
   propagation ≤ 1 s, and §4.16 history, ops-metric definitions and the noise report.
5. **Endpoint tiers** re-cut to 07 Table 7.1's v1 (M-UI4) / v2 (M-UI5) split, with native vs recipe
   as the build method: forwarding to an external Alertmanager and webhook-based chat added to v1;
   BMC Helix, Freshservice, Zendesk, Vonage, SNS SMS, Sensu Go and the AI-agent webhook added to v2;
   two-way ITSM sync made explicit.
6. **Page deadline.** The draft added a 5 s RCA hold after a 10 s `group_wait` plus 2 s delivery
   (≈ 17 s). The hold is now capped at first firing + 12 s so the page meets SCN-007's 15 s.
7. **New rules from 07:** evaluation watchdog for rules that stop evaluating (ALR-047), required
   silence reason and expiry nudges (ALR-077), decision rows for muted/silenced/inhibited/coalesced
   notifications (ALR-060, ALR-076), TEST marking (ALR-061), `notify: false` composites (ALR-003),
   sticky human merges (ALR-037), minimum interval 30 s to meet ENT-029.
