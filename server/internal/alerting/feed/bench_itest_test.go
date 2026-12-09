//go:build itest

package feed

import (
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// bench:alert-feed-100k (TestFeedSnapshot100k, T16 §7, ALR-032, #640 r2 #3, the server part): an
// all-rules subscription over 100 000 live instances, read by a draining client while 50 rows
// change: every row arrives once in frames of 500 with one last frame, the 50 changes after it;
// the server time (read and encode) is logged against 500 ms; the session never holds more than
// 32 MiB.
func TestFeedSnapshot100k(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newFEnv(t, c)
			id, _ := e.createRule(t, spec("bench", "SEV2"))
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since,
				last_eval_at, last_value, fencing, eval_state, history_since)
				SELECT r.org_id, r.id, int8send(k), jsonb_build_object('job', 'j' || k, 'instance', 'host-' || k || '.example.net:9100'), '{}',
				  'firing', now(), now(), k, 1, '{}'::jsonb, now()
				FROM alert_rules r, generate_series(1, 100000) AS k WHERE r.id = $1`, id)
			storetest.Exec(t, e.tdb.SuperURL, "ANALYZE alert_instances")
			var once sync.Once
			var serverTime time.Duration
			rep := e.replica(t, func(h *Hub) {
				h.hooks.snapshotPage = func(_ string, page int) {
					if page == 2 {
						once.Do(func() {
							storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_instances SET last_value = -1
								WHERE rule_id = $1 AND labels_hash IN (SELECT int8send(k) FROM generate_series(1, 100000, 2000) AS k)`, id)
						})
					}
				}
			})
			cl := e.client(t, rep)
			start := time.Now()
			cl.subscribe("all", nil, nil)
			_, frames, rows := cl.snapshot("all", 120*time.Second)
			took := time.Since(start)
			seen := make(map[string]int, len(rows))
			lasts := 0
			for i, f := range frames {
				if len(f.Rows) > 500 || (i < len(frames)-1 && len(f.Rows) != 500) {
					t.Errorf("frame %d has %d rows, want 500 (the last at most 500)", i, len(f.Rows))
				}
				if f.Last {
					lasts++
				}
			}
			for _, r := range rows {
				seen[r["instance"].(string)]++
			}
			if len(rows) != 100000 || len(seen) != 100000 || lasts != 1 {
				t.Errorf("%d rows, %d distinct, %d last frames; want 100 000, 100 000, 1", len(rows), len(seen), lasts)
			}
			changed := map[string]bool{}
			end := time.Now().Add(30 * time.Second)
			for len(changed) < 50 && time.Now().Before(end) {
				m, ok := cl.next(time.Until(end))
				if !ok {
					break
				}
				for _, u := range m.Upsert {
					if u["value"] == "-1" {
						changed[u["instance"].(string)] = true
					}
				}
			}
			if len(changed) != 50 {
				t.Errorf("%d changed rows after the snapshot, want 50", len(changed))
			}
			serverTime = cl.s.snapshotTime()
			t.Logf("100 000 rows in %d frames: %v end to end, server time (read + encode) %v (target ≤ 500 ms); peak queue %d bytes",
				len(frames), took, serverTime, cl.s.peakQueued())
			if p := cl.s.peakQueued(); p > 32<<20 {
				t.Errorf("peak queue %d bytes, over 32 MiB", p)
			}
		})
	}
}
