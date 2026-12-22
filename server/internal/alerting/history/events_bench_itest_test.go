//go:build itest

package history_test

import (
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// eventsBenchLimit is the most the median of a first page may take.
const eventsBenchLimit = time.Second

// TestEventsBench (bench:alert-events, #792 §5): 1.25 million alerts of 2,000 rules over 400 days,
// 400 of them firing, read through the gateway as the application role with row security. The first
// page's median of 5 is under 1 s without a filter, with each filter, for a severity and a state
// that match nothing, for a range a year back and for a reader of 60 of the rules; so are the page of one
// alert and its messages, new and a year back (#792 part 2). Runs with
// ALERT_EVENTS_BENCH=enforce only.
func TestEventsBench(t *testing.T) {
	if os.Getenv("ALERT_EVENTS_BENCH") != "enforce" {
		t.Skip("ALERT_EVENTS_BENCH=enforce runs the bench")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			now := time.Now().UTC().Truncate(time.Second)
			e.clock.Set(now)
			first, uid := e.createRule(t, spec("bench"))
			super := e.super
			run := func(sql string, args ...any) {
				t.Helper()
				if _, err := super.Rows(sql, args...); err != nil {
					t.Fatalf("%.80s: %v", sql, err)
				}
			}
			run(`INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
				SELECT org_id, md5('rule' || k)::uuid, 'bench-' || k, folder_id, owner_sa_id, 'Bench rule ' || k, kind, 1, 1, k % 256
				FROM alert_rules, generate_series(1, 1999) AS k WHERE id = $1`, first)
			run(`INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
				SELECT v.org_id, md5('rule' || k)::uuid, 1, v.spec, v.schema_version, v.content_hash, v.author_kind, v.source, now() - interval '400 days'
				FROM alert_rule_versions v, generate_series(1, 1999) AS k WHERE v.rule_id = $1`, first)
			start := time.Now()
			for lo := 1; lo < 1_250_000; lo += 50_000 {
				run(`INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state, from_since,
				  flags_before, flags_after, value, threshold, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT s.bootstrap_org_id, 13, $2::timestamptz - make_interval(secs => k * 27.6 + 60 + o.off), gen_random_uuid(),
				  CASE WHEN k % 2000 = 0 THEN $1::uuid ELSE md5('rule' || k % 2000)::uuid END, 1, int8send((CASE WHEN k % 3125 = 0 THEN 1000000 + k ELSE k % 20000 END)::bigint), 'state', o.f, o.t,
				  $2::timestamptz - make_interval(secs => k * 27.6 + 2000), 0, 0, 1.5, 1, CASE WHEN k % 10 = 0 THEN 'SEV1' ELSE 'SEV3' END,
				  (SELECT id FROM tenant_bindings LIMIT 1), jsonb_build_object('service', 'svc-' || k % 200, 'region', 'eu-west-' || k % 3, 'pod', 'pod-' || k % 20000), 1, 'ok'
				FROM install_state s, generate_series($3::int, $3::int + 49999) AS k, (VALUES (600, 'normal', 'firing'), (0, 'firing', 'resolved')) AS o(off, f, t)
				WHERE NOT (k % 3125 = 0 AND o.t = 'resolved')`, first, now, lo)
			}
			run(`INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fencing, eval_state, history_since)
				SELECT DISTINCT ON (t.rule_id, t.labels_hash) t.org_id, t.rule_id, t.labels_hash, t.labels, '{}', t.to_state, t.at, 1, '{}', t.at
				FROM alert_transitions t WHERE t.kind = 'state' AND (t.at > $1::timestamptz - interval '30 days' OR t.labels_hash >= int8send(1000000::bigint)) ORDER BY t.rule_id, t.labels_hash, t.at DESC`, now)
			// A delivered message for each alert, 40 days a statement.
			for lo := now.Add(-401 * 24 * time.Hour); lo.Before(now); lo = lo.Add(40 * 24 * time.Hour) {
				hi := lo.Add(40 * 24 * time.Hour)
				run(`INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind, route_id, reason, alerts,
					  truncated, outcome, attempts, frozen_at, finished_at)
					SELECT org_id, 13, at + interval '2 seconds', id, id, 'hook', 'webhook', 'default', 'first', 1, 0, 'delivered', 1, at, at + interval '3 seconds'
					FROM alert_transitions WHERE to_state = 'firing' AND at >= $1 AND at < $2`, lo, hi)
				run(`INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
					SELECT org_id, 13, at + interval '2 seconds', id, rule_id, labels_hash, at, 'firing', 'firing'
					FROM alert_transitions WHERE to_state = 'firing' AND at >= $1 AND at < $2`, lo, hi)
			}
			run("ANALYZE alert_notifications")
			run("ANALYZE notification_job_log")
			run("ANALYZE alert_transitions")
			run("ANALYZE alert_instances")
			run("ANALYZE alert_rules")
			e.evalHours(t, now.Add(-399*24*time.Hour))
			t.Logf("seeded in %v: %s transitions, %s firing", time.Since(start).Round(time.Second), super.String("SELECT count(*) FROM alert_transitions"),
				super.String("SELECT count(*) FROM alert_instances WHERE state = 'firing'"))
			readable := []uuid.UUID{first}
			for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text FROM alert_rules WHERE id <> $1 ORDER BY id LIMIT 59", first) {
				readable = append(readable, uuid.MustParse(r[0]))
			}
			some := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now, Authz: onlyRules{ids: readable}})
			var rest []uuid.UUID
			for _, r := range storetest.QueryRows(t, e.tdb.SuperURL, "SELECT id::text FROM alert_rules WHERE id <> $1", first) {
				rest = append(rest, uuid.MustParse(r[0]))
			}
			most := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now, Authz: onlyRules{ids: rest}})
			const day = 24 * time.Hour
			measure := func(name string, h http.Handler, path string) resp {
				t.Helper()
				var took []time.Duration
				var r resp
				for range 6 {
					at := time.Now()
					if r = get(t, h, path); r.status != http.StatusOK {
						t.Fatalf("%s: %d %s", name, r.status, r.raw)
					}
					took = append(took, time.Since(at))
				}
				cold := took[0]
				slices.Sort(took)
				median := took[len(took)/2]
				t.Logf("%-38s median %7.1f ms, first %7.1f ms, %d items, searchedTo %v", name, float64(median.Microseconds())/1000,
					float64(cold.Microseconds())/1000, len(r.items()), r.body["searchedTo"] != nil)
				if median > eventsBenchLimit {
					t.Errorf("%s: median %v, want at most %v", name, median, eventsBenchLimit)
				}
				return r
			}
			// One alert of the last days, and one of a year ago: its page, and its messages.
			for name, back := range map[string]time.Duration{"a new alert": -2 * day, "an alert a year back": -365 * day} {
				it := get(t, e.h, eventsQ(now.Add(back), now.Add(back+day), "limit", "1")).items()[0]
				rule, _ := it["rule"].(map[string]any)
				at, uid, inst := time.UnixMilli(eventMs(it, "at")), rule["uid"].(string), it["instance"].(string)
				if r := measure(name+": its page", e.h, eventPath(uid, inst, at)); r.body["endedBy"] != "resolved" || r.body["next"] == nil && back < -30*day {
					t.Errorf("%s: %s", name, r.raw)
				}
				if r := measure(name+": its messages", e.h, rulesPath(uid)+"/notifications?instance="+inst+"&event="+ms(at)); len(r.items()) != 1 {
					t.Errorf("%s: %d messages, want its own", name, len(r.items()))
				}
			}
			for _, x := range []struct {
				name string
				h    http.Handler
				from time.Duration
				to   time.Duration
				q    string
			}{
				{"last hour", e.h, -time.Hour, 0, ""},
				{"last hour, and what ran before", e.h, -time.Hour, 0, "limit=200"},
				{"no filter", e.h, -399 * day, 0, ""},
				{"a year back", e.h, -372 * day, -365 * day, ""},
				{"firing", e.h, -399 * day, 0, "state=firing"},
				{"resolved", e.h, -399 * day, 0, "state=resolved"},
				{"no data (no match)", e.h, -399 * day, 0, "state=nodata"},
				{"interrupted (no match)", e.h, -399 * day, 0, "state=interrupted"},
				{"SEV1", e.h, -399 * day, 0, "severity=SEV1"},
				{"SEV4 (no match)", e.h, -399 * day, 0, "severity=SEV4"},
				{"one rule", e.h, -399 * day, 0, "rule=" + uid},
				{"a label", e.h, -399 * day, 0, "labels=service%3Dsvc-7"},
				{"a label (no match)", e.h, -399 * day, 0, "labels=service%3Dnone"},
				{"a text", e.h, -399 * day, 0, "q=pod-777"},
				{"60 of 2,000 rules", some, -399 * day, 0, ""},
				{"1,999 of 2,000 rules", most, -399 * day, 0, ""},
				{"1,999 of 2,000 rules, SEV4 (no match)", most, -399 * day, 0, "severity=SEV4"},
				{"60 of 2,000 rules, SEV4 (no match)", some, -399 * day, 0, "severity=SEV4"},
			} {
				to := time.Time{}
				if x.to != 0 {
					to = now.Add(x.to)
				}
				path := eventsQ(now.Add(x.from), to)
				if x.q != "" {
					path += "&" + x.q
				}
				r := measure(x.name, x.h, path)
				if strings.Contains(x.name, "no match") != (len(r.items()) == 0) {
					t.Errorf("%s: %d events", x.name, len(r.items()))
				}
			}
		})
	}
}
