//go:build itest

package dispatch

import (
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The marks of silenced alerts (ADR-0098): which alert which silence muted from when to when, for people to see. No decision reads them.

// marked are the marks of the pods, "pod:state silence from-to" in seconds; one that is open has no end.
func (x *silEnv) marked(t *testing.T) string {
	t.Helper()
	rows, err := x.super.Rows(`SELECT right(encode(a.labels_hash, 'hex'), 1) || ':' || a.state || ' ' || s.uid,
			(extract(epoch FROM a.muted_from) * 1000)::bigint::text, coalesce((extract(epoch FROM a.muted_to) * 1000)::bigint::text, '')
		FROM silenced_alerts a JOIN silences s ON s.org_id = a.org_id AND s.id = a.silence_id
		WHERE a.org_id = $1 AND a.rule_id = $2 ORDER BY a.labels_hash, a.muted_from, s.uid, a.state`, uuid.UUID(x.org), x.pod)
	if err != nil {
		t.Fatal(err)
	}
	sec := func(ms string) string {
		if ms == "" {
			return ""
		}
		var n int64
		_, _ = fmt.Sscan(ms, &n)
		return fmt.Sprint(time.UnixMilli(n).Sub(x.t0).Seconds())
	}
	var out []string
	for _, r := range rows {
		out = append(out, r[0]+" "+sec(r[1])+"-"+sec(r[2]))
	}
	return strings.Join(out, ", ")
}

func (x *silEnv) wantMarks(t *testing.T, when, want string) {
	t.Helper()
	if got := x.marked(t); got != want {
		t.Errorf("%s the marks are\n%s, want\n%s", when, got, want)
	}
}

// windows saves a silence with several windows, in seconds.
func (x *silEnv) windows(t *testing.T, uid, scope string, spans ...[2]int) {
	t.Helper()
	x.silence(t, uid, scope, spans[0][0], spans[0][1])
	x.change(t, uid, func(*store.SilenceRow, []store.SilenceWindow, time.Time) ([]store.SilenceWindow, bool) {
		var ws []store.SilenceWindow
		for _, s := range spans {
			ws = append(ws, store.SilenceWindow{Start: x.at(s[0]), End: x.at(s[1])})
		}
		return ws, false
	})
}

// TestSilenceMarks: the marks begin and end with what they are about, whenever the leader comes to write them.
func TestSilenceMarks(t *testing.T) {
	for _, k := range []struct {
		name string
		run  func(t *testing.T, x *silEnv)
	}{
		{"the silence begins and ends", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 40)
			x.pass(t, 0, 5)
			x.wantMarks(t, "before it", "")
			x.pass(t, 12)
			x.wantMarks(t, "in it", "1:firing s 10-")
			if v := gaugeValue(t, x.reg, "dash_alerting_muted_alerts"); v != 1 {
				t.Errorf("dash_alerting_muted_alerts is %v, want 1", v)
			}
			if v := gaugeValue(t, x.reg, "dash_alerting_silences_active"); v != 1 {
				t.Errorf("dash_alerting_silences_active is %v, want 1", v)
			}
			x.pass(t, 90)
			x.wantMarks(t, "after it", "1:firing s 10-40")
			for _, g := range []string{"dash_alerting_muted_alerts", "dash_alerting_silences_active"} {
				if v := gaugeValue(t, x.reg, g); v != 0 {
					t.Errorf("%s is %v after the silence, want 0", g, v)
				}
			}
		}},
		{"the alert begins and ends in it", func(t *testing.T, x *silEnv) {
			x.silence(t, "s", podsScope, 10, 400)
			x.pass(t, 15)
			x.podIs(t, 1, "n1", "firing", 20)
			x.pass(t, 23)
			x.wantMarks(t, "while it fires", "1:firing s 20-")
			x.podIs(t, 1, "n1", "resolved", 30)
			x.pass(t, 36)
			x.wantMarks(t, "after it", "1:firing s 20-30")
		}},
		{"its state changes", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 400)
			x.pass(t, 12)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 22)
			x.podIs(t, 1, "n1", "error", 30)
			x.podIs(t, 1, "n1", "resolved", 40)
			x.pass(t, 45)
			x.wantMarks(t, "after three states, the last not seen while it lasted,", "1:firing s 10-20, 1:nodata s 20-30")
		}},
		{"it ends without a message", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 400)
			x.pass(t, 12)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.pass(t, 22)
			x.podEndsQuietly(t, 1, "n1", "nodata", "firing", 30)
			x.pass(t, 32)
			x.wantMarks(t, "firing again", "1:firing s 10-20, 1:nodata s 20-30, 1:firing s 30-")
			x.podEndsQuietly(t, 1, "n1", "firing", "normal", 40)
			x.pass(t, 42)
			x.wantMarks(t, "over", "1:firing s 10-20, 1:nodata s 20-30, 1:firing s 30-40")
		}},
		{"two silences", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.podIs(t, 2, "n2", "firing", 0)
			x.silence(t, "a", podScope(1), 10, 400)
			x.silence(t, "b", podsScope, 20, 400)
			x.pass(t, 12, 22)
			x.wantMarks(t, "in both", "1:firing a 10-, 1:firing b 20-, 2:firing b 20-")
			if v := gaugeValue(t, x.reg, "dash_alerting_muted_alerts"); v != 2 {
				t.Errorf("dash_alerting_muted_alerts is %v, want 2: an alert counts once", v)
			}
			x.clock.Set(x.at(30))
			x.end(t, "b")
			x.pass(t, 33)
			x.wantMarks(t, "after the end of one", "1:firing a 10-, 1:firing b 20-30, 2:firing b 20-30")
		}},
		{"its scope is narrowed and widened again", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.podIs(t, 2, "n2", "firing", 0)
			x.silence(t, "s", podsScope, 10, 400)
			x.pass(t, 12)
			x.clock.Set(x.at(20))
			x.rescope(t, "s", podScope(1))
			x.pass(t, 20)
			x.wantMarks(t, "narrowed", "1:firing s 10-, 2:firing s 10-20")
			x.clock.Set(x.at(30))
			x.rescope(t, "s", podsScope)
			x.pass(t, 31)
			x.wantMarks(t, "widened", "1:firing s 10-, 2:firing s 10-20, 2:firing s 30-")
		}},
		{"it is extended", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 40)
			x.pass(t, 12)
			x.clock.Set(x.at(20))
			x.extend(t, "s", 1)
			x.pass(t, 20, 50)
			x.wantMarks(t, "extended", "1:firing s 10-")
			x.pass(t, 110)
			x.wantMarks(t, "after it", "1:firing s 10-100")
		}},
		{"it comes back while nobody leads", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.windows(t, "s", podsScope, [2]int{10, 40}, [2]int{2000, 2100})
			x.pass(t, 12)
			x.takeOver(t)
			x.pass(t, 2010)
			x.wantMarks(t, "in the second time", "1:firing s 10-40, 1:firing s 2000-")
			x.takeOver(t)
			x.pass(t, 2020, 2200)
			x.wantMarks(t, "after it", "1:firing s 10-40, 1:firing s 2000-2100")
		}},
		{"the rule is deleted", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 4000)
			x.pass(t, 12)
			x.deleteRule(t, x.pod, x.at(20))
			x.pass(t, 60)
			x.wantMarks(t, "after it", "1:firing s 10-20")
		}},
		{"the rule tells nobody any more", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 4000)
			x.pass(t, 12)
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE alert_rule_versions SET spec = spec || '{\"notify\":false}' WHERE rule_id = $1", x.pod)
			x.pass(t, 60)
			x.wantMarks(t, "after it", "1:firing s 10-60")
		}},
		{"the rule comes to a folder that is silenced", func(t *testing.T, x *silEnv) {
			storetest.Exec(t, x.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'shop', 'Shop', '/shop')", uuid.UUID(x.org))
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", `{"folders":["shop"]}`, 10, 4000)
			x.pass(t, 12)
			x.wantMarks(t, "elsewhere", "")
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE alert_rules SET folder_id = (SELECT id FROM folders WHERE org_id = $1 AND uid = 'shop') WHERE id = $2", uuid.UUID(x.org), x.pod)
			x.pass(t, 50)
			x.wantMarks(t, "in it, from when that was seen and not before,", "1:firing s 50-")
		}},
		{"it can't be read", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 4000)
			storetest.Exec(t, x.tdb.SuperURL, `UPDATE silences SET scope = '{"moonPhase":["full"]}'`)
			x.pass(t, 12, 60)
			x.wantMarks(t, "since it mutes nothing", "")
		}},
		{"the rule is paused in it", func(t *testing.T, x *silEnv) {
			x.podIs(t, 1, "n1", "firing", 0)
			x.silence(t, "s", podsScope, 10, 200)
			x.pass(t, 12)
			x.pauseAt(t, x.pod, x.at(20))
			x.podIs(t, 1, "n1", "paused", 20)
			x.pass(t, 22, 80)
			x.wantMarks(t, "in the pause", "1:firing s 10-")
			x.pass(t, 210)
			x.wantMarks(t, "after the silence", "1:firing s 10-200")
		}},
	} {
		t.Run(k.name, func(t *testing.T) {
			bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
				k.run(t, newSilEnv(t, c, silOptions{interim: interim}))
			})
		})
	}
}

// TestSilenceMarksFailing: while the marks can't be written every message goes as without the fault, and once they can they have the times
// of what they are about, not that of the writing, also when the alert ended meanwhile and nothing is left of it.
func TestSilenceMarksFailing(t *testing.T) {
	bothPaths(t, func(t *testing.T, c storetest.Cluster, interim bool) {
		x := newSilEnv(t, c, silOptions{interim: interim})
		x.told(t)
		x.silence(t, "s", podScope(1), 10, 130)
		x.pass(t, 12)
		x.wantMarks(t, "before the fault", "1:firing s 10-")
		x.d.withHook(func(_ context.Context, p hookPoint, _ string) error {
			if p == hookMarksBeforeCommit {
				return errCrash
			}
			return nil
		})
		x.podIs(t, 2, "n2", "firing", 20)
		x.pass(t, 22, 61, 132, 133)
		x.heard(t, "with the fault", "trigger,trigger,trigger", first1, "new_alerts[shop-2:firing|]", "unmuted[shop-1:firing shop-2:firing|]")
		x.wantMarks(t, "with the fault", "1:firing s 10-")
		if v := counter(t, x.reg, "dash_alerting_silence_marks_failed_total"); v < 1 || v > 4 {
			t.Errorf("dash_alerting_silence_marks_failed_total is %v, want 1 to 4", v)
		}
		if v := counter(t, x.reg, "dash_alerting_unmuted_total"); v != 1 {
			t.Errorf("dash_alerting_unmuted_total is %v, want 1", v)
		}
		x.d.withHook(nil)
		x.pass(t, 170)
		x.wantMarks(t, "after it", "1:firing s 10-130")

		// The alert ends and is forgotten while the marks can't be written: the history has when.
		x.silence(t, "u", podScope(1), 180, 4000)
		x.pass(t, 182)
		x.d.withHook(func(_ context.Context, p hookPoint, _ string) error {
			if p == hookMarksBeforeCommit {
				return errCrash
			}
			return nil
		})
		x.podIs(t, 1, "n1", "resolved", 190)
		storetest.Exec(t, x.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
				to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
			VALUES ($1, 13, $3, gen_random_uuid(), $2, 1, $4, 'state', 'firing', 'resolved', $3, 0, 0, 'SEV2', gen_random_uuid(), '{}', 1, 'ok')`,
			uuid.UUID(x.org), x.pod, x.at(190), lhBytes(1))
		x.pass(t, 192, 241, 301, 361, 421)
		x.d.withHook(nil)
		x.pass(t, 500)
		x.wantMarks(t, "after the end", "1:firing s 10-130, 1:firing u 180-190")
	})
}

// TestSilenceMovedAtDeadline: an alert that began in the silence, and whose first deadline in it is decided in the pass that takes in its
// move to another group, is told there at the end of the silence, not at that group's regular deadline.
func TestSilenceMovedAtDeadline(t *testing.T) {
	for _, k := range []struct {
		name   string
		states []string
		tree   string
		want   string
	}{
		{"by its state", []string{"nodata"}, silTree(longTiming, byState, ""), "second new_alerts[shop-2:nodata shop-3:nodata|]"},
		{"after another change", []string{"error", "nodata"}, silTree(longTiming, byState, ""), "second new_alerts[shop-2:nodata shop-3:nodata|]"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(k.name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				x := moved(t, c, moveCase{tree: k.tree})
				x.silence(t, "s", podScope(3), moveFrom, moveUntil)
				x.podIs(t, 3, "n3", "firing", moveFrom+50)
				x.pass(t, moveFrom+52)
				for i, to := range k.states { // taken in with the deadline at moveFirst
					x.podIs(t, 3, "n3", to, moveFirst+2+i)
				}
				x.pass(t, moveFirst+5, moveFirst+6)
				x.wants(t, nil)
				x.takeOver(t)
				for s := range 5 {
					x.pass(t, moveUntil+2+s)
				}
				x.wants(t, []string{k.want})
			})
		}
	}
}

// TestSilenceMovedAlreadyTold: the same, when the silence covers only the state that the alert had, and the group where it is told it before
// the deadline of the first one could be decided: nobody is told twice.
func TestSilenceMovedAlreadyTold(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := moved(t, c, moveCase{tree: silTree(longTiming, byState, "")})
			x.silence(t, "s", `{"conditions":[{"label":"pod","op":"is","values":["shop-3"]},{"label":"pulsus_state","op":"is","values":["firing"]}]}`, moveFrom, 40*hour)
			x.podIs(t, 3, "n3", "firing", moveFrom+50)
			x.pass(t, moveFrom+52)
			first := x.q("SELECT group_key FROM notify_groups WHERE org_id = $1 AND next_flush_at = $2", uuid.UUID(x.org), x.at(moveFirst))
			x.podIs(t, 3, "n3", "nodata", moveFirst+2)
			x.d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				if p == hookFlushBeforeSnapshot && reason == first {
					return errCrash
				}
				return nil
			})
			x.pass(t, moveFirst+5, 13*hour+2)
			told := []string{"second new_alerts[shop-2:nodata shop-3:nodata|]"}
			x.wants(t, told)
			x.d.withHook(nil)
			x.pass(t, 13*hour+3, 13*hour+4, 13*hour+5, 13*hour+10)
			x.wants(t, told)
		})
	}
}

// TestSilencePrune: what is older than the organisation's alert history goes, whatever its number, and nothing that is still needed.
func TestSilencePrune(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c, func(o *envOptions) { o.noWorker = true })
			d, _ := e.dispatcher(t, DefaultTiming)
			d.pruneBatch = 2
			other := e.newOrg(t, "other")
			const month = 30 * 24 * time.Hour
			now := time.Now()
			ago := func(months float64) time.Time { return now.Add(-time.Duration(months * float64(month))) }
			add := func(org core.OrgID, uid string, wake bool, ends ...float64) {
				t.Helper()
				id := uuid.New()
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO silences (org_id, id, uid, scope, schedule, reason, last_end, created_at, created_by_kind, updated_at, updated_by_kind, wake_pending)
					VALUES ($1, $2, $3, '{"everything":true}', '{"minutes":1}', 'old work', $4, $5, 'local', $5, 'local', $6)`, uuid.UUID(org), id, uid, ago(ends[len(ends)-1]), ago(ends[0]+0.1), wake)
				for _, end := range ends {
					storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO silence_windows (org_id, silence_id, starts_at, ends_at) VALUES ($1, $2, $3, $4)", uuid.UUID(org), id, ago(end+0.1), ago(end))
				}
			}
			mark := func(uid string, from, to float64) {
				t.Helper()
				var end *time.Time
				if to >= 0 {
					v := ago(to)
					end = &v
				}
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO silenced_alerts (org_id, rule_id, labels_hash, starts_at, state, silence_id, muted_from, muted_to)
					SELECT org_id, gen_random_uuid(), '\x0000000000000001', $2, 'firing', id, $2, $3 FROM silences WHERE uid = $1 AND org_id = $4`, uid, ago(from), end, uuid.UUID(e.org))
			}
			for i := range 5 {
				uid := fmt.Sprintf("over-%d", i)
				add(e.org, uid, false, 20, 15)
				mark(uid, 20.1, 20)
				mark(uid, 15.1, 15)
				mark(uid, 15.05, 15)
			}
			add(e.org, "repeats", false, 20, 15, 2, -3) // the last end is ahead
			mark("repeats", 20.1, 20)
			mark("repeats", 2.1, 2)
			add(e.org, "open", false, 15)
			mark("open", 15.1, -1)
			add(e.org, "late", false, 15)
			mark("late", 15.1, 2)
			add(e.org, "recent", false, 12)
			mark("recent", 12.1, 12)
			add(e.org, "waking", true, 15)
			add(other, "over-0", false, 15)

			if err := pruneOrg(t, d); err != nil {
				t.Fatal(err)
			}
			state := func(org core.OrgID) string {
				return e.q(`SELECT coalesce(string_agg(s.uid || ' ' || (SELECT count(*) FROM silence_windows w WHERE w.org_id = s.org_id AND w.silence_id = s.id) || ' ' ||
					(SELECT count(*) FROM silenced_alerts a WHERE a.org_id = s.org_id AND a.silence_id = s.id), ', ' ORDER BY s.uid), '') FROM silences s WHERE s.org_id = $1`, uuid.UUID(org))
			}
			if got, want := state(e.org), "late 1 1, open 1 1, recent 1 1, repeats 4 1, waking 1 0"; got != want {
				t.Errorf("after the prune (silence, windows, marks): %s, want %s", got, want)
			}
			if got := state(other); got != "" {
				t.Errorf("the other organisation keeps %s", got)
			}
			if err := pruneOrg(t, d); err != nil {
				t.Fatal(err)
			}
			if got := state(e.org); !strings.HasPrefix(got, "late 1 1, open 1 1") {
				t.Errorf("a second prune leaves %s", got)
			}
		})
	}
}

func pruneOrg(t *testing.T, d *Dispatcher) error {
	t.Helper()
	_, err := d.Prune(itestCtx(t), time.Now())
	return err
}

// TestSilenceMarksBench (bench:silence-marks): 10,000 alerts of 2,000 rules and 200 active silences of every kind. What the marks cost a pass in which events came and nothing
// has to be written (150 ms), and how long it takes until an "everything" and its end are written. Runs only with DASH_BENCH=1.
func TestSilenceMarksBench(t *testing.T) {
	if os.Getenv("DASH_BENCH") != "1" {
		t.Skip("bench:silence-marks runs with DASH_BENCH=1")
	}
	const rules, alerts, silences = 2000, 5, 200
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := newSilEnv(t, c, silOptions{env: []func(*envOptions){func(o *envOptions) { o.noWorker = true }}})
			for i := range rules {
				r := x.ruleT(t, x.org, fmt.Sprintf("bench-%04d", i), fmt.Sprintf("Bench%04d", i))
				for n := range byte(alerts) {
					x.emitL(t, x.org, r, n+1, "firing", x.at(0), map[string]string{"app": fmt.Sprintf("app-%04d", i), "node": fmt.Sprintf("n%d", n), "zone": "a"})
				}
			}
			for x.n(t, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", uuid.UUID(x.org)) > 0 {
				x.pass(t, 0)
			}
			for i := range silences {
				scope := []string{fmt.Sprintf(`{"rules":["bench-%04d"]}`, i), fmt.Sprintf(`{"folders":["f-%d"]}`, i), fmt.Sprintf(`{"boards":["b-%d"]}`, i),
					fmt.Sprintf(`{"conditions":[{"label":"zone","op":"isNot","values":["a"]},{"label":"node","op":"startsWith","values":["x%d"]}]}`, i)}[i%4]
				x.silence(t, fmt.Sprintf("s-%d", i), scope, 0, 100000)
			}
			mark := func(s int) time.Duration {
				t.Helper()
				x.clock.Set(x.at(s))
				if o := x.d.marks[x.org]; o != nil {
					o.folded = true
				}
				start := time.Now()
				if err := x.d.markSilenced(itestCtx(t), x.w, []core.OrgID{x.org}); err != nil {
					t.Fatal(err)
				}
				return time.Since(start)
			}
			mark(10)
			var took []time.Duration
			for i := range 40 {
				took = append(took, mark(20+i))
			}
			slices.Sort(took)
			t.Logf("bench:silence-marks: 10,000 alerts and 200 silences, nothing to write: p50 %v, p95 %v, max %v", took[20], took[38], took[39])
			if took[20] > 150*time.Millisecond {
				t.Errorf("bench:silence-marks MISS: %v at the median > 150ms", took[20])
			}
			x.silence(t, "all", `{"everything":true}`, 100, 200)
			t.Logf("bench:silence-marks: everything is silenced: %v; it ends: %v", mark(101), mark(201))
			ended := func() int {
				return x.n(t, "SELECT count(*) FROM silenced_alerts WHERE org_id = $1 AND muted_to = $2", uuid.UUID(x.org), x.at(200))
			}
			if n := ended(); n != rules*alerts {
				t.Errorf("%d marks ended with it, want %d", n, rules*alerts)
			}
			// The same within the share of a usual pass: what there is no time for follows in the next ones, which is no failure.
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE silenced_alerts SET muted_to = NULL WHERE muted_to = $1", x.at(200))
			x.d.o.Budget = defaultBudget
			passes := 0
			for ; ended() < rules*alerts && passes < 50; passes++ {
				mark(240 + passes/2)
			}
			t.Logf("bench:silence-marks: its end within a usual budget: %d passes", passes)
			if n := counter(t, x.reg, "dash_alerting_silence_marks_failed_total"); passes >= 50 {
				t.Errorf("bench:silence-marks MISS: %d passes, %v failures", passes, n)
			}
		})
	}
}
