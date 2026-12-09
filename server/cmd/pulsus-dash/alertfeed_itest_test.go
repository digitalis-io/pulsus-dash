//go:build itest

package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// feedRule inserts a live rule uid with an evaluator-unreadable spec (the leader skips it) and one
// firing instance, as the superuser.
func feedRule(t *testing.T, db *storetest.TestDB, org, uid string) {
	t.Helper()
	pipelineRule(t, db, org, uid)
	storetest.Exec(t, db.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
		last_eval_at, fencing, eval_state, history_since)
		SELECT org_id, id, '\x0000000000000001', '{"job":"a"}', '{"job":"a"}', 'firing', now(), now(), 1, '{}'::jsonb, now()
		FROM alert_rules WHERE uid = $1`, uid)
}

// feedSocket is one socket's received ack frames, with their arrival times.
type feedSocket struct {
	name string
	mu   sync.Mutex
	seqs []int64
	at   map[int64]time.Time
}

// openFeed dials addr's feed, subscribes with ruleUids (nil: every rule), waits for the snapshot
// and records every alerts.ack frame until the test ends.
func openFeed(t *testing.T, addr, name string, uids []string) *feedSocket {
	t.Helper()
	c, err := feedtest.Dial("ws://"+addr+"/api/dash/v1/alerting/feed", "http://"+addr)
	if err != nil {
		t.Fatalf("%s: dial: %v", name, err)
	}
	t.Cleanup(func() { _ = c.Close() })
	f := map[string]any{}
	if uids != nil {
		f["ruleUids"] = uids
	}
	b, _ := json.Marshal(map[string]any{"type": "alerts.subscribe", "id": "s", "filter": f})
	if err := c.Send(b); err != nil {
		t.Fatal(err)
	}
	for {
		m, err := c.Read(10 * time.Second)
		if err != nil {
			t.Fatalf("%s: snapshot: %v", name, err)
		}
		var s struct {
			Type string `json:"type"`
			Last bool   `json:"last"`
		}
		_ = json.Unmarshal(m, &s)
		if s.Type == "alerts.snapshot" && s.Last {
			break
		}
	}
	fs := &feedSocket{name: name, at: map[int64]time.Time{}}
	go func() {
		last := time.Now()
		for {
			m, err := c.Read(time.Minute)
			if err != nil {
				return
			}
			if time.Since(last) > 20*time.Second {
				_ = c.Send([]byte(`{"type":"ping"}`))
				last = time.Now()
			}
			var a struct {
				Type string `json:"type"`
				Seq  int64  `json:"seq"`
			}
			_ = json.Unmarshal(m, &a)
			if a.Type == "alerts.ack" {
				fs.mu.Lock()
				fs.seqs = append(fs.seqs, a.Seq)
				fs.at[a.Seq] = time.Now()
				fs.mu.Unlock()
			}
		}
	}()
	return fs
}

// e2e:ack-propagation (TestAckPropagation, the API part, T16-026, ALR-020, SCN-011): two serve
// processes on one database, three sockets on each (one rule, every rule, the other rule); 100
// alternating acks and unacks through both. Every socket of the acked rule gets all 100
// alerts.ack frames in seq order, the other rule's none; the 95th percentile of request start to
// frame received, per socket and change, is at most 1 s; 100 audit events.
func TestAckPropagation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			kek, _ := kekFile(t, t.TempDir(), "kek")
			db, cfg, env := migratedDB(t, c, "server:\n  listen: 127.0.0.1:0\nkek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			d := &leaseDB{db: db, cfg: cfg, env: env, s: storetest.OpenSession(t, db.SuperURL)}
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			feedRule(t, db, org, "rx")
			feedRule(t, db, org, "ry")
			a, b := d.start(t), d.start(t)
			addrs := []string{a.addr(t, "listening"), b.addr(t, "listening")}
			code, _, body := doAt(t, addrs[0], "GET", "/api/dash/v1/alerting/instances?rule=rx", nil)
			var list struct {
				Items []struct {
					Instance string `json:"instance"`
				} `json:"items"`
			}
			if code != 200 || json.Unmarshal(body, &list) != nil || len(list.Items) != 1 {
				t.Fatalf("instances: %d %s", code, body)
			}
			inst := list.Items[0].Instance
			var socks, others []*feedSocket
			for i, addr := range addrs {
				socks = append(socks, openFeed(t, addr, fmt.Sprintf("replica %d rx", i), []string{"rx"}),
					openFeed(t, addr, fmt.Sprintf("replica %d all", i), nil))
				others = append(others, openFeed(t, addr, fmt.Sprintf("replica %d ry", i), []string{"ry"}))
			}
			n0 := storetest.QueryInt(t, db.SuperURL, "SELECT coalesce((SELECT seq FROM alert_ack_seq), 0)")
			starts := map[int64]time.Time{}
			for k := range 100 {
				verb := "ack"
				if k%2 == 1 {
					verb = "unack"
				}
				start := time.Now()
				code, _, b := doAt(t, addrs[k%2], "POST", "/api/dash/v1/alerting/rules/rx/instances/"+inst+"/"+verb, nil)
				if code != 200 {
					t.Fatalf("%s %d: %d %s", verb, k, code, b)
				}
				starts[n0+int64(k)+1] = start
			}
			want := make([]int64, 100)
			for k := range want {
				want[k] = n0 + int64(k) + 1
			}
			end := time.Now().Add(15 * time.Second)
			for _, s := range socks {
				for {
					s.mu.Lock()
					n := len(s.seqs)
					s.mu.Unlock()
					if n >= 100 || time.Now().After(end) {
						break
					}
					time.Sleep(20 * time.Millisecond)
				}
			}
			time.Sleep(300 * time.Millisecond)
			var lat []time.Duration
			for _, s := range socks {
				s.mu.Lock()
				if !slices.Equal(s.seqs, want) {
					t.Errorf("%s: %d frames %v…, want seqs %d..%d in order", s.name, len(s.seqs), s.seqs[:min(5, len(s.seqs))], want[0], want[99])
				}
				for seq, st := range starts {
					if at, ok := s.at[seq]; ok {
						lat = append(lat, at.Sub(st))
					}
				}
				s.mu.Unlock()
			}
			for _, s := range others {
				s.mu.Lock()
				if len(s.seqs) != 0 {
					t.Errorf("%s: %d ack frames, want 0", s.name, len(s.seqs))
				}
				s.mu.Unlock()
			}
			if len(lat) > 0 {
				sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
				p95 := lat[len(lat)*95/100]
				t.Logf("ack → frame over %d samples: p50 %v, p95 %v, max %v", len(lat), lat[len(lat)/2], p95, lat[len(lat)-1])
				if p95 > time.Second {
					t.Errorf("p95 %v, want at most 1 s", p95)
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_events WHERE action IN ('alert.ack', 'alert.unack')"); n != 100 {
				t.Errorf("%d audit events, want 100", n)
			}
		})
	}
}
