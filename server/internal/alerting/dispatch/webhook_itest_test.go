//go:build itest

package dispatch

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// tt are the itests' timings: GroupWait 200 ms, GroupInterval 1 s, RepeatInterval 1 h.
var tt = Timing{GroupWait: 200 * time.Millisecond, GroupInterval: time.Second, RepeatInterval: time.Hour}

func ms2(d time.Duration) time.Duration { return d * time.Millisecond }

// passAt sets the clock to at and runs one pass.
func (e *henv) passAt(t *testing.T, d *Dispatcher, w writer, at time.Time) {
	t.Helper()
	e.clock.Set(at)
	e.pass(t, d, w)
}

func webhookSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "wire", "schemas", "webhook-v4.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	sch, err := jsonschema.NewCompiler().Compile(p)
	if err != nil {
		t.Fatalf("compile schema: %v", err)
	}
	return sch
}

// alertsOf returns a posted body's alerts.
func alertsOf(m map[string]any) []map[string]any {
	as, _ := m["alerts"].([]any)
	out := make([]map[string]any, 0, len(as))
	for _, a := range as {
		out = append(out, a.(map[string]any))
	}
	return out
}

func label(a map[string]any, k string) string {
	ls, _ := a["labels"].(map[string]any)
	s, _ := ls[k].(string)
	return s
}

func rfc(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

// TestFiringThenResolvedToWebhook (itest:dispatch-webhook, #572 AC1): a firing then resolved
// series reaches the default contact point's webhook as two POSTs valid against
// webhook-v4.schema.json: first (startsAt T), then all_resolved (endsAt T+5 s), same fingerprint.
func TestFiringThenResolvedToWebhook(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0)
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			e.emit(t, e.org, r, 1, "resolved", t0.Add(5*time.Second), time.Time{})
			e.passAt(t, d, w, t0.Add(5200*time.Millisecond))
			ps := e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 300*time.Millisecond)
			sch := webhookSchema(t)
			bodies := posted(t, ps)
			for i, p := range ps {
				var v any
				if err := json.Unmarshal(p.Body, &v); err != nil {
					t.Fatal(err)
				}
				if err := sch.Validate(v); err != nil {
					t.Errorf("POST %d does not validate: %v", i, err)
				}
			}
			if bodies[0]["notificationReason"] != "first" || bodies[0]["status"] != "firing" || bodies[1]["notificationReason"] != "all_resolved" || bodies[1]["status"] != "resolved" {
				t.Fatalf("reasons %v/%v statuses %v/%v", bodies[0]["notificationReason"], bodies[1]["notificationReason"], bodies[0]["status"], bodies[1]["status"])
			}
			a0, a1 := alertsOf(bodies[0]), alertsOf(bodies[1])
			if len(a0) != 1 || len(a1) != 1 {
				t.Fatalf("alerts %d/%d", len(a0), len(a1))
			}
			if a0[0]["startsAt"] != rfc(t0) || a1[0]["startsAt"] != rfc(t0) || a1[0]["endsAt"] != rfc(t0.Add(5*time.Second)) ||
				a0[0]["fingerprint"] != a1[0]["fingerprint"] || a0[0]["fingerprint"] != "0000000000000001" {
				t.Errorf("first %v / resolved %v", a0[0], a1[0])
			}
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Errorf("nflog %s", got)
			}
		})
	}
}

// TestKindChange (ALR-007): firing → nodata → error, a group interval apart: each change is a new
// identity, sent as new_alerts with the previous one resolved.
func TestKindChange(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.emit(t, e.org, r, 1, "nodata", t0.Add(ms2(1000)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(1200)))
			e.emit(t, e.org, r, 1, "error", t0.Add(ms2(2000)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(2200)))
			js := e.jobs(t, e.org)
			if jobReasons(js) != "first,new_alerts,new_alerts" {
				t.Fatalf("jobs %s", jobReasons(js))
			}
			type al struct{ status, state string }
			want := [][]al{{{"firing", "firing"}}, {{"firing", "nodata"}, {"resolved", "firing"}}, {{"firing", "error"}, {"resolved", "nodata"}}}
			for i, j := range js {
				var got []al
				for _, a := range j.Payload.Alerts {
					got = append(got, al{a.Status, a.Labels["pulsus_state"]})
				}
				if mustJSON(got) != mustJSON(want[i]) {
					t.Errorf("job %d alerts %v, want %v", i, got, want[i])
				}
			}
			e.rc.Wait(t, 3, 15*time.Second)
		})
	}
}

// TestResolvedIdentityIntervening (r3 #5): after a first for a@T, a resolves at T+1 s and then
// (a) enters NoData or (b) fires again for T+2–3 s before the next flush: the all_resolved carries
// only the sent identity (firing, startsAt T, endsAt T+1 s).
func TestResolvedIdentityIntervening(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			ra, rb := e.rule(t, e.org, "ra", nil), e.rule(t, e.org, "rb", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: 5 * time.Second, RepeatInterval: time.Hour})
			w := e.leader(t)
			t0 := e.clock.Now()
			for _, r := range []uuid.UUID{ra, rb} {
				e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			}
			e.passAt(t, d, w, t0.Add(ms2(200)))
			for i, r := range []uuid.UUID{ra, rb} {
				e.emit(t, e.org, r, 1, "resolved", t0.Add(time.Second), time.Time{})
				state := []string{"nodata", "firing"}[i]
				e.emit(t, e.org, r, 1, state, t0.Add(2*time.Second), time.Time{})
				e.emit(t, e.org, r, 1, "normal", t0.Add(3*time.Second), time.Time{})
			}
			e.passAt(t, d, w, t0.Add(ms2(5200)))
			js := e.jobs(t, e.org)
			if jobReasons(js) != "first,first,all_resolved,all_resolved" {
				t.Fatalf("jobs %s", jobReasons(js))
			}
			for _, j := range js[2:] {
				if len(j.Payload.Alerts) != 1 {
					t.Fatalf("all_resolved alerts %+v", j.Payload.Alerts)
				}
				a := j.Payload.Alerts[0]
				if a.Status != "resolved" || a.Labels["pulsus_state"] != "firing" || !a.StartsAt.Equal(t0) || a.EndsAt == nil ||
					!a.EndsAt.Equal(t0.Add(time.Second)) {
					t.Errorf("resolved alert %+v, want firing from T, ended T+1 s", a)
				}
			}
		})
	}
}

// TestRepeatAndNewAlert and TestSendResolvedOff (ALR-060, T16-014).
func TestRepeatAndNewAlert(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: 3 * time.Second})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.emit(t, e.org, r, 2, "firing", t0.Add(ms2(1500)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(2200)))
			for s := 3; s <= 6; s++ {
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second+ms2(200)))
			}
			rows := e.nflog(t, e.org)
			if got := reasons(rows, true); got != "first,new_alerts,repeat" {
				t.Fatalf("nflog %s\n%s", got, fmtRows(rows))
			}
			if gap := rows[2].WindowStart.Sub(rows[1].WindowStart); gap < 3*time.Second {
				t.Errorf("repeat %v after new_alerts, want ≥ 3 s", gap)
			}
			if len(rows[2].Firing) != 2 {
				t.Errorf("repeat firing %v, want both", rows[2].Firing)
			}
			e.rc.Wait(t, 3, 15*time.Second)
		})
	}
}

func TestSendResolvedOff(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true, func(c *notifytest.ContactPoint) { c.NoSendResolved = true })
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(500)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(1200)))
			rows := e.nflog(t, e.org)
			if got := reasons(rows, false); got != "first,all_resolved" || rows[1].Jobs != 0 {
				t.Fatalf("nflog %s", fmtRows(rows))
			}
			e.rc.Wait(t, 1, 15*time.Second)
			e.quiet(t, 1, time.Second)
		})
	}
}

// TestNotifyFlipOldBinary (T16-029, r3 #1): a schema-12 replica saves notify:false then true
// within one group interval; the trigger bumps notify_revision twice, so the next flush retires
// the lineage (reset) and sends a fresh first. A rule only switched off gets nothing.
func TestNotifyFlipOldBinary(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r, off := e.rule(t, e.org, "r", nil), e.rule(t, e.org, "off", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: 5 * time.Second, RepeatInterval: time.Hour})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.emit(t, e.org, off, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 2, 15*time.Second)
			e.oldRuleVersion(t, e.org, r, map[string]any{"notify": false})
			e.oldRuleVersion(t, e.org, r, map[string]any{"notify": true})
			e.oldRuleVersion(t, e.org, off, map[string]any{"notify": false})
			if n := e.n(t, "SELECT notify_revision FROM alert_rules WHERE id = $1", r); n != 2 {
				t.Errorf("notify_revision %d, want 2", n)
			}
			e.passAt(t, d, w, t0.Add(ms2(5200)))
			e.rc.Wait(t, 3, 15*time.Second)
			e.quiet(t, 3, time.Second)
			var lineages []string
			for _, row := range e.nflog(t, e.org) {
				if row.Reason == "first" {
					lineages = append(lineages, row.Lineage)
				}
			}
			if len(lineages) != 3 || lineages[2] == lineages[0] || lineages[2] == lineages[1] {
				t.Errorf("first rows on lineages %v, want a third, new one", lineages)
			}
			if n := e.n(t, "SELECT count(*) FROM nflog_lineages WHERE closed_at IS NOT NULL"); n != 2 {
				t.Errorf("%d closed lineages, want 2 (r's old one and off's)", n)
			}
			if n := e.n(t, "SELECT count(*) FROM nflog WHERE reason = 'reset'"); n != 2 {
				t.Errorf("%d reset rows, want 2", n)
			}
		})
	}
}

// TestRouteTransitionsOldBinary (r3 #2): within one group interval a schema-12 replica clears
// is_default, R resolves, is_default is set again and R re-fires: the route revision moved by 2,
// the next flush sends a first on a new lineage, and the old lineage is pruned after the cut.
func TestRouteTransitionsOldBinary(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(200), GroupInterval: 5 * time.Second, RepeatInterval: time.Hour})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			rev := e.n(t, "SELECT revision FROM notify_route_state")
			e.setDefault(t, e.org, a, false)
			e.emit(t, e.org, r, 1, "resolved", t0.Add(time.Second), time.Time{})
			e.setDefault(t, e.org, a, true)
			e.emit(t, e.org, r, 1, "firing", t0.Add(2*time.Second), time.Time{})
			if got := e.n(t, "SELECT revision FROM notify_route_state"); got != rev+2 {
				t.Errorf("route revision %d, want %d", got, rev+2)
			}
			e.passAt(t, d, w, t0.Add(ms2(5200)))
			e.rc.Wait(t, 2, 15*time.Second)
			e.quiet(t, 2, 500*time.Millisecond)
			rows := e.nflog(t, e.org)
			old, fresh := rows[0].Lineage, ""
			var oldReasons []string
			for _, row := range rows {
				if row.Lineage == old {
					oldReasons = append(oldReasons, row.Reason)
				} else {
					fresh = row.Lineage
				}
			}
			if got := reasons(rows, false); got != "first,first" || strings.Join(oldReasons, ",") != "first,reset" || fresh == "" {
				t.Fatalf("nflog\n%s", fmtRows(rows))
			}
			counts, err := d.Prune(itestCtx(t), e.clock.Now().Add(25*time.Hour+time.Second))
			if err != nil {
				t.Fatal(err)
			}
			if e.n(t, "SELECT count(*) FROM nflog_lineages WHERE id = $1", old) != 0 || e.n(t, "SELECT count(*) FROM nflog WHERE lineage_id = $1", old) != 0 {
				t.Errorf("the old lineage survived the prune (%+v)", counts)
			}
			if e.n(t, "SELECT count(*) FROM nflog WHERE lineage_id = $1", fresh) != 1 {
				t.Error("the open lineage's latest row was pruned")
			}
		})
	}
}

// TestRouteSwitchDuringFlush (r4 #2, r5 #3): one goroutine switches the default A→B→A… 200 times
// while another flushes in a tight loop. Every decision records a receiver and route revision
// from one snapshot (the revision at which that receiver was the default); every lineage has one
// first; every closed lineage ends with a reset.
func TestRouteSwitchDuringFlush(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			b := e.cp(t, e.org, "cp-b", false)
			r := e.rule(t, e.org, "r", nil)
			e.clock.Real()
			d, _ := e.dispatcher(t, Timing{GroupWait: ms2(10), GroupInterval: ms2(10), RepeatInterval: time.Hour})
			w := e.leader(t)
			e.emit(t, e.org, r, 1, "firing", e.clock.Now(), time.Time{})
			e.pass(t, d, w)

			var mu sync.Mutex
			owner := map[int64]uuid.UUID{int64(e.n(t, "SELECT revision FROM notify_route_state")): a}
			var bad atomic.Int64
			var stop atomic.Bool
			var wg sync.WaitGroup
			wg.Go(func() {
				for !stop.Load() {
					if err := d.work(itestCtx(t), w); err != nil {
						t.Errorf("pass: %v", err)
						return
					}
					rows, err := e.super.Rows("SELECT receiver::text, route_revision::text FROM notify_groups WHERE receiver IS NOT NULL")
					if err != nil {
						t.Error(err)
						return
					}
					mu.Lock()
					for _, row := range rows {
						rev, _ := strconv.ParseInt(row[1], 10, 64)
						if o, ok := owner[rev]; ok && o.String() != row[0] {
							bad.Add(1)
						}
					}
					mu.Unlock()
				}
			})
			for i := range 200 {
				from, to := a, b
				if i%2 == 1 {
					from, to = b, a
				}
				var rev int64
				err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					if err := tx.ExecForTest(ctx, "UPDATE contact_points SET is_default = false WHERE org_id = $1 AND id = $2", uuid.UUID(e.org), from); err != nil {
						return err
					}
					if err := tx.ExecForTest(ctx, "UPDATE contact_points SET is_default = true WHERE org_id = $1 AND id = $2", uuid.UUID(e.org), to); err != nil {
						return err
					}
					n, err := tx.QueryIntForTest(ctx, "SELECT revision FROM notify_route_state WHERE org_id = $1", uuid.UUID(e.org))
					rev = n
					return err
				})
				if err != nil {
					t.Fatal(err)
				}
				mu.Lock()
				owner[rev] = to
				mu.Unlock()
				time.Sleep(time.Duration(i%7) * time.Millisecond)
			}
			time.Sleep(100 * time.Millisecond)
			stop.Store(true)
			wg.Wait()
			if n := bad.Load(); n > 0 {
				t.Errorf("%d decisions recorded a receiver with another revision's default", n)
			}
			if n := e.n(t, "SELECT count(*) FROM (SELECT lineage_id FROM nflog WHERE reason = 'first' GROUP BY lineage_id HAVING count(*) > 1) x"); n != 0 {
				t.Errorf("%d lineages with two firsts", n)
			}
			if n := e.n(t, `SELECT count(*) FROM nflog_lineages l WHERE l.closed_at IS NOT NULL
				AND (SELECT reason FROM nflog x WHERE x.lineage_id = l.id ORDER BY seq DESC LIMIT 1) <> 'reset'`); n != 0 {
				t.Errorf("%d closed lineages not ending in reset", n)
			}
			if n := e.n(t, "SELECT count(*) FROM nflog_lineages WHERE closed_at IS NULL"); n != 1 {
				t.Errorf("%d open lineages, want 1", n)
			}
			if got := e.q("SELECT receiver::text FROM nflog_lineages WHERE closed_at IS NULL"); got != a.String() {
				t.Errorf("open lineage of %s, want the final default %s", got, a)
			}
		})
	}
}

// TestRecreatedGroupNewLineage (r4 #3): after all_resolved deleted the group, (a) toggling the
// default or (b) toggling notify, then a re-fire, starts a first on a new lineage; the old one was
// closed at its last deadline.
func TestRecreatedGroupNewLineage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			cycle := func(start time.Time) (first, resolved time.Time) {
				e.emit(t, e.org, r, 1, "firing", start, time.Time{})
				e.passAt(t, d, w, start.Add(ms2(200)))
				e.emit(t, e.org, r, 1, "resolved", start.Add(ms2(500)), time.Time{})
				e.passAt(t, d, w, start.Add(ms2(1200)))
				if n := e.n(t, "SELECT count(*) FROM notify_groups"); n != 0 {
					t.Fatalf("%d groups after all_resolved, want 0", n)
				}
				return start.Add(ms2(200)), start.Add(ms2(1200))
			}
			_, w1 := cycle(t0)
			e.setDefault(t, e.org, a, false)
			e.setDefault(t, e.org, a, true)
			_, w2 := cycle(t0.Add(5 * time.Second))
			e.oldRuleVersion(t, e.org, r, map[string]any{"notify": false})
			e.oldRuleVersion(t, e.org, r, map[string]any{"notify": true})
			cycle(t0.Add(10 * time.Second))
			rows := e.nflog(t, e.org)
			var firsts []nrow
			for _, row := range rows {
				if row.Reason == "first" {
					firsts = append(firsts, row)
				}
			}
			if len(firsts) != 3 || firsts[0].Lineage == firsts[1].Lineage || firsts[1].Lineage == firsts[2].Lineage || firsts[0].Lineage == firsts[2].Lineage {
				t.Fatalf("nflog\n%s", fmtRows(rows))
			}
			for i, want := range []time.Time{w1, w2} {
				if c := firsts[i].Closed; c == nil || !c.Equal(want) {
					t.Errorf("lineage %d closed at %v, want %v", i, c, want)
				}
			}
			e.rc.Wait(t, 6, 15*time.Second)
		})
	}
}

// TestDisabledIntegrationEndsEpisode (r1 #4): disabling the only integration while firing, the
// resolve, re-enabling and a re-fire: the re-fire is POSTed.
func TestDisabledIntegrationEndsEpisode(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			e.setDisabled(t, e.org, a, true)
			e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(500)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(1200)))
			e.setDisabled(t, e.org, a, false)
			e.emit(t, e.org, r, 1, "firing", t0.Add(2*time.Second), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(2200)))
			ps := e.rc.Wait(t, 2, 15*time.Second)
			if b := posted(t, ps); b[1]["notificationReason"] != "first" {
				t.Errorf("second POST %v, want the re-fire's first", b[1]["notificationReason"])
			}
		})
	}
}

// TestTenantIsolation (T11-003): two organisations, each with a default and a firing rule: each
// receiver gets only its own alert, and an O-bound transaction sees no P row of the six tables.
func TestTenantIsolation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-o", true)
			e.cp(t, e.orgP, "cp-p", true)
			ro, rp := e.rule(t, e.org, "ro", nil), e.rule(t, e.orgP, "rp", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, ro, 1, "firing", t0, time.Time{})
			e.emit(t, e.orgP, rp, 2, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			for _, p := range e.rc.Wait(t, 2, 15*time.Second) {
				b := posted(t, []notifytest.Post{p})[0]
				as := alertsOf(b)
				want := map[string]string{"/cp-o": "ro", "/cp-p": "rp"}[p.Path]
				if len(as) != 1 || label(as[0], "pulsus_rule_uid") != want {
					t.Errorf("POST to %s carries %v, want only rule %s", p.Path, as, want)
				}
			}
			for _, table := range []string{"notify_route_state", "dispatch_state", "notify_groups", "notify_alerts", "nflog_lineages", "nflog"} {
				if n := e.n(t, "SELECT count(*) FROM "+table+" WHERE org_id = $1", uuid.UUID(e.orgP)); n == 0 {
					t.Errorf("%s has no P row to hide", table)
				}
				var seen int64
				err := e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					var err error
					seen, err = tx.QueryIntForTest(ctx, "SELECT count(*) FROM "+table+" WHERE org_id = $1", uuid.UUID(e.orgP))
					return err
				})
				if err != nil || seen != 0 {
					t.Errorf("%s: an O-bound transaction sees %d P rows (%v)", table, seen, err)
				}
			}
		})
	}
}

// TestDispatchMetrics (§4.6): one first, one all_resolved and one no-receiver skip are counted;
// the gauges read 0 after EndTerm.
func TestDispatchMetrics(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r, rp := e.rule(t, e.org, "r", nil), e.rule(t, e.orgP, "rp", nil)
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.emit(t, e.orgP, rp, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(500)), time.Time{})
			e.emit(t, e.orgP, rp, 1, "resolved", t0.Add(ms2(500)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(1200)))
			for _, c := range []struct {
				name, label string
				want        float64
			}{{"dash_alerting_notifications_total", "first", 1}, {"dash_alerting_notifications_total", "all_resolved", 1},
				{"dash_alerting_dispatch_skipped_total", "no_receiver", 1}} {
				if got := counterOf(t, reg, c.name, c.label); got != c.want {
					t.Errorf("%s{%s} = %v, want %v", c.name, c.label, got, c.want)
				}
			}
			if got := counterOf(t, reg, "dash_alerting_dispatch_jobs_total", ""); got != 2 {
				t.Errorf("jobs_total %v, want 2", got)
			}
			d.EndTerm()
			for _, g := range []string{"dash_alerting_dispatch_groups"} { // the outbox gauges are internal/alerting/backlog's (#580)
				if got := counterOf(t, reg, g, ""); got != 0 {
					t.Errorf("%s = %v after EndTerm, want 0", g, got)
				}
			}
		})
	}
}

// counterOf reads one series of a counter or gauge family from reg (label "" = the unlabelled one;
// absent = 0).
func counterOf(t *testing.T, reg *prometheus.Registry, name, label string) float64 {
	t.Helper()
	fams, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, f := range fams {
		if f.GetName() != name {
			continue
		}
		found = true
		for _, m := range f.GetMetric() {
			if label != "" && (len(m.GetLabel()) == 0 || m.GetLabel()[0].GetValue() != label) {
				continue
			}
			if m.GetCounter() != nil {
				return m.GetCounter().GetValue()
			}
			return m.GetGauge().GetValue()
		}
	}
	_ = found // a vector with no series yet is not gathered: 0
	return 0
}

// TestNoDefaultAndDeletedRule (§4.3): with no default a firing group is skipped; once cp-a is the
// default it gets a first within the group interval; a deleted firing rule ends in all_resolved.
func TestNoDefaultAndDeletedRule(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			r := e.rule(t, e.org, "r", nil)
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			if got := counterOf(t, reg, "dash_alerting_dispatch_skipped_total", "no_receiver"); got != 1 {
				t.Errorf("skipped{no_receiver} %v, want 1", got)
			}
			if n := len(e.jobs(t, e.org)); n != 0 {
				t.Fatalf("%d jobs with no default", n)
			}
			e.cp(t, e.org, "cp-a", true)
			e.passAt(t, d, w, t0.Add(ms2(1200)))
			// A webhook's jobs are not ordered: the clock jumps a second here, the worker does not.
			e.rc.Wait(t, 1, 15*time.Second)
			e.super.String("UPDATE alert_rules SET deleted_at = $2 WHERE id = $1 RETURNING 1", r, t0.Add(ms2(1500)))
			e.passAt(t, d, w, t0.Add(ms2(2200)))
			ps := e.rc.Wait(t, 2, 15*time.Second)
			bs := posted(t, ps)
			if bs[0]["notificationReason"] != "first" || bs[1]["notificationReason"] != "all_resolved" {
				t.Fatalf("POSTs %v, %v", bs[0]["notificationReason"], bs[1]["notificationReason"])
			}
			if a := alertsOf(bs[1]); len(a) != 1 || a[0]["endsAt"] != rfc(t0.Add(ms2(1500))) {
				t.Errorf("deleted rule's resolved alert %v, want endsAt at the delete", a)
			}

			// #632 review r3 R3-2: a paused rule with a Paused instance, then deleted: its pause
			// span no longer holds, and the firing is resolved at the delete.
			r2 := e.rule(t, e.org, "r2", nil)
			e.emit(t, e.org, r2, 1, "firing", t0.Add(ms2(2500)), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(2700)))
			e.rc.Wait(t, 3, 15*time.Second)
			e.pauseAt(t, r2, t0.Add(ms2(3000)))
			e.emit(t, e.org, r2, 1, "paused", t0.Add(ms2(3100)), time.Time{})
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state,
				state_since, fencing, eval_state, history_since) VALUES ($1, $2, $3, '{}', '{}', 'paused', now(), 1,
				'{"state":"paused","notified":"paused"}', now())`, uuid.UUID(e.org), r2, lhBytes(1))
			e.passAt(t, d, w, t0.Add(ms2(3700)))
			deletedAt := t0.Add(ms2(4000))
			e.super.String("UPDATE alert_rules SET deleted_at = $2 WHERE id = $1 RETURNING 1", r2, deletedAt)
			e.passAt(t, d, w, t0.Add(ms2(4700)))
			ps = e.rc.Wait(t, 4, 15*time.Second)
			e.quiet(t, 4, 500*time.Millisecond)
			last := posted(t, ps[3:])[0]
			if last["notificationReason"] != "all_resolved" {
				t.Fatalf("paused, deleted rule: %v, want all_resolved", last["notificationReason"])
			}
			if a := alertsOf(last); len(a) != 1 || a[0]["endsAt"] != rfc(deletedAt) {
				t.Errorf("paused, deleted rule's resolved alert %v, want endsAt %s", a, rfc(deletedAt))
			}
		})
	}
}

// TestNotifyOffThenNewDefault (code review r1 #1): between two deadlines a rule is switched to
// notify:false and only then the default moves from A to B, both committed while the flush runs
// (before it reads the route). The rule's settings and the route come from one snapshot, so B,
// which was never the default while the rule could notify, gets no job; A's lineage is retired.
func TestNotifyOffThenNewDefault(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			a := e.cp(t, e.org, "cp-a", true)
			b := e.cp(t, e.org, "cp-b", false)
			r := e.rule(t, e.org, "r", nil)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.rc.Wait(t, 1, 15*time.Second)
			var once sync.Once
			d.hooks.at = func(_ context.Context, p hookPoint, _ string) error {
				if p == hookFlushBeforeSnapshot {
					once.Do(func() {
						e.oldRuleVersion(t, e.org, r, map[string]any{"notify": false})
						e.setDefault(t, e.org, a, false)
						e.setDefault(t, e.org, b, true)
					})
				}
				return nil
			}
			for _, at := range []time.Duration{1200, 2200, 3200} {
				e.passAt(t, d, w, t0.Add(ms2(at)))
			}
			if n := e.n(t, "SELECT count(*) FROM delivery_jobs WHERE contact_point_id = $1", b); n != 0 {
				t.Errorf("%d jobs for B, want 0\n%s", n, fmtRows(e.nflog(t, e.org)))
			}
			if n := e.n(t, "SELECT count(*) FROM nflog_lineages WHERE receiver = $1", b); n != 0 {
				t.Errorf("%d lineages for B, want 0", n)
			}
			if n := e.n(t, "SELECT count(*) FROM nflog_lineages WHERE receiver = $1 AND closed_at IS NOT NULL", a); n != 1 {
				t.Errorf("A's lineage not retired (%d closed)", n)
			}
			e.quiet(t, 1, 500*time.Millisecond)
		})
	}
}

// TestNoReceiverSkips (code review r1 #6): with no default contact point, skipped{no_receiver}
// counts each deadline that would have sent: a rule with notify:false never counts; a rule firing
// across two deadlines counts twice.
func TestNoReceiverSkips(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			quiet := e.rule(t, e.orgP, "quiet", map[string]any{"notify": false})
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.orgP, quiet, 1, "firing", t0, time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(200)))
			e.passAt(t, d, w, t0.Add(ms2(1200)))
			if got := counterOf(t, reg, "dash_alerting_dispatch_skipped_total", "no_receiver"); got != 0 {
				t.Errorf("notify:false rule: skipped{no_receiver} %v, want 0", got)
			}
			loud := e.rule(t, e.orgP, "loud", nil)
			e.emit(t, e.orgP, loud, 1, "firing", t0.Add(2*time.Second), time.Time{})
			e.passAt(t, d, w, t0.Add(ms2(2200)))
			e.passAt(t, d, w, t0.Add(ms2(3200)))
			if got := counterOf(t, reg, "dash_alerting_dispatch_skipped_total", "no_receiver"); got != 2 {
				t.Errorf("a rule firing across two deadlines: skipped{no_receiver} %v, want 2", got)
			}
		})
	}
}

// TestLineageMsgDomain (ADR-0076, #574 §4.1): every payload of one lineage carries the same thread
// (the lineage's first nflog key) and the msgid_domain persisted when it opened, even after
// server.public_url changed (a new port included); the relay sees the first message without
// In-Reply-To and every later one replying to the Message-ID it actually received first; a new
// lineage takes the new domain and its own thread.
func TestLineageMsgDomain(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{})
			e.cp(t, e.org, "mail", true, func(cp *notifytest.ContactPoint) {
				cp.Hook = notifytest.Hook{Kind: "email", Email: map[string]any{"host": "127.0.0.1", "port": int(srv.Port), "security": "none",
					"from": "alerts@example.test", "to": []any{"ops@example.test"}}}
			})
			r := e.rule(t, e.org, "r", nil)
			d1, _ := e.dispatcher(t, tt)
			d2, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://moved.example.test:8443/", JobLifetime: 24 * time.Hour, Timing: tt,
				Logger: e.logger, Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			w := e.leader(t)
			t0 := e.clock.Now()
			e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			e.passAt(t, d1, w, t0.Add(ms2(200)))
			e.emit(t, e.org, r, 2, "firing", t0.Add(ms2(1000)), time.Time{})
			e.passAt(t, d1, w, t0.Add(ms2(1200)))
			// The public URL changes (a restart with another server.public_url).
			e.emit(t, e.org, r, 1, "resolved", t0.Add(ms2(2000)), time.Time{})
			e.emit(t, e.org, r, 2, "resolved", t0.Add(ms2(2000)), time.Time{})
			e.passAt(t, d2, w, t0.Add(ms2(2200)))
			e.emit(t, e.org, r, 1, "firing", t0.Add(ms2(5000)), time.Time{})
			e.passAt(t, d2, w, t0.Add(ms2(5200)))
			js := e.jobs(t, e.org)
			if jobReasons(js) != "first,new_alerts,all_resolved,first" {
				t.Fatalf("jobs %s", jobReasons(js))
			}
			for i, j := range js[:3] {
				if j.Payload.Thread == "" || j.Payload.Thread != js[0].Payload.Thread || j.Payload.MsgDomain != "dash.example.test" {
					t.Errorf("job %d thread %q domain %q, want the first's thread and dash.example.test", i, j.Payload.Thread, j.Payload.MsgDomain)
				}
			}
			if js[3].Payload.Thread == js[0].Payload.Thread || js[3].Payload.MsgDomain != "moved.example.test" {
				t.Errorf("new lineage thread %q domain %q, want a new thread and moved.example.test", js[3].Payload.Thread, js[3].Payload.MsgDomain)
			}
			msgs := srv.WaitData(t, 4, 30*time.Second)
			hdr := func(m []byte, name string) string {
				for _, l := range strings.Split(string(m), "\r\n") {
					if l == "" {
						return ""
					}
					if strings.HasPrefix(l, name+": ") {
						return strings.TrimPrefix(l, name+": ")
					}
				}
				return ""
			}
			// The relay's arrival order is the jobs' (each was sent before the next pass).
			byID := map[string][]byte{}
			for _, m := range msgs {
				byID[hdr(m, "Message-ID")] = m
			}
			first := ""
			for _, m := range msgs {
				if hdr(m, "In-Reply-To") == "" && strings.HasSuffix(hdr(m, "Message-ID"), "@dash.example.test>") {
					first = hdr(m, "Message-ID")
				}
			}
			if first == "" {
				t.Fatalf("no first message of the lineage")
			}
			replies := 0
			for _, m := range msgs {
				irt := hdr(m, "In-Reply-To")
				if irt == "" {
					continue
				}
				replies++
				if irt != first || hdr(m, "References") != first || !strings.HasSuffix(hdr(m, "Message-ID"), "@dash.example.test>") {
					t.Errorf("a reply In-Reply-To %q References %q Message-ID %q, want the first's %q", irt, hdr(m, "References"), hdr(m, "Message-ID"), first)
				}
			}
			if replies != 2 {
				t.Errorf("%d replies, want 2", replies)
			}
			moved := 0
			for id, m := range byID {
				if strings.HasSuffix(id, "@moved.example.test>") {
					moved++
					if hdr(m, "In-Reply-To") != "" {
						t.Error("the new lineage's first message replies")
					}
				}
			}
			if moved != 1 {
				t.Errorf("%d messages under the new domain, want 1", moved)
			}
		})
	}
}

// TestReceiverRevisionScopes (N8): an @default group retires on the route revision (the default
// switched away from X: reset, then first to the new default) while an explicit X group is
// untouched; toggling X's integration bumps X's receiver revision and retires only the explicit
// group (reset, then first).
func TestReceiverRevisionScopes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			x := e.cp(t, e.org, "cp-x", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"routes":[{"name":"e","continue":true,"receiver":"cp-x"},{"name":"d"}]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			gx, gd := `r1|cp-x|{alertname="A"}`, `r1|@default|{alertname="A"}`
			byGroup := func() map[string]string {
				out := map[string]string{}
				rows, err := e.super.Rows(`SELECT n.group_key, string_agg(n.reason || '@' || p.uid, ',' ORDER BY n.window_start, n.reason <> 'reset', n.seq) FROM nflog n
					JOIN nflog_lineages l ON l.org_id = n.org_id AND l.id = n.lineage_id JOIN contact_points p ON p.org_id = l.org_id AND p.id = l.receiver
					WHERE n.org_id = $1 GROUP BY n.group_key`, e.org)
				if err != nil {
					t.Fatal(err)
				}
				for _, row := range rows {
					out[row[0]] = row[1]
				}
				return out
			}
			if g := byGroup(); g[gx] != "first@cp-x" || g[gd] != "first@cp-x" {
				t.Fatalf("first rows %v", g)
			}
			y := e.cp(t, e.org, "cp-y", false)
			e.setDefault(t, e.org, x, false)
			e.setDefault(t, e.org, y, true)
			e.passAt(t, d, w, t0.Add(5*time.Minute+10*time.Second))
			if g := byGroup(); g[gx] != "first@cp-x" || g[gd] != "first@cp-x,reset@cp-x,first@cp-y" {
				t.Fatalf("after the default switch %v", g)
			}
			e.setDisabled(t, e.org, x, true)
			e.setDisabled(t, e.org, x, false)
			e.passAt(t, d, w, t0.Add(10*time.Minute+10*time.Second))
			if g := byGroup(); g[gx] != "first@cp-x,reset@cp-x,first@cp-x" || g[gd] != "first@cp-x,reset@cp-x,first@cp-y" {
				t.Fatalf("after the integration toggle %v", g)
			}
		})
	}
}

// TestRoutedLineageMsgDomain (review r8 #23): a routed group's email thread is its lineage's, as on
// the interim route: after a policy is saved and switched, a takeover by a replica with another
// public URL sends the resolution replying to the first message, at the first message's domain.
func TestRoutedLineageMsgDomain(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{})
			e.cp(t, e.org, "mail", true, func(cp *notifytest.ContactPoint) {
				cp.Hook = notifytest.Hook{Kind: "email", Email: map[string]any{"host": "127.0.0.1", "port": int(srv.Port), "security": "none",
					"from": "alerts@example.test", "to": []any{"ops@example.test"}}}
			})
			r := e.ruleT(t, e.org, "a", "A")
			d1, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d1, w, e.org, `{"groupBy":["alertname"],"routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d1, w, t0, 0, 10*time.Second)
			e.emitL(t, e.org, r, 1, "resolved", t0.Add(20*time.Second), map[string]string{})
			// A takeover by a replica with another server.public_url.
			d2, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://moved.example.test:8443/", JobLifetime: 24 * time.Hour, Timing: tt,
				Logger: e.logger, Registerer: prometheus.NewRegistry()})
			if err != nil {
				t.Fatal(err)
			}
			w2 := e.leader(t)
			e.passTimes(t, d2, w2, t0, 20*time.Second, 5*time.Minute+10*time.Second)
			js := e.jobs(t, e.org)
			if jobReasons(js) != "first,all_resolved" {
				t.Fatalf("jobs %s", jobReasons(js))
			}
			for i, j := range js {
				if j.Payload.Thread == "" || j.Payload.Thread != js[0].Payload.Thread || j.Payload.MsgDomain != "dash.example.test" {
					t.Errorf("job %d thread %q domain %q, want the first's thread and dash.example.test", i, j.Payload.Thread, j.Payload.MsgDomain)
				}
			}
			msgs := srv.WaitData(t, 2, 30*time.Second)
			hdr := func(m []byte, name string) string {
				for _, l := range strings.Split(string(m), "\r\n") {
					if l == "" {
						return ""
					}
					if strings.HasPrefix(l, name+": ") {
						return strings.TrimPrefix(l, name+": ")
					}
				}
				return ""
			}
			var first, reply string
			for _, m := range msgs {
				if hdr(m, "In-Reply-To") == "" {
					first = hdr(m, "Message-ID")
				} else {
					reply = hdr(m, "In-Reply-To")
				}
			}
			if first == "" || !strings.HasSuffix(first, "@dash.example.test>") || reply != first {
				t.Errorf("first Message-ID %q, the resolution replies to %q; want it to reply to the first at dash.example.test", first, reply)
			}
		})
	}
}
