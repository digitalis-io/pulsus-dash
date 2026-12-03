//go:build itest

package eval_test

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestWedgedSourceAbdicates: query calls that ignore cancellation, on rules created and deleted
// in turn, trip the process-wide bound (4 × workers); the process abdicates for good and a
// standby keeps the healthy rules evaluating (plan #569 r3 #2).
func TestWedgedSourceAbdicates(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newIEnv(t, c)
			healthy := make([]uuid.UUID, 10)
			for i := range healthy {
				healthy[i] = e.createRule(t, defaultSpec())
			}
			srcA := &evaltest.FakeSource{Fn: valueA, Hang: func(r *eval.Rule) (bool, bool) {
				return strings.HasPrefix(r.Spec.Title, "hung"), true
			}}
			a := e.start(t, nodeOpts{src: srcA, workers: 4, queryTimeout: time.Second})
			waitFor(t, 10*time.Second, "A leads", a.leading)
			b := e.start(t, nodeOpts{workers: 4})
			for _, id := range healthy {
				a.waitCommit(id, newest(id, 30*time.Second, base))
			}
			for round := 1; !a.ev.Wedged(); round++ {
				if round > 6 {
					t.Fatalf("not wedged after %d abandoned calls", a.ev.Abandoned())
				}
				var hung []uuid.UUID
				for i := range 4 {
					s := defaultSpec()
					s.Title = "hung " + strconv.Itoa(round) + "-" + strconv.Itoa(i)
					hung = append(hung, e.createRule(t, s))
				}
				want := int64(4 * round)
				waitFor(t, 15*time.Second, "abandoned calls", func() bool { return a.ev.Abandoned() >= want || a.ev.Wedged() })
				for _, id := range hung {
					uid := e.q("SELECT uid FROM alert_rules WHERE id = $1", id)
					etag, _ := strconv.ParseInt(e.q("SELECT etag::text FROM alert_rules WHERE id = $1", id), 10, 64)
					if err := e.svc.DeleteRule(itestCtx(t), e.rc(), uid, etag); err != nil {
						t.Fatal(err)
					}
				}
			}
			wedgedAt := time.Now()
			if n := a.log.count("alerting_query_source_wedged"); n != 1 {
				t.Errorf("%d alerting_query_source_wedged logs, want 1", n)
			}
			waitFor(t, 2*time.Second, "B holds the lease", func() bool {
				return e.q("SELECT holder::text FROM job_leases WHERE job_key = 'alerting/leader'") == b.self.Instance.String()
			})
			t.Logf("B led %v after the bound tripped", time.Since(wedgedAt))
			waitFor(t, 7*time.Second, "A's members stats", func() bool {
				return e.q("SELECT coalesce(stats->>'querySourceWedged', 'false') FROM members WHERE instance = $1", a.self.Instance) == "true"
			})
			next := base.Add(30 * time.Second)
			e.clock.Set(next.Add(time.Second))
			for _, id := range healthy {
				b.waitCommit(id, newest(id, 30*time.Second, next.Add(time.Second)))
			}
			for time.Since(wedgedAt) < 3*itestParams.TTL {
				if a.leading() {
					t.Fatal("A leads again after abdicating")
				}
				time.Sleep(50 * time.Millisecond)
			}
			if n := srcA.MaxLive(); n > 16+1+4 {
				t.Errorf("A had %d query calls alive at once, want ≤ 21", n)
			}
		})
	}
}
