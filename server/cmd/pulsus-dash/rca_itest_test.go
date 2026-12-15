//go:build itest

package main

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestServeSweepBlockedKeepsLease (#706 code review r1 #2): stage 1's sweep blocked on every
// organisation's page (a hook that waits for its context) does not hold the leader pass: the
// leader keeps its lease and renews it for 25 s, the grouper keeps visiting, and the sweep is
// reached again pass after pass.
func TestServeSweepBlockedKeepsLease(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			cfg, env := dbConfig(t, db, seedYAML)
			var calls atomic.Int64
			p := &pipelineEnv{db: db, cfg: cfg, env: env, sweepHook: func(ctx context.Context, _ core.OrgID) {
				calls.Add(1)
				<-ctx.Done()
			}}
			src := &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) {
				return eval.Answer{Series: []eval.Series{{Labels: []keyhash.Label{{Name: "entity_id", Value: "e1"}}, Value: 1}}}, nil
			}}
			s := p.serve(t, src)
			defer s.stop(t)
			holder, token := waitLeader(t, db.SuperURL, "", 30*time.Second)
			waitUntil(t, 30*time.Second, "the grouper's first visit and the sweep", func() bool {
				return calls.Load() > 0 && storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incident_grouper_state") > 0
			})
			visited := storetest.QueryString(t, db.SuperURL, "SELECT max(updated_at)::text FROM incident_grouper_state")
			renewed := storetest.QueryString(t, db.SuperURL, "SELECT renewed_at::text FROM job_leases WHERE job_key = 'alerting/leader'")
			first := calls.Load()
			time.Sleep(25 * time.Second)
			h, tok := waitLeader(t, db.SuperURL, "", time.Second)
			if h != holder || tok != token {
				t.Errorf("the lease moved from %s/%d to %s/%d while the sweep was blocked", holder, token, h, tok)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT renewed_at::text FROM job_leases WHERE job_key = 'alerting/leader'"); got == renewed {
				t.Error("the lease was not renewed in 25 s: renewal withheld")
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT max(updated_at)::text FROM incident_grouper_state"); got == visited {
				t.Error("the grouper made no visit in 25 s: the leader pass is held")
			}
			if n := calls.Load() - first; n < 2 {
				t.Errorf("the sweep was reached %d more times in 25 s, want the passes to go on", n)
			}
		})
	}
}
