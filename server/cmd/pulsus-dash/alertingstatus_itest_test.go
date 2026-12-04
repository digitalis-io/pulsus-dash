//go:build itest

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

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
						"dash_alerting_clock_offset_seconds", "go_goroutines",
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
