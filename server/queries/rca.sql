-- T15 stage 1 (#706, ADR-0082): the runner's reads of one incident's inputs, its run record, the
-- sweep's page, and the grouper's fold-time check of a result's origin episode. Every statement
-- names org_id (T11-002) and runs in an organisation-bound transaction.

-- RCAIncident is the incident's state for a run: open, merged, its window's bounds and its applied
-- origin unit (null: none).
-- name: RCAIncident :many
SELECT (status = 'open')::boolean AS open, (merged_into IS NOT NULL)::boolean AS merged, opened_at, last_onset_at, origin_unit
FROM incidents WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id);

-- RCAIncidentForShare is RCAIncident in the run's write, the row locked FOR SHARE (a grouper visit
-- or a human resolve waits for the write, and the write for them).
-- name: RCAIncidentForShare :many
SELECT (status = 'open')::boolean AS open, (merged_into IS NOT NULL)::boolean AS merged, opened_at, last_onset_at, origin_unit
FROM incidents WHERE org_id = sqlc.arg(org_id) AND id = sqlc.arg(id) FOR SHARE;

-- RCAIncidentEntities is the incident's distinct member entities, at most 501 (the caller caps).
-- name: RCAIncidentEntities :many
SELECT DISTINCT entity_key::text AS entity_key FROM incident_alerts
WHERE org_id = sqlc.arg(org_id) AND incident_id = sqlc.arg(id) AND entity_key IS NOT NULL ORDER BY 1 LIMIT 501;

-- RCAEntityOnsets is, per entity of keys, the earliest start of a current active episode (an active
-- member of any incident of the organisation whose instance is pending or firing) within
-- [from_at, to_at].
-- name: RCAEntityOnsets :many
SELECT a.entity_key::text AS entity_key, min(i.active_at)::timestamptz AS onset
FROM incident_alerts a JOIN alert_instances i ON i.org_id = a.org_id AND i.rule_id = a.rule_id AND i.labels_hash = a.labels_hash
WHERE a.org_id = sqlc.arg(org_id) AND a.active AND a.entity_key = ANY(sqlc.arg(keys)::text[])
  AND i.state IN ('pending', 'firing') AND i.active_at BETWEEN sqlc.arg(from_at) AND sqlc.arg(to_at)
GROUP BY a.entity_key;

-- RCARun is the incident's latest run record: its inputs hash and unit (null: no candidate).
-- name: RCARun :many
SELECT inputs_hash, unit FROM incident_origin_runs WHERE org_id = sqlc.arg(org_id) AND incident_id = sqlc.arg(id);

-- RCAPendingResults is the incident's results not folded yet.
-- name: RCAPendingResults :one
SELECT count(*) FROM incident_origin_results WHERE org_id = sqlc.arg(org_id) AND incident_id = sqlc.arg(id);

-- RecordOriginRun writes the incident's run record (one row per incident, replaced by each run).
-- name: RecordOriginRun :exec
INSERT INTO incident_origin_runs (org_id, incident_id, inputs_hash, engine_version, degraded, unit, fencing, ran_at)
VALUES (sqlc.arg(org_id), sqlc.arg(id), sqlc.arg(inputs_hash), sqlc.arg(engine_version), sqlc.arg(degraded), sqlc.narg(unit),
  sqlc.arg(fencing), clock_timestamp())
ON CONFLICT (org_id, incident_id) DO UPDATE SET inputs_hash = excluded.inputs_hash, engine_version = excluded.engine_version,
  degraded = excluded.degraded, unit = excluded.unit, fencing = excluded.fencing, ran_at = clock_timestamp();

-- RCAOpenIncidentsAfter is the sweep's page: the open, unmerged incidents numbered after after.
-- name: RCAOpenIncidentsAfter :many
SELECT id, number FROM incidents
WHERE org_id = sqlc.arg(org_id) AND status = 'open' AND merged_into IS NULL AND number > sqlc.arg(after)
ORDER BY number LIMIT sqlc.arg(lim)::int;

-- OriginEpisodeLive reports whether an episode of entity that started at onset is still current:
-- an active member of any incident of the organisation on entity whose instance is pending or
-- firing with that active_at, to the millisecond (a unit names its onset in milliseconds, T15-004;
-- the grouper's fold-time check, ADR-0082 decision A, and its origin term, #706 r1 #1).
-- name: OriginEpisodeLive :one
SELECT EXISTS (SELECT 1 FROM incident_alerts a JOIN alert_instances i ON i.org_id = a.org_id AND i.rule_id = a.rule_id
  AND i.labels_hash = a.labels_hash
  WHERE a.org_id = sqlc.arg(org_id) AND a.active AND a.entity_key = sqlc.arg(entity)::text AND i.state IN ('pending', 'firing')
    AND date_trunc('milliseconds', i.active_at) = date_trunc('milliseconds', sqlc.arg(onset)::timestamptz))::boolean AS live;

-- DeleteAllOriginRuns deletes every run record of the organisation (the grouper's recovery).
-- name: DeleteAllOriginRuns :exec
DELETE FROM incident_origin_runs WHERE org_id = sqlc.arg(org_id);
