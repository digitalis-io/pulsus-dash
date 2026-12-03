//go:build itest

package eval_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// slowReader wraps the instance reads of a node: block until the context ends, fail, or take 3 s.
type slowReader struct {
	eval.Reader
	mode     string
	mu       sync.Mutex
	attempts int
}

func (r *slowReader) ReadOrg(ctx context.Context, org core.OrgID, fn func(context.Context, eval.OrgReader) error) error {
	return r.Reader.ReadOrg(ctx, org, func(ctx context.Context, or eval.OrgReader) error { return fn(ctx, slowOrg{or, r}) })
}

func (r *slowReader) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.attempts
}

type slowOrg struct {
	eval.OrgReader
	r *slowReader
}

func (o slowOrg) Instances(ctx context.Context, ids []uuid.UUID, fn func(core.InstanceRow) error) error {
	o.r.mu.Lock()
	o.r.attempts++
	o.r.mu.Unlock()
	switch o.r.mode {
	case "block":
		<-ctx.Done()
		return ctx.Err()
	case "fail":
		return errors.New("instances: failed (test)")
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(3 * time.Second):
	}
	return o.OrgReader.Instances(ctx, ids, fn)
}

// TestInitialLoadBounded: a leader whose initial load never finishes reports no progress, so its
// term ends at the liveness gate and a standby leads; a slow load that finishes keeps the term
// (plan #569 r4 #1).
func TestInitialLoadBounded(t *testing.T) {
	for _, mode := range []string{"block", "fail", "slow"} {
		for _, c := range storetest.Clusters(t) {
			t.Run(mode+"/"+c.Name, func(t *testing.T) {
				e := newIEnv(t, c)
				id := e.createRule(t, defaultSpec())
				slow := &slowReader{mode: mode}
				srcA := &evaltest.FakeSource{Fn: valueA}
				a := e.start(t, nodeOpts{src: srcA, reader: func(r eval.Reader) eval.Reader { slow.Reader = r; return slow }})
				waitFor(t, 10*time.Second, "A leads", a.leading)
				led := time.Now()
				b := e.start(t, nodeOpts{})
				T0 := newest(id, 30*time.Second, base)
				if mode == "slow" {
					a.waitCommit(id, T0)
					if !a.leading() {
						t.Error("A lost its term to a 3 s load")
					}
					if n := len(b.commitsOf(id)); n != 0 {
						t.Errorf("B committed %d ticks, want 0", n)
					}
					return
				}
				lost := waitFor(t, 10*time.Second+itestParams.TTL+2*time.Second, "A's term ends", func() bool { return !a.leading() })
				t.Logf("A's term ended %v after it led", time.Since(led))
				if lost > 10*time.Second+itestParams.TTL {
					t.Errorf("A's term ended after %v, want within 10 s + ttl", lost)
				}
				waitFor(t, 15*time.Second, "B commits", func() bool { return b.committed(id, T0) })
				if n := srcA.CallsOf(id); n != 0 || len(a.commitsOf(id)) != 0 {
					t.Errorf("A dispatched %d calls and committed %d ticks, want none", n, len(a.commitsOf(id)))
				}
				if n := a.log.count("alerting_load_failed"); n == 0 {
					t.Error("no alerting_load_failed log")
				}
				if n := slow.count(); n < 2 {
					t.Errorf("%d load attempts, want retries", n)
				}
			})
		}
	}
}
