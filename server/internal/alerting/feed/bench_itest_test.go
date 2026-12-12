//go:build itest

package feed

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// benchEnforce is ALERT_FEED_BENCH's value that makes the budget a failure (make
// bench-alert-feed); without it the times are only logged.
const benchEnforce = "enforce"

// feedBudget is the T16 §7 budget of a 100k snapshot's server time.
const feedBudget = 500 * time.Millisecond

// bench:alert-feed-100k (TestFeedSnapshot100k, T16 §7, ALR-032, #640 r2 #3, #670): an
// all-rules subscription over 100 000 live instances. Run 1, read by a draining client while 50
// rows change, checks correctness: every row arrives once in frames of 500 with one last frame,
// the 50 changes after it, and the session never holds more than 32 MiB. Then three timed runs
// (new sessions, no hook, a client draining without decoding) must see no backpressure wait; the
// median of their server times (first read to last frame queued) is the gate: at most 500 ms
// under ALERT_FEED_BENCH=enforce, which also needs a build without -race and GOMAXPROCS ≥ 8.
// Without it the times are logged only.
func TestFeedSnapshot100k(t *testing.T) {
	enforce := os.Getenv("ALERT_FEED_BENCH") == benchEnforce
	procs := runtime.GOMAXPROCS(0)
	if enforce && (raceBuild || procs < 8) {
		t.Fatalf("bench:alert-feed-100k: reference prerequisites not met: race build %v, GOMAXPROCS %d (want no -race and ≥ 8)", raceBuild, procs)
	}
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
			var hookOn atomic.Bool
			hookOn.Store(true)
			rep := e.replica(t, func(h *Hub) {
				h.hooks.snapshotPage = func(_ string, page int) {
					if page == 2 && hookOn.Load() {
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
			t.Logf("run 1 (correctness): 100 000 rows in %d frames, %v end to end, server time %v; peak queue %d bytes",
				len(frames), took, cl.s.snapshotTime(), cl.s.peakQueued())
			if p := cl.s.peakQueued(); p > 32<<20 {
				t.Errorf("peak queue %d bytes, over 32 MiB", p)
			}
			cl.s.Close()

			hookOn.Store(false)
			var times []time.Duration
			for run := range 3 {
				tc := e.client(t, rep)
				tc.subscribe("all", nil, nil)
				raw, ok := tc.rawSnapshot("all", 120*time.Second)
				if !ok {
					t.Fatalf("timed run %d: no complete snapshot", run+1)
				}
				server, err := benchTiming(tc.s)
				waited := tc.s.snapshotWaited()
				tc.s.Close()
				if err != nil {
					t.Fatalf("timed run %d: %v", run+1, err)
				}
				n := 0
				for _, b := range raw {
					var f struct {
						Rows []json.RawMessage `json:"rows"`
					}
					if err := json.Unmarshal(b, &f); err != nil {
						t.Fatalf("timed run %d: frame: %v", run+1, err)
					}
					n += len(f.Rows)
				}
				if n != 100000 || waited != 0 {
					t.Errorf("timed run %d: %d rows, backpressure wait %v; want 100 000 and 0", run+1, n, waited)
				}
				times = append(times, server)
			}
			median, err := benchGate(times, feedBudget)
			t.Logf("bench:alert-feed-100k: timed runs %v, median %v (budget %v), GOMAXPROCS %d, race %v, enforce %v",
				times, median, feedBudget, procs, raceBuild, enforce)
			if err != nil && (enforce || errors.Is(err, errNoTiming)) {
				t.Errorf("bench:alert-feed-100k: %v", err)
			}
		})
	}
}

// errNoTiming is a timed run without its recorded server time: never a pass.
var errNoTiming = errors.New("no recorded snapshot time")

// benchTiming is the server time a session recorded for its one completed snapshot, read once
// the client holds the last frame; a missing or zero time is errNoTiming.
func benchTiming(s *Session) (time.Duration, error) {
	n, d := s.snapshotCount(), s.snapshotTime()
	if n != 1 || d <= 0 {
		return 0, fmt.Errorf("%w: %d snapshots timed, %v", errNoTiming, n, d)
	}
	return d, nil
}

// benchGate is the gate over the timed runs: their median, an error when it is over budget, and
// errNoTiming when a run has no positive time (a missing measurement never passes).
func benchGate(times []time.Duration, budget time.Duration) (time.Duration, error) {
	if len(times) == 0 {
		return 0, errNoTiming
	}
	for i, d := range times {
		if d <= 0 {
			return 0, fmt.Errorf("%w: run %d has %v", errNoTiming, i+1, d)
		}
	}
	sorted := slices.Clone(times)
	slices.Sort(sorted)
	median := sorted[len(sorted)/2]
	if median > budget {
		return median, fmt.Errorf("median server time %v over the %v budget", median, budget)
	}
	return median, nil
}
