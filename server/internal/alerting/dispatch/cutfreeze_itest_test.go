//go:build itest

package dispatch

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/watchdog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The durable freeze of a chunked cut (#635 addendum A1-2, A1-4): the flush of an organisation in
// a cut reads its durable cut_target, whatever the term's memory holds; an unfinished cut stamps
// no flush progress; heartbeats go on.

// markWriter marks the env's superuser session as this release's dispatcher and source writer.
func (e *henv) markWriter() {
	e.super.String("SELECT set_config('pulsus.dispatcher', '3', false) || set_config('pulsus.dispatch_writer', 'sources_v1', false)")
}

// setCut records a durable cut of org to target at b, not yet planned.
func (e *henv) setCut(t *testing.T, org core.OrgID, target int64, b time.Time) {
	t.Helper()
	e.markWriter()
	if _, err := e.super.Rows(`UPDATE dispatch_state SET cut_target = $2, cut_b = $3, cut_cursor = NULL, cut_planned = false,
		cut_eb = (SELECT coalesce(max(id), 0) FROM alert_events WHERE org_id = $1) WHERE org_id = $1`, uuid.UUID(org), target, b); err != nil {
		t.Fatalf("set cut: %v", err)
	}
}

// flushFootprint is what a flush of org would change: its nflog rows, its jobs, its deadlines.
func (e *henv) flushFootprint(t *testing.T, org core.OrgID) string {
	t.Helper()
	return e.q(`SELECT (SELECT count(*) FROM nflog WHERE org_id = $1)::text || '/' || (SELECT count(*) FROM delivery_jobs WHERE org_id = $1)::text || '/' ||
		coalesce((SELECT string_agg(group_key || '@' || next_flush_at::text, ',' ORDER BY group_key) FROM notify_groups WHERE org_id = $1), '')`, org)
}

// errSkip is a hook's refusal that rolls back the organisation's ingest.
var errSkip = errors.New("itest: the ingest is skipped")

// TestCutFreezeDurable (#635 A1-2): with a durable cut set, no group of the organisation is
// flushed, whatever the term's memory holds: (a) a takeover whose ingest share is spent before
// the organisation's turn, (b) a chunk error that clears the term's cut, then a failed ingest, (c)
// an ingest skipped: no nflog row, no job and no deadline moves.
func TestCutFreezeDurable(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.orgP, "cp-p", true)
			r := e.ruleT(t, e.org, "r", "R")
			e.ruleT(t, e.orgP, "p", "P")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			tree := `{"groupBy":["team"],"groupWait":"10s","groupInterval":"1m","repeatInterval":"1h","routes":[]}`
			e.route(t, d, w, e.org, tree)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, r, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			if js := e.sent(t, e.org); len(js) != 1 {
				t.Fatalf("setup: %s", summary(js))
			}
			e.emitL(t, e.org, r, 2, "firing", t0.Add(20*time.Second), x)
			e.passAt(t, d, w, t0.Add(20*time.Second)) // a new alert, due at the next deadline (+70 s)
			e.put(t, e.org, `{"groupBy":["team"],"groupWait":"10s","groupInterval":"1m","repeatInterval":"1h","routes":[{"name":"n","matchers":[{"name":"team","op":"=","value":"y"}]}]}`)
			e.setCut(t, e.org, 2, t0.Add(25*time.Second))
			before := e.flushFootprint(t, e.org)
			check := func(what string) {
				t.Helper()
				if got := e.flushFootprint(t, e.org); got != before {
					t.Fatalf("%s: the organisation in a cut was flushed:\n%s\n%s", what, before, got)
				}
			}
			skipOrg := func(d *Dispatcher, org core.OrgID, err error, sleep time.Duration) {
				d.withHook(func(_ context.Context, p hookPoint, reason string) error {
					if p == hookPolicyRead && reason == org.String() {
						time.Sleep(sleep)
						return err
					}
					return nil
				})
			}

			// (c) The ingest is skipped.
			dc, _ := e.dispatcher(t, tt)
			wc := e.leader(t)
			skipOrg(dc, e.org, errSkip, 0)
			e.passAt(t, dc, wc, t0.Add(71*time.Second))
			check("(c) ingest skipped")

			// (b) A chunk error clears the term's cut; the next pass's ingest fails.
			db, _ := e.dispatcher(t, tt)
			wb := e.leader(t)
			db.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookChunkBeforeCommit {
					return errCrash
				}
				return nil
			})
			e.passAt(t, db, wb, t0.Add(72*time.Second))
			skipOrg(db, e.org, errSkip, 0)
			e.passAt(t, db, wb, t0.Add(73*time.Second))
			check("(b) chunk error, then ingest failed")

			// (a) A takeover whose ingest share is spent before the organisation's turn.
			da, _ := e.dispatcher(t, tt)
			wa := e.leader(t)
			orgs, err := e.db.AlertingOrgIDs(itestCtx(t))
			if err != nil {
				t.Fatal(err)
			}
			if i := slices.Index(orgs, e.orgP); i >= 0 {
				da.cursor = i // P's ingest first
			}
			da.o.Budget = defaultBudget
			skipOrg(da, e.orgP, nil, da.o.Budget)
			e.passAt(t, da, wa, t0.Add(74*time.Second))
			check("(a) ingest share spent")
		})
	}
}

// TestStuckCutWatchdogHeartbeat (#635 A1-4): an organisation whose chunked cut fails every pass
// for 5 minutes gets no new flush progress stamp, so the watchdog's dispatch_stalled fires, and
// its heartbeat is still scheduled: each minute's tick enqueues new jobs, at most a minute apart.
func TestStuckCutWatchdogHeartbeat(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.hbPoint(t, e.org, "hb")
			r := e.ruleT(t, e.org, "r", "R")
			d, _ := e.hbDispatcher(t)
			w := e.leader(t)
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", e.clock.Now(), map[string]string{"team": "x"})
			d.stampedAt = map[core.OrgID]time.Time{}
			e.pass(t, d, w)
			stamp := e.q("SELECT coalesce(flush_progress_at::text, '-') FROM dispatch_state WHERE org_id = $1", e.org)
			if stamp == "-" {
				t.Fatal("no flush progress stamp before the cut")
			}
			e.put(t, e.org, `{"groupBy":["team"],"routes":[{"name":"n","matchers":[{"name":"team","op":"=","value":"y"}]}]}`)
			e.setCut(t, e.org, 2, e.clock.Now())
			d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookChunkBeforeCommit {
					return errCrash
				}
				return nil
			})
			jobs := 0
			for i := range 6 {
				if i > 0 {
					// A minute passes: the heartbeat's state and jobs, and the progress stamp, age.
					e.warp(t, e.org, time.Minute)
					e.markWriter()
					if _, err := e.super.Rows("UPDATE dispatch_state SET flush_progress_at = flush_progress_at - interval '1 minute' WHERE org_id = $1",
						uuid.UUID(e.org)); err != nil {
						t.Fatal(err)
					}
					stamp = e.q("SELECT flush_progress_at::text FROM dispatch_state WHERE org_id = $1", e.org)
				}
				e.emitHB(t, e.org, e.pgNow(t).Add(-500*time.Millisecond).Truncate(time.Millisecond))
				d.stampedAt = map[core.OrgID]time.Time{} // every pass may stamp
				e.pass(t, d, w)
				n := len(e.hbJobs(t, e.org))
				if n <= jobs {
					t.Fatalf("tick %d: no new heartbeat job while the cut is stuck (%d jobs, %d before)", i, n, jobs)
				}
				jobs = n
				if got := e.q("SELECT flush_progress_at::text FROM dispatch_state WHERE org_id = $1", e.org); got != stamp {
					t.Fatalf("tick %d: flush progress stamped (%s, was %s) while the cut is unfinished", i, got, stamp)
				}
			}
			// The ticks' jobs are at most a minute apart.
			var targets []time.Time
			for _, j := range e.hbJobs(t, e.org) {
				if len(targets) == 0 || !j.Target.Equal(targets[len(targets)-1]) {
					targets = append(targets, j.Target)
				}
			}
			for k := 1; k < len(targets); k++ {
				if gap := targets[k].Sub(targets[k-1]); gap > time.Minute+time.Second {
					t.Errorf("heartbeat jobs %v apart (%v then %v), want at most 1 min", gap, targets[k-1], targets[k])
				}
			}
			if e.n(t, "SELECT count(*) FROM dispatch_state WHERE org_id = $1 AND cut_target IS NOT NULL", e.org) != 1 {
				t.Errorf("the cut is gone")
			}
			// The watchdog reads the organisation's dispatch: the stamp is 5 minutes old.
			var in watchdog.OrgInput
			if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				pd, err := tx.PipelineDispatch(ctx)
				if err != nil {
					return err
				}
				var at time.Time
				if pd.ProgressAt != nil {
					at = *pd.ProgressAt
				}
				var out time.Time
				if pd.OutboxOldest != nil {
					out = *pd.OutboxOldest
				}
				in = watchdog.OrgInput{Now: e.pgNow(t), DeliveryEnabled: true, Leader: watchdog.LeaderInput{Live: true, Token: w.Fence().Token},
					OutboxOldest: out, Flush: watchdog.FlushInput{Capable: pd.Capable, Token: pd.Token, ProgressAt: at}}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			stalled := false
			for _, f := range watchdog.Detect(in) {
				stalled = stalled || f.Kind == core.PipelineDispatchStalled
			}
			if !stalled {
				t.Errorf("dispatch_stalled did not fire for the stuck cut: %+v", watchdog.Detect(in))
			}
		})
	}
}
