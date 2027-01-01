//go:build itest

package history_test

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// costPlan is one EXPLAIN (ANALYZE, BUFFERS) of a state-at statement: the leaves scanned per
// partitioned table, the rows each relation family produced and discarded, and those it produced.
type costPlan struct {
	leaves map[string]map[string]bool // family → leaves
	rows   map[string]float64         // family → rows visited (returned + removed) × loops
	out    map[string]float64         // family → rows returned × loops
	whole  map[string]float64         // leaf → rows visited by sequential scans
	ms     float64
}

var costFamily = regexp.MustCompile(`^(alert_transitions|alert_transition_carries|rule_eval_stats|alert_replay_hours|alert_rule_versions|alert_rules)`)

func costWalk(n map[string]any, p *costPlan) {
	if rel, ok := n["Relation Name"].(string); ok {
		if f := costFamily.FindString(rel); f != "" {
			loops, _ := n["Actual Loops"].(float64)
			rows, _ := n["Actual Rows"].(float64)
			removed, _ := n["Rows Removed by Filter"].(float64)
			recheck, _ := n["Rows Removed by Index Recheck"].(float64)
			p.rows[f] += (rows + removed + recheck) * max(loops, 1)
			p.out[f] += rows * max(loops, 1)
			if n["Node Type"] == "Seq Scan" {
				p.whole[rel] += (rows + removed + recheck) * max(loops, 1)
			}
			if p.leaves[f] == nil {
				p.leaves[f] = map[string]bool{}
			}
			p.leaves[f][rel] = true
		}
	}
	if kids, ok := n["Plans"].([]any); ok {
		for _, k := range kids {
			costWalk(k.(map[string]any), p)
		}
	}
}

// costExplain runs EXPLAIN (ANALYZE, BUFFERS) of sql as the app role in a transaction bound to the
// organisation as the service's is.
func (e *henv) costExplain(t *testing.T, name, sql string, args ...any) costPlan {
	t.Helper()
	raw := storetest.BoundQueryString(t, e.tdb.AppURL, e.org, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, args...)
	var plans []map[string]any
	if err := json.Unmarshal([]byte(raw), &plans); err != nil {
		t.Fatal(err)
	}
	p := costPlan{leaves: map[string]map[string]bool{}, rows: map[string]float64{}, out: map[string]float64{}, whole: map[string]float64{}}
	costWalk(plans[0]["Plan"].(map[string]any), &p)
	p.ms, _ = plans[0]["Execution Time"].(float64)
	t.Logf("%s: %.1f ms, rows %v, leaves %v", name, p.ms, p.rows, p.leaves)
	return p
}

// namedArgs orders a statement's named arguments.
func namedArgs(t *testing.T, names []string, vals map[string]any) []any {
	t.Helper()
	out := make([]any, len(names))
	for i, n := range names {
		v, ok := vals[n]
		if !ok {
			t.Fatalf("no value for %s", n)
		}
		out[i] = v
	}
	return out
}

// itest:alert-replay-cost (TestStateAtCost, finding 4): 13 past monthly leaves, 50 rules, 2 000
// instances in 300-day episodes acked at their start with daily carries, full coverage, and 400 000
// other rows. At the oldest time answerable (the floor + 49 h) and at now − 1 h, for one rule of 40
// instances and for every rule, the answer has every instance firing since its start and acked at
// its start; and each statement, as EXPLAIN (ANALYZE, BUFFERS) shows it, scans at most 2 leaves per
// class of each history table, visits no more rows of them than the authorised rules have in the
// window (nothing before lo; a leaf may be read whole when it has at most fewPages or the window holds a
// tenth of it, as the window of every rule does until about the 20th of a month), at most 49 coverage rows, and at most 49 stats rows per rule from the
// window's daily leaves.
func TestStateAtCost(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			now := time.Now().UTC().Truncate(time.Minute)
			e.clock.Set(now)
			e.monthLeaves(t, "alert_transitions_r13", 13)
			e.monthLeaves(t, "alert_transition_carries_r13", 13)
			org := uuid.UUID(e.org)
			sup := e.tdb.SuperURL
			folder := e.super.String("SELECT id::text FROM folders WHERE org_id = $1 LIMIT 1", org)
			storetest.Exec(t, sup, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT $1, ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'cost-' || g, $2::uuid, gen_random_uuid(), 'cost ' || g,
				  'threshold', 1, 1, 0 FROM generate_series(1, 50) g`, org, folder)
			storetest.Exec(t, sup, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
				SELECT $1, ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 1, '{"severity":"SEV2","ownerTeam":"t"}', 1,
				  sha256(g::text::bytea), 'local', 'api', now() - interval '400 days' FROM generate_series(1, 50) g`, org)
			ruleOf := `('00000000-0000-4000-8000-' || lpad((i / 40 + 1)::text, 12, '0'))::uuid`
			start := `(now() - interval '300 days' + i * interval '1 minute')`
			binding := e.super.String("SELECT id::text FROM tenant_bindings WHERE org_id = $1 LIMIT 1", org)
			// The 2 000 episodes: the firing row, the ack at the start, a carry a day.
			storetest.Exec(t, sup, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
				from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, state_since, active_at, fired_at)
				SELECT $1, 13, `+start+`, gen_random_uuid(), `+ruleOf+`, 1, int8send(i), 'state', 'normal', 'firing', `+start+`, 0, 0, 'SEV2', $2::uuid,
				  jsonb_build_object('host', 'h' || i), 1, 'ok', `+start+`, `+start+`, `+start+` FROM generate_series(0, 1999) i`, org, binding)
			storetest.Exec(t, sup, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
				from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, actor_kind, actor_id)
				SELECT $1, 13, `+start+` + interval '1 minute', gen_random_uuid(), `+ruleOf+`, 1, int8send(i), 'flag', 'firing', 'firing', `+start+`, 0, 1,
				  'SEV2', $2::uuid, jsonb_build_object('host', 'h' || i), 0, 'ok', 'local', $3::uuid FROM generate_series(0, 1999) i`,
				org, binding, core.LocalPrincipalID)
			storetest.Exec(t, sup, `INSERT INTO alert_transition_carries (org_id, rclass, at, id, rule_id, rule_version, labels_hash, reason, state, state_since,
				flags, data_status, active_at, fired_at, severity, labels, tenant_binding_id, acked_by, acked_at, fencing)
				SELECT $1, 13, `+start+` + d * interval '1 day', gen_random_uuid(), `+ruleOf+`, 1, int8send(i), 'interval', 'firing', `+start+`, 0, 'ok',
				  `+start+`, `+start+`, 'SEV2', jsonb_build_object('host', 'h' || i), $2::uuid, $3::uuid, `+start+` + interval '1 minute', 1
				FROM generate_series(0, 1999) i, generate_series(1, 299) d WHERE `+start+` + d * interval '1 day' < now()`, org, binding, core.LocalPrincipalID)
			// 400 000 other rows: 4 000 normal instances' flag rows over 13 months.
			storetest.Exec(t, sup, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
				from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, state_since)
				SELECT $1, 13, now() - interval '390 days' + (j * 100 + k) * interval '84 seconds', gen_random_uuid(),
				  ('00000000-0000-4000-8000-' || lpad((j % 50 + 1)::text, 12, '0'))::uuid, 1, int8send(100000 + j), 'flag', 'normal', 'normal',
				  now() - interval '396 days', 0, 0, 'SEV2', $2::uuid, jsonb_build_object('host', 'o' || j), 1, 'ok', now() - interval '396 days'
				FROM generate_series(0, 3999) j, generate_series(0, 99) k`, org, binding)
			storetest.Exec(t, sup, "INSERT INTO alert_replay_coverage (org_id, since) VALUES ($1, now() - interval '400 days')", org)
			storetest.Exec(t, sup, `INSERT INTO alert_replay_hours (org_id, hour) SELECT $1, h FROM generate_series(date_trunc('hour', now() - interval '399 days'),
				now(), interval '1 hour') h`, org)
			storetest.Exec(t, sup, `INSERT INTO rule_eval_stats (org_id, rclass, hour, rule_id, evals, errors, late, missed, missed_ranges, dur_sum_ms, dur_max_ms)
				SELECT $1, 30, h, ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 60, 0, 0, 0, '[]', 1, 1
				FROM generate_series(date_trunc('hour', now() - interval '29 days 23 hours'), now(), interval '1 hour') h, generate_series(1, 50) g`, org)
			storetest.Exec(t, sup, "ANALYZE")

			floor, err := time.Parse(time.RFC3339Nano, storetest.BoundQueryString(t, e.tdb.AppURL, e.org,
				`SELECT to_char(greatest(pulsus_floor('alert_history'), pulsus_floor('eval_health')) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`))
			if err != nil {
				t.Fatal(err)
			}
			small := e.smallLeaves(t)
			one := "cost-7"
			oneID := uuid.MustParse("00000000-0000-4000-8000-000000000007")
			for _, at := range []time.Time{floor.Add(49 * time.Hour), now.Add(-time.Hour)} {
				for _, uids := range [][]string{{one}, nil} {
					r := e.stateAt(t, at, uids...)
					rows := r.rows(t)
					want := 2000
					if uids != nil {
						want = 40
					}
					if len(rows) != want {
						t.Fatalf("at %v rule=%v: %d rows, want %d", at, uids, len(rows), want)
					}
					for _, row := range rows {
						if row["state"] != "firing" || !slices.Contains(flagsOf(row), "acked") || int64(row["ackedAt"].(float64)) != int64(row["since"].(float64))+60000 {
							t.Fatalf("at %v: row %v, want firing and acked at its start", at, row)
						}
					}
				}
				lo := at.Add(-core.StateAtLookback)
				var all []string
				for g := 1; g <= 50; g++ {
					all = append(all, fmt.Sprintf("00000000-0000-4000-8000-%012d", g))
				}
				for _, ids := range [][]string{{oneID.String()}, all} {
					inWindow := storetest.QueryInt(t, sup, `SELECT (SELECT count(*) FROM alert_transitions WHERE rule_id = ANY($1::uuid[]) AND at >= $2 AND at <= $3)
						+ (SELECT count(*) FROM alert_transition_carries WHERE rule_id = ANY($1::uuid[]) AND at >= $2 AND at <= $3)`, ids, lo, at)
					p := e.costExplain(t, "window", store.StateAtWindowSQL, uuid.UUID(e.org), ids, lo, at)
					for _, f := range []string{"alert_transitions", "alert_transition_carries"} {
						if n := len(p.leaves[f]); n > 2 {
							t.Errorf("window at %v: %d leaves of %s, want at most 2", at, n, f)
						}
					}
					v := p.rows["alert_transitions"] + p.rows["alert_transition_carries"]
					for leaf, read := range p.whole {
						in := storetest.QueryInt(t, sup, "SELECT count(*) FROM public."+leaf+" WHERE rule_id = ANY($1::uuid[]) AND at >= $2 AND at <= $3", ids, lo, at)
						if small[leaf] || float64(10*in) >= read {
							v -= read - float64(in)
						}
					}
					if v > float64(inWindow) {
						t.Errorf("window at %v over %d rules: %.0f rows visited, want at most the %d in the window", at, len(ids), v, inWindow)
					}
					sql, names := statement(t, "RuleEvalGaps")
					p = e.costExplain(t, "RuleEvalGaps", sql, namedArgs(t, names, map[string]any{"org_id": org, "ids": ids, "lo": lo, "t": at,
						"max_gap_s": core.StateAtMaxGap.Seconds()})...)
					// rule_eval_stats has no index by rule: the scan reads the window's daily leaves (all
					// the organisation's rules of those days) and returns the requested rules' hours.
					if v := p.out["rule_eval_stats"]; v > float64(49*len(ids)) {
						t.Errorf("RuleEvalGaps at %v: %.0f stats rows over %d rules, want at most 49 each", at, v, len(ids))
					}
					if n := len(p.leaves["rule_eval_stats"]); n > 3 {
						t.Errorf("RuleEvalGaps at %v: %d daily leaves, want at most the window's 3", at, n)
					}
				}
				sql, names := statement(t, "ReplayCoverage")
				p := e.costExplain(t, "ReplayCoverage", sql, namedArgs(t, names, map[string]any{"org_id": org, "lo": lo, "t": at})...)
				if v := p.rows["alert_replay_hours"]; v > 49 {
					t.Errorf("ReplayCoverage at %v: %.0f hour rows, want at most 49", at, v)
				}
				sql, names = statement(t, "RulesAt")
				p = e.costExplain(t, "RulesAt", sql, namedArgs(t, names, map[string]any{"org_id": org, "t": at, "uids": []string{}})...)
				if p.ms > 5000 {
					t.Errorf("RulesAt at %v: %.0f ms", at, p.ms)
				}
			}
			if t.Failed() {
				return
			}
			t.Logf("cost: rows %d transitions, %d carries", storetest.QueryInt(t, sup, "SELECT count(*) FROM alert_transitions"),
				storetest.QueryInt(t, sup, "SELECT count(*) FROM alert_transition_carries"))
		})
	}
}
