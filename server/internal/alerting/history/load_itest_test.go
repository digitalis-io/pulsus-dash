//go:build itest

package history_test

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The load bounds (#576 §5, §7): each page statement of queries/alerthistory.sql runs, as the app
// role under RLS, over a large fixture with EXPLAIN ANALYZE: the big tables are reached by index
// only, the rows visited stay within twice the page plus the scan cap, and each runs in at most
// 5 s. The statements are read from the query file, so the plans measured are the ones served.

// statement returns the SQL of the named query with each sqlc.arg/narg replaced by $n (in order of
// first use) and the argument names in that order.
func statement(t *testing.T, name string) (string, []string) {
	t.Helper()
	b, err := os.ReadFile("../../../queries/alerthistory.sql")
	if err != nil {
		t.Fatal(err)
	}
	parts := regexp.MustCompile(`(?m)^-- name: `).Split(string(b), -1)
	for _, p := range parts[1:] {
		head, body, _ := strings.Cut(p, "\n")
		if strings.Fields(head)[0] != name {
			continue
		}
		var lines []string
		for _, l := range strings.Split(body, "\n") {
			if !strings.HasPrefix(strings.TrimSpace(l), "--") {
				lines = append(lines, l)
			}
		}
		sql := strings.TrimSuffix(strings.TrimSpace(strings.Join(lines, "\n")), ";")
		var names []string
		sql = regexp.MustCompile(`sqlc\.n?arg\((\w+)\)`).ReplaceAllStringFunc(sql, func(m string) string {
			n := regexp.MustCompile(`\((\w+)\)`).FindStringSubmatch(m)[1]
			for i, x := range names {
				if x == n {
					return fmt.Sprintf("$%d", i+1)
				}
			}
			names = append(names, n)
			return fmt.Sprintf("$%d", len(names))
		})
		return sql, names
	}
	t.Fatalf("no statement %s", name)
	return "", nil
}

// planStats are the figures of one EXPLAIN ANALYZE: rows visited in the big tables, the scans that
// read them, and the execution time.
type planStats struct {
	visited float64
	scans   []string
	seqRows float64 // rows read by sequential scans of the big tables, but for leaves of a few pages
	leaves  int     // big-table leaves scanned
	ms      float64
}

var bigTables = regexp.MustCompile(`^(alert_instances|alert_transitions|alert_notifications|notification_job_log|notification_deliveries)`)

// fewPages is the size up to which reading a leaf whole is cheaper than going by its index: the plan
// does so in the first days of a month, when its leaf holds little.
const fewPages = 16

// smallLeaves are the partitions of at most fewPages, by the last ANALYZE.
func (e *henv) smallLeaves(t *testing.T) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT relname::text FROM pg_class WHERE relispartition AND relkind = 'r' AND relpages BETWEEN 0 AND $1", fewPages) {
		out[r[0]] = true
	}
	return out
}

// walk adds up the plan; a small leaf that is read whole counts for none of its rows.
func walk(n map[string]any, small map[string]bool, s *planStats) {
	if rel, ok := n["Relation Name"].(string); ok && bigTables.MatchString(rel) {
		loops, _ := n["Actual Loops"].(float64)
		rows, _ := n["Actual Rows"].(float64)
		removed, _ := n["Rows Removed by Filter"].(float64)
		recheck, _ := n["Rows Removed by Index Recheck"].(float64)
		v := (rows + removed + recheck) * max(loops, 1)
		s.leaves++
		s.scans = append(s.scans, fmt.Sprint(n["Node Type"], " ", rel, " ", v))
		seq := n["Node Type"] == "Seq Scan"
		if !seq || !small[rel] {
			s.visited += v
		}
		if seq && !small[rel] {
			s.seqRows += v
		}
	}
	if kids, ok := n["Plans"].([]any); ok {
		for _, k := range kids {
			walk(k.(map[string]any), small, s)
		}
	}
}

// explain runs EXPLAIN ANALYZE of the named statement as the app role, bound to org.
func (e *henv) explain(t *testing.T, name string, args map[string]any) planStats {
	t.Helper()
	sql, names := statement(t, name)
	vals := make([]any, len(names))
	for i, n := range names {
		v, ok := args[n]
		if !ok {
			t.Fatalf("%s: no value for %s", name, n)
		}
		vals[i] = v
	}
	floor := time.Now().UTC().AddDate(0, -13, 0)
	raw := storetest.OrgQueryString(t, e.tdb.AppURL, e.org, floor, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql, vals...)
	var plans []map[string]any
	if err := json.Unmarshal([]byte(raw), &plans); err != nil {
		t.Fatal(err)
	}
	var s planStats
	walk(plans[0]["Plan"].(map[string]any), e.smallLeaves(t), &s)
	s.ms, _ = plans[0]["Execution Time"].(float64)
	return s
}

// monthLeaves creates the class-13 leaves of the months back from this one under parent, owned by
// pulsus_owner as the maintenance creates them.
func (e *henv) monthLeaves(t *testing.T, parent string, back int) {
	t.Helper()
	now := time.Now().UTC()
	for k := 1; k <= back; k++ {
		lo := time.Date(now.Year(), now.Month()-time.Month(k), 1, 0, 0, 0, 0, time.UTC)
		hi := lo.AddDate(0, 1, 0)
		leaf := parent + "_" + lo.Format("2006_01")
		storetest.Exec(t, e.tdb.SuperURL, fmt.Sprintf("CREATE TABLE IF NOT EXISTS public.%s PARTITION OF public.%s FOR VALUES FROM ('%s') TO ('%s')",
			leaf, parent, lo.Format(time.RFC3339), hi.Format(time.RFC3339)))
		storetest.Exec(t, e.tdb.SuperURL, "ALTER TABLE public."+leaf+" OWNER TO pulsus_owner")
	}
}

// TestHistoryLoadBounds (#576 §5): 100 000 instances (10 % active) over 100 rules, 200 000
// transitions over 13 months, 20 000 notification members. Every page statement uses indexes on
// the big tables (a leaf of at most fewPages may be read whole), visits at most 2 × page + scan cap rows there (page: the rows a page fetches,
// its limit + 1; a merge over leaves adds one primed row per leaf), and runs in at most 5 s.
func TestHistoryLoadBounds(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.monthLeaves(t, "alert_transitions_r13", 13)
			ids := make([]uuid.UUID, 100)
			for i := range ids {
				ids[i], _ = e.createRule(t, spec(fmt.Sprintf("load-%03d", i)))
			}
			rule := ids[37]
			super := e.tdb.SuperURL
			storetest.Exec(t, super, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				last_eval_at, fencing, eval_state, history_since)
				SELECT r.org_id, r.id, int8send(k), jsonb_build_object('job', 'j' || k), '{}', CASE WHEN k % 10 = 0 THEN 'firing' ELSE 'normal' END,
				  now(), now(), 1, '{}', now()
				FROM (SELECT org_id, id, row_number() OVER (ORDER BY id) - 1 AS n FROM alert_rules) r, generate_series(1, 1000) AS g(i),
				  LATERAL (SELECT (r.n * 1000 + g.i)::bigint AS k) x`)
			storetest.Exec(t, super, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
				from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT r.org_id, 13, now() - make_interval(secs => (k * 165 % 33000000)::double precision), gen_random_uuid(), r.id, 1, int8send(k % 1000),
				  CASE WHEN k % 500 = 0 THEN 'flag' ELSE 'state' END, 'normal', 'firing', now(), 0, 0, 'SEV2',
				  (SELECT b.id FROM tenant_bindings b LIMIT 1), '{"job":"x"}', 1, 'ok'
				FROM (SELECT org_id, id, row_number() OVER (ORDER BY id) - 1 AS n FROM alert_rules) r, generate_series(1, 2000) AS g(i),
				  LATERAL (SELECT (r.n * 2000 + g.i)::bigint AS k) x`)
			storetest.Exec(t, super, `INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind,
				route_id, reason, alerts, truncated, outcome, attempts, frozen_at, finished_at)
				SELECT bootstrap_org_id, 13, now() - make_interval(secs => j * 60), md5('job' || j)::uuid, gen_random_uuid(), 'hook', 'webhook',
				  'default', 'first', 10, 0, 'delivered', 1, now(), now()
				FROM install_state, generate_series(1, 2000) AS j`)
			storetest.Exec(t, super, `INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
				SELECT l.org_id, 13, l.at, l.job_id, (SELECT id FROM alert_rules ORDER BY id OFFSET (j % 100) LIMIT 1), int8send(m), l.at, 'firing', 'firing'
				FROM generate_series(1, 2000) AS j, generate_series(1, 10) AS m,
				  LATERAL (SELECT * FROM notification_job_log WHERE job_id = md5('job' || j)::uuid) l`)
			storetest.Exec(t, super, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt, status, job_id, fencing)
				SELECT l.org_id, 13, l.at + make_interval(secs => a), gen_random_uuid(), '\x00', 'default', '{default}', a, 'delivered', l.job_id, 1
				FROM notification_job_log l, generate_series(1, 3) AS a`)
			for _, tbl := range []string{"alert_instances", "alert_transitions", "alert_notifications", "notification_job_log", "notification_deliveries", "alert_rules", "alert_rule_versions"} {
				storetest.Exec(t, super, "ANALYZE "+tbl)
			}
			if n := storetest.QueryInt(t, super, "SELECT count(*) FROM alert_notifications"); n != 20000 {
				t.Fatalf("%d members, want 20000", n)
			}
			now := time.Now().UTC()
			from, to := now.AddDate(0, -13, 0), now.Add(time.Minute)
			job := uuid.MustParse(storetest.QueryString(t, super, "SELECT md5('job1')::uuid::text"))
			jobAt := time.UnixMicro(storetest.QueryInt(t, super, "SELECT (extract(epoch FROM at) * 1000000)::bigint FROM notification_job_log WHERE job_id = $1", job)).UTC()
			someHash, err := hex.DecodeString(storetest.QueryString(t, super, "SELECT encode(labels_hash, 'hex') FROM alert_instances WHERE rule_id = $1 LIMIT 1", rule))
			if err != nil {
				t.Fatal(err)
			}
			first := map[string]any{"after_rule": uuid.Nil, "after_hash": []byte{}}
			var keyRules []uuid.UUID
			var keyHashes [][]byte
			for _, r := range storetest.QueryRows(t, super, "SELECT rule_id::text, encode(labels_hash, 'hex') FROM alert_instances WHERE state = 'firing' LIMIT 50") {
				h, _ := hex.DecodeString(r[1])
				keyRules, keyHashes = append(keyRules, uuid.MustParse(r[0])), append(keyHashes, h)
			}
			memberHash, _ := hex.DecodeString(storetest.QueryString(t, super, "SELECT encode(labels_hash, 'hex') FROM alert_notifications WHERE rule_id = $1 LIMIT 1", rule))
			// The fifth newest member of that instance: a continuation's cursor position.
			var cont struct {
				at, starts time.Time
				job        uuid.UUID
			}
			cr := storetest.QueryRows(t, super, `SELECT (extract(epoch FROM at) * 1000000)::bigint::text, job_id::text,
				(extract(epoch FROM starts_at) * 1000000)::bigint::text FROM alert_notifications WHERE rule_id = $1 AND labels_hash = $2
				ORDER BY at DESC, job_id DESC, starts_at DESC OFFSET 4 LIMIT 1`, rule, memberHash)
			if len(cr) != 1 {
				t.Fatalf("the instance has fewer than 5 members: %v", cr)
			}
			atUs, _ := strconv.ParseInt(cr[0][0], 10, 64)
			stUs, _ := strconv.ParseInt(cr[0][2], 10, 64)
			cont.at, cont.job, cont.starts = time.UnixMicro(atUs).UTC(), uuid.MustParse(cr[0][1]), time.UnixMicro(stUs).UTC()
			cases := []struct {
				name string
				page int
				cap  int
				args map[string]any
			}{
				// The scans read keys and labels in batches of 50 (+1) and the display fields of a
				// batch's matches; a label filter scans up to 10 × limit rows in such batches.
				{"ActiveInstanceKeys", 51, 0, merge(first, map[string]any{"org_id": e.org, "rule_uids": []string{}, "read_all": true, "read_ids": []uuid.UUID{}, "read_teams": []string{}, "lim": 51})},
				{"InstanceKeys", 51, 0, merge(first, map[string]any{"org_id": e.org, "rule_uids": []string{}, "states": []string{"firing"}, "read_all": true,
					"read_ids": []uuid.UUID{}, "read_teams": []string{}, "lim": 51})},
				{"InstancesByKeys", 50, 0, map[string]any{"org_id": e.org, "rule_ids": keyRules, "labels_hashes": keyHashes}},
				{"RuleDisplay", 100, 0, map[string]any{"org_id": e.org, "rule_ids": ids}},
				{"GetInstance", 1, 0, map[string]any{"org_id": e.org, "rule_id": rule, "labels_hash": someHash}},
				{"RuleTransitions", 51, 0, map[string]any{"org_id": e.org, "rule_id": rule, "from_at": from, "to_at": to,
					"before_at": to, "before_id": uuid.Nil, "lim": 51}},
				{"InstanceTransitions", 51, 0, map[string]any{"org_id": e.org, "rule_id": rule, "labels_hash": lhBytes(7), "from_at": from, "to_at": to,
					"before_at": to, "before_id": uuid.Nil, "lim": 51}},
				{"RuleNotifications", 51, 0, map[string]any{"org_id": e.org, "rule_id": rule, "from_at": from, "to_at": to,
					"before_at": to, "before_job": uuid.Nil, "before_hash": []byte{}, "before_starts": to, "lim": 51}},
				{"InstanceNotifications", 51, 0, map[string]any{"org_id": e.org, "rule_id": rule, "labels_hash": memberHash, "from_at": from,
					"to_at": to, "before_at": to, "before_job": uuid.Nil, "before_hash": []byte{}, "before_starts": to, "lim": 51}},
				// A continuation: the page after the fifth newest member of the instance (review r1 #5).
				{"InstanceNotifications", 6, 0, map[string]any{"org_id": e.org, "rule_id": rule, "labels_hash": memberHash, "from_at": from,
					"to_at": to, "before_at": cont.at, "before_job": cont.job, "before_hash": memberHash, "before_starts": cont.starts, "lim": 6}},
				{"LastInstanceNotification", 1, 0, map[string]any{"org_id": e.org, "rule_id": rule, "labels_hash": lhBytes(3)}},
				{"JobAttempts", 51, 0, map[string]any{"org_id": e.org, "job_id": job, "job_at": jobAt, "after_at": jobAt, "after_id": uuid.Nil, "lim": 51}},
			}
			for _, cs := range cases {
				s := e.explain(t, cs.name, cs.args)
				t.Logf("%s (page %d): %.0f rows visited, %.1f ms, %v", cs.name, cs.page, s.visited, s.ms, s.scans)
				// A leaf of a few pages may be read sequentially; a larger one only by index.
				if s.seqRows > 0 {
					t.Errorf("%s: %.0f rows read by sequential scans: %v", cs.name, s.seqRows, s.scans)
				}
				// A newest-first read over monthly leaves merges them: the merge primes one row per
				// leaf before the page, so the leaves read are added to the bound.
				if limit := float64(2*cs.page + cs.cap + s.leaves); s.visited > limit {
					t.Errorf("%s: %.0f rows visited, want at most %.0f", cs.name, s.visited, limit)
				}
				if s.ms > 5000 {
					t.Errorf("%s: %.0f ms, want at most 5 s", cs.name, s.ms)
				}
			}
			// A sparse kind (4 flag rows among the rule's 2 000) over 13 months: each page scans at
			// most 10 × limit rows in batches, so a page is short with a cursor, never a scan of the
			// window; the pages together find every flag row (review r1 #5).
			e.clock.Set(time.Now().UTC())
			ruleUID := storetest.QueryString(t, super, "SELECT uid FROM alert_rules WHERE id = $1", rule)
			path := rulesRoute + "/" + ruleUID + "/history?kind=flag&limit=20&from=" + ms(from) + "&to=" + ms(e.clock.Now())
			start := time.Now()
			first1 := get(t, e.h, path)
			if took := time.Since(start); first1.status != http.StatusOK || took > 5*time.Second {
				t.Errorf("a sparse kind page: %d in %v", first1.status, took)
			}
			if first1.next() == "" {
				t.Errorf("a sparse kind page of 20 scanned 200 of 2 000 rows: want a cursor")
			}
			flags := storetest.QueryInt(t, super, "SELECT count(*) FROM alert_transitions WHERE rule_id = $1 AND kind = 'flag' AND at >= $2", rule, from)
			if got := len(pages(t, e.h, path)); int64(got) != flags {
				t.Errorf("the sparse kind's pages found %d flag rows, want %d", got, flags)
			}
			// An instance's notifications in pages of 3: every member once, in order, none missing
			// (the continuation of InstanceNotifications, review r1 #5).
			var inst string
			for _, it := range get(t, e.h, rulesRoute+"/"+ruleUID+"/notifications?limit=1&from="+ms(from)+"&to="+ms(e.clock.Now())).items() {
				inst, _ = it["instance"].(string)
			}
			if inst == "" {
				t.Fatal("the rule has no notification")
			}
			var got []string
			for _, it := range pages(t, e.h, rulesRoute+"/"+ruleUID+"/notifications?limit=3&instance="+inst+"&from="+ms(from)+"&to="+ms(e.clock.Now())) {
				got = append(got, fmt.Sprint(it["job"], "@", int64(it["at"].(float64))))
			}
			var want []string
			hexHash := storetest.QueryString(t, super, `SELECT encode(labels_hash, 'hex') FROM alert_notifications WHERE rule_id = $1
				ORDER BY at DESC, job_id DESC, labels_hash DESC, starts_at DESC LIMIT 1`, rule)
			for _, r := range storetest.QueryRows(t, super, `SELECT job_id::text || '@' || floor(extract(epoch FROM at) * 1000)::bigint::text
				FROM alert_notifications WHERE rule_id = $1 AND labels_hash = decode($2, 'hex') AND at >= $3
				ORDER BY at DESC, job_id DESC, starts_at DESC`, rule, hexHash, from) {
				want = append(want, r[0])
			}
			if strings.Join(got, ",") != strings.Join(want, ",") || len(want) < 4 {
				t.Errorf("an instance's notification pages:\n got %v\nwant %v", got, want)
			}
		})
	}
}

// TestHistorySummaryLoad (#576 §3.3, #640 §4.4): one rule's 30 days of 200 000 transitions with
// 4 000 entries into firing and 250 flap onsets (half on state rows, half on flag rows), and 4 000
// first acks of as many firing episodes, each 30 s after its start: the summary counts exactly
// those (MTTA 30 s), within 1.5 s (logged).
func TestHistorySummaryLoad(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.monthLeaves(t, "alert_transitions_r13", 2)
			id, uid := e.createRule(t, spec("summary-load"))
			// k % 50 = 0 enters firing (4 000); k % 800 = 1 sets the flapping bit (250), on a state row
			// when k % 1600 = 1, else on a flag row.
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
				from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT r.org_id, 13, now() - make_interval(secs => k * 12), gen_random_uuid(), r.id, 1, int8send(k % 500),
				  CASE WHEN k % 50 = 0 OR k % 1600 = 1 THEN 'state' WHEN k % 800 = 1 THEN 'flag' WHEN k % 3 = 0 THEN 'flag' ELSE 'state' END,
				  CASE WHEN k % 50 = 0 THEN 'pending' WHEN k % 3 = 0 THEN 'firing' ELSE 'normal' END,
				  CASE WHEN k % 50 = 0 THEN 'firing' WHEN k % 3 = 0 THEN 'firing' ELSE 'pending' END,
				  now(), CASE WHEN k % 800 = 1 THEN 0 ELSE 8 * (k % 2) END, CASE WHEN k % 800 = 1 THEN 8 ELSE 8 * (k % 2) END,
				  'SEV2', (SELECT b.id FROM tenant_bindings b LIMIT 1), '{}', 1, 'ok'
				FROM alert_rules r, generate_series(1, 200000) AS k WHERE r.id = $1`, id)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state,
				from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status, actor_kind, actor_id)
				SELECT r.org_id, 13, now() - make_interval(secs => k * 600), gen_random_uuid(), r.id, 1, int8send(k % 500), 'flag', 'firing', 'firing',
				  now() - make_interval(secs => k * 600 + 30), 0, 1, 'SEV2', (SELECT b.id FROM tenant_bindings b LIMIT 1), '{}', 0, 'ok',
				  'local', '00000000-0000-0000-0000-000000000001'
				FROM alert_rules r, generate_series(1, 4000) AS k WHERE r.id = $1`, id)
			storetest.Exec(t, e.tdb.SuperURL, "ANALYZE alert_transitions")
			e.clock.Set(time.Now().UTC().Add(time.Minute))
			now := e.clock.Now()
			start := time.Now()
			r := get(t, e.h, rulesRoute+"/"+uid+"/history?limit=1&from="+ms(now.Add(-30*24*time.Hour))+"&to="+ms(now))
			took := time.Since(start)
			sum, _ := r.body["summary"].(map[string]any)
			if r.status != 200 || sum["fired"] != 4000.0 || sum["flaps"] != 250.0 || sum["acked"] != 4000.0 || sum["mttaMs"] != 30000.0 {
				t.Fatalf("%d summary %v, want fired 4000, flaps 250, acked 4000 and mttaMs 30000", r.status, sum)
			}
			s := e.explain(t, "RuleHistorySummary", map[string]any{"org_id": e.org, "rule_id": id, "from_at": now.Add(-30 * 24 * time.Hour),
				"to_at": now, "labels_hash": nil})
			t.Logf("history page with summary: %v; summary statement %.1f ms, %v", took, s.ms, s.scans)
			if s.ms > 1500 {
				t.Errorf("summary statement %.0f ms, want at most 1.5 s", s.ms)
			}
		})
	}
}

func merge(a, b map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}

func lhBytes(n uint64) []byte { h := lh(n); return h[:] }
