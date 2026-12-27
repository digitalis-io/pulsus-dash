//go:build itest

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// addrPattern finds the addr attribute of a log line.
var addrPattern = regexp.MustCompile(`"addr":"([^"]+)"`)

// addr waits up to 15 s for the replica's msg log line and returns its addr attribute.
func (r *replica) addr(t *testing.T, msg string) string {
	t.Helper()
	r.waitLog(t, 15*time.Second, msg)
	for _, l := range strings.Split(r.stderr.String(), "\n") {
		if strings.Contains(l, `"msg":"`+msg+`"`) {
			if m := addrPattern.FindStringSubmatch(l); m != nil {
				return m[1]
			}
		}
	}
	t.Fatalf("no addr in the %s line", msg)
	return ""
}

// statusJSON is the part of GET /api/dash/v1/alerting/status the process tests read.
type statusJSON struct {
	Mode   string `json:"mode"`
	Shards int    `json:"shards"`
	Self   string `json:"self"`
	Leader *struct {
		Instance string `json:"instance"`
		Token    int64  `json:"token"`
	} `json:"leader"`
	Members []struct {
		Instance string `json:"instance"`
		IsLeader bool   `json:"isLeader"`
	} `json:"members"`
	Postgres struct {
		SynchronousStandby bool `json:"synchronousStandby"`
	} `json:"postgres"`
}

func httpGet(t *testing.T, url string) (int, []byte) {
	t.Helper()
	c := http.Client{Timeout: 5 * time.Second}
	res, err := c.Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, b
}

// waitStatus polls the replica's status route every 100 ms until ok, failing after 20 s.
func waitStatus(t *testing.T, addr string, ok func(statusJSON) bool) statusJSON {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		code, b := httpGet(t, "http://"+addr+"/api/dash/v1/alerting/status")
		var st statusJSON
		if code == http.StatusOK {
			if err := json.Unmarshal(b, &st); err != nil {
				t.Fatalf("status body %s: %v", b, err)
			}
			if ok(st) {
				return st
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("status %d %s: condition not met after 20 s", code, b)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func leaders(st statusJSON) int {
	n := 0
	for _, m := range st.Members {
		if m.IsLeader {
			n++
		}
	}
	return n
}

// TestAlertingStatus is itest:alerting-status (#580, T16-039, T19-019): one replica is the only
// member and the leader; with two, both answer one leader; each logs the synchronous-standby
// warning once (the test cluster has none) and reports it; a replica that cannot reach the lease
// sees leader null.
func TestAlertingStatus(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Run("replicas", func(t *testing.T) {
				d := newLeaseDB(t, c)
				a := d.start(t)
				addrA := a.addr(t, "listening")
				st := waitStatus(t, addrA, func(s statusJSON) bool { return s.Leader != nil && len(s.Members) == 1 })
				if st.Mode != "leader" || st.Shards != 1 || st.Leader.Instance != st.Self || !st.Members[0].IsLeader ||
					st.Members[0].Instance != st.Self || st.Leader.Token < 1 || st.Postgres.SynchronousStandby {
					t.Errorf("one replica: %+v, want mode leader, 1 shard, itself the leader and only member, no synchronous standby", st)
				}
				self := st.Self
				b := d.start(t)
				addrB := b.addr(t, "listening")
				for _, addr := range []string{addrA, addrB} {
					st := waitStatus(t, addr, func(s statusJSON) bool { return len(s.Members) == 2 })
					if st.Leader == nil || st.Leader.Instance != self || leaders(st) != 1 {
						t.Errorf("two replicas via %s: %+v, want one leader, %s", addr, st, self)
					}
				}
				for name, r := range map[string]*replica{"A": a, "B": b} {
					r.waitLog(t, 15*time.Second, "alerting_sync_standby_missing")
					time.Sleep(6 * time.Second) // another heartbeat: still once
					if n := r.logged("alerting_sync_standby_missing"); n != 1 {
						t.Errorf("replica %s logged alerting_sync_standby_missing %d times, want once", name, n)
					}
				}
			})
			t.Run("no-lease", func(t *testing.T) {
				d := newLeaseDB(t, c)
				r := d.start(t, "PULSUS_DASH_ALERTING_LEASE_DSN_REF=env:BAD_LEASE_URL",
					"BAD_LEASE_URL=postgres://pulsus_app@127.0.0.1:1/x?sslmode=disable")
				st := waitStatus(t, r.addr(t, "listening"), func(s statusJSON) bool { return len(s.Members) == 1 })
				if st.Leader != nil || leaders(st) != 0 {
					t.Errorf("no lease: %+v, want leader null and no member leading", st)
				}
			})
		})
	}
}

// TestAdminListener (#580, T19-018): the admin listener serves the registry on /metrics only,
// with the six lease metrics; the public listener never serves /metrics; "" disables it. The
// replica runs with delivery disabled and pending work stored: the backlog gauges still report it
// (code review r1 #4).
func TestAdminListener(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			d := newLeaseDB(t, c)
			storetest.Exec(t, d.db.SuperURL, `INSERT INTO alert_events (org_id, kind, idem_key, body, visible_at)
				SELECT bootstrap_org_id, 'meta', decode(repeat('ab', 32), 'hex'), '{}', now() - interval '1 minute' FROM install_state`)
			storetest.Exec(t, d.db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx,
				kind, due_at, max_attempts, timeout_ms, expires_at, fencing, payload)
				SELECT bootstrap_org_id, gen_random_uuid(), decode(repeat('cd', 32), 'hex'), gen_random_uuid(), 'hook', 0,
				'notification', now() - interval '2 minutes', 6, 10000, now() + interval '1 day', 1, '{}' FROM install_state`)
			r := d.start(t, "PULSUS_DASH_SERVER_ADMIN_LISTEN=127.0.0.1:0", "DASH_ITEST_BACKLOG_EVERY=200ms")
			admin := r.addr(t, "admin listening")
			public := r.addr(t, "listening")
			d.waitLease(t, time.Now(), 10*time.Second, func(h string, _ int64) bool { return h != nilHolder })
			deadline := time.Now().Add(10 * time.Second)
			for {
				code, b := httpGet(t, "http://"+admin+"/metrics")
				if code != http.StatusOK {
					t.Fatalf("GET /metrics on the admin listener = %d", code)
				}
				body := string(b)
				if strings.Contains(body, "\ndash_alerting_leader 1\n") && strings.Contains(body, "\ndash_alerting_outbox_pending 1\n") {
					for _, m := range []string{"dash_alerting_lease_fencing", "dash_alerting_leader_changes_total{reason=\"acquired\"} 1",
						"dash_alerting_lease_renew_seconds_bucket", "dash_alerting_fenced_writes_rejected_total 0",
						"dash_alerting_clock_offset_seconds", "go_goroutines", "dash_alerting_rules_skipped{reason=\"schema_too_new\"} 0",
						"\ndash_alerting_outbox_pending 1\n", "\ndash_alerting_delivery_jobs_pending 1\n"} {
						if !strings.Contains(body, m) {
							t.Errorf("/metrics lacks %q", m)
						}
					}
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("dash_alerting_leader never 1 on /metrics:\n%s", body)
				}
				time.Sleep(100 * time.Millisecond)
			}
			if code, _ := httpGet(t, "http://"+admin+"/api/dash/v1/alerting/status"); code != http.StatusNotFound {
				t.Errorf("the admin listener answered the API with %d, want 404", code)
			}
			if code, b := httpGet(t, "http://"+public+"/metrics"); code == http.StatusOK || strings.Contains(string(b), "dash_alerting_leader") {
				t.Errorf("the public listener served /metrics: %d", code)
			}
			off := d.start(t)
			off.addr(t, "listening")
			if off.logged("admin listening") != 0 || off.logged("admin listener disabled") != 1 {
				t.Errorf("server.admin_listen \"\" opened an admin listener")
			}
		})
	}
}

// TestStatusPipeline (T16-039, #577): the status route's pipeline member. Organisation 1 has a
// fallback and a rule not evaluating: the last pass, a finite leader gap, the fallback usable, no
// block, the firing alert. Organisation 2 has nothing: no alerts and fallback null.
func TestStatusPipeline(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			org2 := uuid.New()
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-2', 'Org 2')", org2)
			storetest.Exec(t, db.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, is_fallback, version, created_at, updated_at)
				VALUES ($1, gen_random_uuid(), 'fb', 'Fallback', '[{"uid":"hook","kind":"webhook","disabled":false,"settings":{}}]', '{}', true, 1, now(), now())`, org)
			storetest.Exec(t, db.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT (org_id, uid) DO NOTHING", org)
			rule := uuid.New()
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard, last_eval_at)
				SELECT $1, $2, 'lag', f.id, gen_random_uuid(), 'Lag', 'threshold', 1, 1, 0, now() - interval '10 minutes' FROM folders f WHERE f.org_id = $1 AND f.uid = 'root'`, org, rule)
			storetest.Exec(t, db.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source, created_at)
				VALUES ($1, $2, 1, '{"title":"Lag","interval":"30s"}', 1, sha256('x'), 'local', 'ui', now() - interval '1 hour')`, org, rule)
			s := startServe(t, cfg, env)
			s.waitReady(t)
			defer s.stop(t)
			type pipelineJSON struct {
				LastPassAt  *int64 `json:"lastPassAt"`
				LeaderGapMs *int64 `json:"leaderGapMs"`
				Fallback    *struct {
					UID    string `json:"uid"`
					Usable bool   `json:"usable"`
				} `json:"fallback"`
				Blocked *string `json:"blocked"`
				Alerts  []struct {
					Kind       string            `json:"kind"`
					Subject    string            `json:"subject"`
					State      string            `json:"state"`
					Since      int64             `json:"since"`
					ResolvedAt *int64            `json:"resolvedAt"`
					Delivered  map[string]string `json:"delivered"`
					Detail     map[string]string `json:"detail"`
				} `json:"alerts"`
				AlertsTruncated *bool `json:"alertsTruncated"`
			}
			var p pipelineJSON
			deadline := time.Now().Add(20 * time.Second)
			for {
				code, b := httpGet(t, "http://"+s.addr+"/api/dash/v1/alerting/status")
				var st struct {
					Pipeline *pipelineJSON `json:"pipeline"`
				}
				if code == http.StatusOK && json.Unmarshal(b, &st) == nil && st.Pipeline != nil && len(st.Pipeline.Alerts) > 0 {
					p = *st.Pipeline
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("status %d %s: no pipeline alert after 20 s", code, b)
				}
				time.Sleep(200 * time.Millisecond)
			}
			if p.LastPassAt == nil || p.LeaderGapMs == nil || *p.LeaderGapMs < 0 || p.Fallback == nil || p.Fallback.UID != "fb" ||
				!p.Fallback.Usable || p.Blocked != nil || p.AlertsTruncated == nil || *p.AlertsTruncated {
				t.Errorf("pipeline %+v, want a pass, a finite gap, fallback fb usable, no block, not truncated", p)
			}
			a := p.Alerts[0]
			if len(p.Alerts) != 1 || a.Kind != "rule_not_evaluating" || a.Subject != rule.String() || a.State != "firing" || a.Since <= 0 ||
				a.ResolvedAt != nil || a.Delivered == nil || a.Detail["ruleUid"] != "lag" {
				t.Errorf("alerts %+v, want lag's rule_not_evaluating firing, nothing delivered", p.Alerts)
			}
			// Organisation 2 through the same handler.
			app, err := store.Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			srv := httptest.NewServer(gateway.New(gateway.Deps{Org: core.OrgID(org2), AlertingStatus: app.AlertingStatus}))
			defer srv.Close()
			code, b := httpGet(t, srv.URL+"/api/dash/v1/alerting/status")
			var st2 struct {
				Pipeline map[string]json.RawMessage `json:"pipeline"`
			}
			if code != http.StatusOK || json.Unmarshal(b, &st2) != nil || string(st2.Pipeline["alerts"]) != "[]" ||
				string(st2.Pipeline["fallback"]) != "null" || string(st2.Pipeline["lastPassAt"]) == "" {
				t.Errorf("org 2 status %d %s, want alerts [] and fallback null", code, b)
			}
		})
	}
}

// TestStatusHeartbeat (T16-039, #645 §3.5): pipeline.heartbeat is null without a heartbeat point,
// else its point, usability, last routed tick, last enqueue, next send and block (stale for an
// organisation whose last tick was stale); pipeline.deploymentHeartbeat is the leader's row of the
// bootstrap organisation with the live managed point, null without a row and outside the
// bootstrap organisation.
func TestStatusHeartbeat(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			none, stale := uuid.New(), uuid.New()
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-none', 'None'), ($2, 'org-stale', 'Stale')", none, stale)
			point := func(o, uid string, disabled bool) string {
				id := uuid.New()
				storetest.Exec(t, db.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, is_heartbeat, version, created_at, updated_at)
					VALUES ($1, $2, $3, $3, jsonb_build_array(jsonb_build_object('uid', 'hook', 'kind', 'webhook', 'disabled', $4::boolean, 'settings', '{}'::jsonb)),
					'{}', true, 1, now(), now())`, o, id, uid, disabled)
				return id.String()
			}
			hb := point(org, "hb", false)
			point(stale.String(), "hb-s", false)
			storetest.Exec(t, db.SuperURL, `INSERT INTO heartbeat_state (org_id, routed_tick_at, routed_event_id, sched_at, sched_tick_at, enqueued_at, jobs, fencing)
				VALUES ($1, now() - interval '5 seconds', 7, now() + interval '50 seconds', now() - interval '5 seconds', now() - interval '4 seconds', 2, 3)`, org)
			storetest.Exec(t, db.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, integration_kind, kind,
				send_at, due_at, expires_at, max_attempts, timeout_ms, fencing, payload)
				VALUES ($1, gen_random_uuid(), sha256('a'), $2, 'hook', 0, 'webhook', 'notification', now() + interval '10 seconds',
				now() + interval '14.4 seconds', now() + interval '13.4 seconds', 3, 5000, 3, '{}'),
				($1, gen_random_uuid(), sha256('b'), $2, 'hook', 0, 'webhook', 'notification', now() + interval '50 seconds',
				now() + interval '54.4 seconds', now() + interval '53.4 seconds', 3, 5000, 3, '{}')`, org, hb)
			storetest.Exec(t, db.SuperURL, `INSERT INTO heartbeat_state (org_id, routed_tick_at, stale_at, fencing) VALUES ($1, now() - interval '50 seconds', now() - interval '5 seconds', 3)`, stale)
			storetest.Exec(t, db.SuperURL, `INSERT INTO deployment_heartbeat (org_id, state, reason, reported_at, fencing) VALUES ($1, 'provisioned', NULL, now(), 3)`, stale)
			app, err := store.Open(itestCtx(t), db.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			read := func(o string) (*heartbeatJSON, *deploymentJSON, string) {
				t.Helper()
				srv := httptest.NewServer(gateway.New(gateway.Deps{Org: core.OrgID(uuid.MustParse(o)), AlertingStatus: app.AlertingStatus}))
				defer srv.Close()
				code, b := httpGet(t, srv.URL+"/api/dash/v1/alerting/status")
				var st struct {
					Pipeline struct {
						Heartbeat           *heartbeatJSON  `json:"heartbeat"`
						DeploymentHeartbeat *deploymentJSON `json:"deploymentHeartbeat"`
					} `json:"pipeline"`
				}
				if code != http.StatusOK || json.Unmarshal(b, &st) != nil {
					t.Fatalf("status of %s: %d %s", o, code, b)
				}
				return st.Pipeline.Heartbeat, st.Pipeline.DeploymentHeartbeat, string(b)
			}
			h, d, raw := read(org)
			if h == nil || h.ContactPoint != "hb" || !h.Usable || h.LastTickAt == nil || h.LastEnqueuedAt == nil || h.NextSendAt == nil || h.Blocked != nil {
				t.Errorf("running: heartbeat %+v (%s)", h, raw)
			} else if next := time.UnixMilli(*h.NextSendAt); time.Until(next) < 5*time.Second || time.Until(next) > 15*time.Second {
				t.Errorf("running: nextSendAt %v from now, want the earliest pending send (about 10 s)", time.Until(next))
			}
			if d != nil || !strings.Contains(raw, `"deploymentHeartbeat":null`) {
				t.Errorf("no row: deploymentHeartbeat %+v, want null", d)
			}
			if h, d, raw := read(none.String()); h != nil || d != nil || !strings.Contains(raw, `"heartbeat":null`) {
				t.Errorf("none: heartbeat %+v deployment %+v, want both null", h, d)
			}
			if h, d, _ := read(stale.String()); h == nil || h.Blocked == nil || *h.Blocked != "stale" || d != nil {
				t.Errorf("stale: heartbeat %+v deployment %+v, want blocked stale and no deployment outside the bootstrap organisation", h, d)
			}
			storetest.Exec(t, db.SuperURL, "UPDATE contact_points SET integrations = jsonb_set(integrations, '{0,disabled}', 'true') WHERE uid = 'hb'")
			if h, _, _ := read(org); h == nil || h.Usable || h.Blocked == nil || *h.Blocked != "no_destination" {
				t.Errorf("disabled: heartbeat %+v, want unusable and no_destination", h)
			}
			for _, tc := range []struct{ state, reason string }{{"unconfigured", ""}, {"pending", "egress"}, {"conflict", "uid_taken"}, {"provisioned", ""}} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO deployment_heartbeat (org_id, state, reason, reported_at, fencing) VALUES ($1, $2, NULLIF($3, ''), now(), 4)
					ON CONFLICT (org_id) DO UPDATE SET state = excluded.state, reason = excluded.reason, reported_at = excluded.reported_at`, org, tc.state, tc.reason)
				_, d, raw := read(org)
				if d == nil || d.State != tc.state || (tc.reason == "") != (d.Reason == nil) || (d.Reason != nil && *d.Reason != tc.reason) || d.ReportedAt == 0 {
					t.Errorf("%s: deploymentHeartbeat %+v (%s)", tc.state, d, raw)
				}
				if d != nil && d.ContactPoint != nil {
					t.Errorf("%s: contactPoint %s without a managed point", tc.state, *d.ContactPoint)
				}
			}
			storetest.Exec(t, db.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, managed_by, version, created_at, updated_at)
				VALUES ($1, gen_random_uuid(), 'dash-deployment-heartbeat', 'Deployment heartbeat', '[]', '{}', 'provisioning:heartbeat', 1, now(), now())`, org)
			if _, d, _ := read(org); d == nil || d.ContactPoint == nil || *d.ContactPoint != "dash-deployment-heartbeat" {
				t.Errorf("managed point live: deploymentHeartbeat %+v, want its contactPoint", d)
			}
		})
	}
}
