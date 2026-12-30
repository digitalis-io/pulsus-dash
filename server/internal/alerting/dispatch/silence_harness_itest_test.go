//go:build itest

package dispatch

import (
	"context"
	"encoding/hex"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/silences"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The itests of silences (ADR-0098): podEnv's cluster with silences saved as the API will save them, on both paths of the
// dispatcher. The leader's clock and the database's are the test's; skew is how far the leader's is ahead.

type silEnv struct {
	*podEnv
	reg    *prometheus.Registry
	routed bool
	timing Timing
	skew   time.Duration
}

// silTiming is the timing of both paths unless a test says otherwise.
var silTiming = Timing{GroupWait: time.Second, GroupInterval: time.Minute, RepeatInterval: 12 * time.Hour}

type silOptions struct {
	interim bool
	timing  Timing
	tree    string // of a routed organisation; "" silTree
	// noResolved: the contact point is a webhook that doesn't want resolved messages.
	noResolved bool
	env        []func(*envOptions)
}

// silTree groups by app and sends all to oncall; more are routes and members of the root.
func silTree(tm Timing, routes, more string) string {
	return fmt.Sprintf(`{"receiver":"oncall","groupBy":["app"],"groupWait":"%ds","groupInterval":"%ds","repeatInterval":"%ds","routes":[%s]%s}`,
		int(tm.GroupWait.Seconds()), int(tm.GroupInterval.Seconds()), int(tm.RepeatInterval.Seconds()), routes, more)
}

// nodeMutes is the inhibition of podsTree, for silTree.
const nodeMutes = `,"inhibitRules":[{"name":"node down mutes its pods","sourceMatchers":[{"name":"alertname","op":"=","value":"NodeDown"}],` +
	`"targetMatchers":[{"name":"alertname","op":"=","value":"PodNotReady"}],"equal":["node"]}]`

func newSilEnv(t *testing.T, c storetest.Cluster, o silOptions) *silEnv {
	t.Helper()
	if o.timing == (Timing{}) {
		o.timing = silTiming
	}
	x := &silEnv{podEnv: &podEnv{henv: newEnv(t, c, o.env...)}, routed: !o.interim, timing: o.timing}
	x.pd = notifytest.PagerDutyEvents().NewRoute(t, nil)
	if o.noResolved { // a contact point with an on-call tool must send them
		x.pdCreate(t, x.pdContacts(), "oncall", true, map[string]any{"sendResolved": false}, x.hook())
	} else {
		x.pdCreate(t, x.pdContacts(), "oncall", true, nil, pdInteg("pd", x.pd.Key), x.hook())
	}
	x.cp(t, x.org, "second", false)
	x.node, x.pod = x.ruleT(t, x.org, "node-down", "NodeDown"), x.ruleT(t, x.org, "pod-not-ready", "PodNotReady")
	x.takeOver(t)
	x.t0 = x.clock.Now()
	if x.routed {
		if o.tree == "" {
			o.tree = silTree(o.timing, "", "")
		}
		x.route(t, x.d, x.w, x.org, o.tree)
	}
	return x
}

// takeOver makes a new leader with a new dispatcher.
func (x *silEnv) takeOver(t *testing.T) {
	t.Helper()
	x.d, x.reg = x.dispatcher(t, x.timing)
	x.d.o.TestDBNow = x.dbNow
	x.w = x.leader(t)
}

// dbNow is the database's time, by which silences begin and end.
func (x *silEnv) dbNow() time.Time { return pgTime(x.clock.Now().Add(-x.skew)) }

// pass runs passes at the seconds ss and lets the worker send what each decided, else the next message would replace it.
func (x *silEnv) pass(t *testing.T, ss ...int) {
	t.Helper()
	for _, s := range ss {
		x.passS(t, s)
		if x.worker != nil {
			waitCond(t, "no pending job", func() bool { return x.pendingJobs(t) == 0 })
		}
	}
}

// silence saves a silence of scope from until until, in seconds, at the database's time.
func (x *silEnv) silence(t *testing.T, uid, scope string, from, until int) {
	t.Helper()
	if err := x.trySilence(itestCtx(t), uid, scope, x.at(from), x.at(until)); err != nil {
		t.Fatalf("silence %s: %v", uid, err)
	}
}

func (x *silEnv) trySilence(ctx context.Context, uid, scope string, from, until time.Time) error {
	s, err := silences.ParseScope([]byte(scope))
	if err != nil {
		return err
	}
	var keys [][]byte
	for _, a := range s.Alerts {
		rule := uuid.MustParse(x.q("SELECT id::text FROM alert_rules WHERE org_id = $1 AND uid = $2", uuid.UUID(x.org), a.Rule))
		var h [8]byte
		if b, err := hex.DecodeString(a.Instance); err != nil || copy(h[:], b) != len(h) {
			return fmt.Errorf("instance %q", a.Instance)
		}
		k := silences.AlertKey(rule, h)
		keys = append(keys, k[:])
	}
	schedule := fmt.Sprintf(`{"from":%d,"until":%d}`, from.UnixMilli(), until.UnixMilli())
	return x.db.Tx(ctx, x.org, func(ctx context.Context, tx *store.OrgTx) error {
		if _, err := tx.LockSilences(ctx); err != nil {
			return err
		}
		now := x.dbNow()
		ok, err := tx.InsertSilence(ctx, store.SilenceRow{ID: uuid.New(), UID: uid, Scope: []byte(scope), Schedule: []byte(schedule), AlertKeys: keys,
			Reason: "disk swap", LastEnd: until, CreatedAt: now, CreatedBy: core.LocalActor()}, []store.SilenceWindow{{Start: from, End: until}})
		if err == nil && !ok {
			err = fmt.Errorf("the uid %s is taken", uid)
		}
		return err
	})
}

// change rewrites the silence as a save of the API does: fn gets the row and its windows, and returns the windows (nil: as they
// are) and whether all of it is ended.
func (x *silEnv) change(t *testing.T, uid string, fn func(r *store.SilenceRow, ws []store.SilenceWindow, now time.Time) ([]store.SilenceWindow, bool)) {
	t.Helper()
	err := x.db.Tx(itestCtx(t), x.org, func(ctx context.Context, tx *store.OrgTx) error {
		if _, err := tx.LockSilences(ctx); err != nil {
			return err
		}
		r, ok, err := tx.SilenceForUpdate(ctx, uid)
		if err != nil || !ok {
			return fmt.Errorf("silence %s: %v %w", uid, ok, err)
		}
		ws, err := tx.SilenceWindows(ctx, r.ID)
		if err != nil {
			return err
		}
		now := x.dbNow()
		out, ended := fn(&r, ws, now)
		if out != nil {
			r.LastEnd = silences.LastEnd(out)
		}
		r.UpdatedAt, r.UpdatedBy = now, core.LocalActor()
		_, err = tx.UpdateSilence(ctx, r, ended, true, out)
		return err
	})
	if err != nil {
		t.Fatalf("change %s: %v", uid, err)
	}
}

// end ends the whole silence now.
func (x *silEnv) end(t *testing.T, uid string) {
	t.Helper()
	x.change(t, uid, func(_ *store.SilenceRow, ws []store.SilenceWindow, now time.Time) ([]store.SilenceWindow, bool) {
		return silences.EndAll(ws, now, core.LocalActor()), true
	})
}

// extend moves the end of the silence by minutes.
func (x *silEnv) extend(t *testing.T, uid string, minutes int64) {
	t.Helper()
	x.change(t, uid, func(_ *store.SilenceRow, ws []store.SilenceWindow, now time.Time) ([]store.SilenceWindow, bool) {
		out, err := silences.Extend(silences.Schedule{}, ws, minutes, now)
		if err != nil {
			t.Fatalf("extend %s: %v", uid, err)
		}
		return out, false
	})
}

// rescope changes what the silence matches.
func (x *silEnv) rescope(t *testing.T, uid, scope string) {
	t.Helper()
	x.change(t, uid, func(r *store.SilenceRow, _ []store.SilenceWindow, _ time.Time) ([]store.SilenceWindow, bool) {
		r.Scope, r.AlertKeys = []byte(scope), nil
		return nil, false
	})
}

// podsScope is the scope of the pod rule; podScope that of one pod.
const podsScope = `{"rules":["pod-not-ready"]}`

func podScope(lh byte) string {
	return fmt.Sprintf(`{"conditions":[{"label":"pod","op":"is","values":["shop-%d"]}]}`, lh)
}

// silenced is the number of decision rows that say an alert was silenced.
func (x *silEnv) silenced(t *testing.T) int {
	t.Helper()
	return x.n(t, "SELECT count(*) FROM notification_deliveries WHERE org_id = $1 AND status = 'silenced' AND attempt = 0", uuid.UUID(x.org))
}

// regular are the regular deadlines of the groups, in seconds.
func (x *silEnv) regular(t *testing.T) string {
	t.Helper()
	rows, err := x.super.Rows("SELECT (extract(epoch FROM coalesce(regular_at, next_flush_at)) * 1000)::bigint::text FROM notify_groups WHERE org_id = $1 ORDER BY 1",
		uuid.UUID(x.org))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, r := range rows {
		var ms int64
		_, _ = fmt.Sscan(r[0], &ms)
		out = append(out, fmt.Sprint(time.UnixMilli(ms).Sub(x.t0).Seconds()))
	}
	return strings.Join(out, " ")
}

// startsOf are the startsAt of the pod in the webhook's messages, in seconds.
func (x *silEnv) startsOf(t *testing.T, lh byte) []float64 {
	t.Helper()
	var out []float64
	for _, b := range posted(t, x.rc.Posts()) {
		for _, a := range alertsOf(b) {
			if label(a, "pod") == fmt.Sprintf("shop-%d", lh) {
				at, err := time.Parse(time.RFC3339Nano, a["startsAt"].(string))
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, at.Sub(x.t0).Seconds())
			}
		}
	}
	return out
}

// idle fails when anything is left of the alerts: a job, a group, an open lineage.
func (x *silEnv) idle(t *testing.T) {
	t.Helper()
	for what, sql := range map[string]string{
		"jobs left":     "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL",
		"groups left":   "SELECT count(*) FROM notify_groups WHERE org_id = $1",
		"open lineages": "SELECT count(*) FROM nflog_lineages WHERE org_id = $1 AND closed_at IS NULL",
	} {
		if n := x.n(t, sql, uuid.UUID(x.org)); n != 0 {
			t.Errorf("%d %s", n, what)
		}
	}
}

// bothPaths runs fn on the interim route and with a policy, on both versions of PostgreSQL.
func bothPaths(t *testing.T, fn func(t *testing.T, c storetest.Cluster, interim bool)) {
	for _, c := range storetest.Clusters(t) {
		for _, interim := range []bool{true, false} {
			t.Run(c.Name+"/"+map[bool]string{true: "interim", false: "policy"}[interim], func(t *testing.T) {
				t.Parallel()
				fn(t, c, interim)
			})
		}
	}
}
