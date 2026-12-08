//go:build itest

package dispatch

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestTakeAll (both limits): with the integration's log (1 per minute) full and the host's (5 per
// minute) empty, TakeAll is not ok, due when the integration's token returns, and writes nothing,
// so the host log stays empty; a probe writes nothing either.
func TestTakeAll(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, noWorker)
			cp := uuid.New()
			lim := notify.Limits("a", cp, "hook", &core.ContactPointRateLimit{Count: 1, IntervalSeconds: 60}, "hooks.example.net",
				map[string]RateLimit{"hooks.example.net": {Count: 5, Interval: time.Minute}})
			if len(lim) != 2 {
				t.Fatalf("limits %v, want the integration's and the host's", lim)
			}
			now := time.Now().UTC().Truncate(time.Microsecond)
			take := func(at time.Time, probe bool) (bool, time.Time) {
				var ok bool
				var due time.Time
				err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					ok, due, err = notify.TakeAll(ctx, tx, map[string]RateLimit{"a:i:" + cp.String() + ":hook": lim["a:i:"+cp.String()+":hook"]}, at, 1, probe)
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				return ok, due
			}
			if ok, _ := take(now, false); !ok {
				t.Fatal("the integration's first token was refused")
			}
			buckets := func() int {
				return e.count(t, "SELECT coalesce(sum(cardinality(sent_at)), 0) FROM notify_rate_buckets")
			}
			var ok bool
			var due time.Time
			err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				ok, due, err = notify.TakeAll(ctx, tx, lim, now.Add(time.Second), 1, false)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if ok || !due.Equal(now.Add(time.Minute)) {
				t.Errorf("TakeAll = (%v, %v), want (false, the integration's next %v)", ok, due, now.Add(time.Minute))
			}
			if n := buckets(); n != 1 {
				t.Errorf("log entries %d after a refused take, want 1 (the host log unchanged)", n)
			}
			err = e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				var err error
				ok, due, err = notify.TakeAll(ctx, tx, lim, now.Add(2*time.Minute), 1, true)
				return err
			})
			if err != nil || !ok || !due.Equal(now.Add(2*time.Minute)) {
				t.Errorf("probe = (%v, %v, %v), want ok at now", ok, due, err)
			}
			if n := buckets(); n != 1 {
				t.Errorf("log entries %d after a probe, want 1", n)
			}
		})
	}
}
