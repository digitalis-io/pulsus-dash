//go:build itest

package dispatch

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The cutover itests (#575 §4.1, §4.4): the dispatcher assigns the boundary B of a saved policy,
// finishes the pre-B work under the routed version and switches in one fenced transaction.

// TestSaveHeldOpen (N1): a save held open across three passes changes nothing (the passes route
// under v); after its commit the next pass picks B after the commit: the events up to E_B are
// placed under v, then the switch moves them, and later ones go under P.
func TestSaveHeldOpen(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","groupInterval":"10s","routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			inTx, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			e.hookMu.Lock()
			e.saveHook = func(context.Context) error {
				once.Do(func() { close(inTx) })
				<-release
				return nil
			}
			e.hookMu.Unlock()
			saved := make(chan error, 1)
			go func() {
				_, err := e.pol.Save(itestCtx(t), rcOf(e.org), 1, []byte(`{"receiver":"cp-r2","groupInterval":"10s","routes":[]}`))
				saved <- err
			}()
			<-inTx
			e.emitL(t, e.org, r, 2, "firing", t0.Add(20*time.Second), map[string]string{})
			e.passAt(t, d, w, t0.Add(20*time.Second))
			e.passAt(t, d, w, t0.Add(30*time.Second))
			e.emitL(t, e.org, r, 3, "firing", t0.Add(40*time.Second), map[string]string{})
			e.passAt(t, d, w, t0.Add(40*time.Second))
			if e.routedVersion(e.org) != 1 {
				t.Fatal("switched while the save was open")
			}
			before := summary(e.sent(t, e.org))
			want := fmt.Sprintf("first@cp-r1[%s|] new_alerts@cp-r1[%s|] new_alerts@cp-r1[%s|]", fp(r, 1),
				strings.Join(sorted(fp(r, 1), fp(r, 2)), ","), strings.Join(sorted(fp(r, 1), fp(r, 2), fp(r, 3)), ","))
			if before != want {
				t.Fatalf("while the save was open: %s, want %s", before, want)
			}
			close(release)
			if err := <-saved; err != nil {
				t.Fatalf("save: %v", err)
			}
			commit := t0.Add(45 * time.Second)
			e.emitL(t, e.org, r, 4, "firing", commit, map[string]string{})
			e.passAt(t, d, w, commit)
			if e.routedVersion(e.org) != 2 {
				t.Fatal("not switched after the commit")
			}
			if sw := e.q(`SELECT (switched_at >= $2)::text FROM dispatch_state WHERE org_id = $1`, e.org, commit); sw != "true" {
				t.Errorf("B is before the commit")
			}
			e.emitL(t, e.org, r, 5, "firing", t0.Add(50*time.Second), map[string]string{})
			e.passTimes(t, d, w, t0, 50*time.Second, 55*time.Second, 70*time.Second)
			js := e.sent(t, e.org)
			if got := summary(to(js, "cp-r1")); got != before {
				t.Errorf("R1 after the switch: %s, want nothing new", got)
			}
			r2 := to(js, "cp-r2")
			if len(r2) != 1 || r2[0].N.Reason != "first" || len(r2[0].N.Firing) != 5 {
				t.Errorf("R2 %s, want first with the five alerts", summary(r2))
			}
		})
	}
}

// TestBoundaryBothSides (R1-2): after a takeover with a group overdue at W1 and events pending on
// both sides of where B falls, ingest stops at E_B, W1 is decided under v with its cutoff at most
// E_B (an event after E_B never holds it), the switch commits, and the later events and deadlines
// go under P.
func TestBoundaryBothSides(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.emitL(t, e.org, r, 2, "firing", f.Add(time.Minute), map[string]string{}) // pending across the outage
			e.put(t, e.org, `{"receiver":"cp-r2","routes":[]}`)
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			b := f.Add(10 * time.Minute)
			emitted := false
			d2.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookCutAssigned && !emitted {
					emitted = true
					e.emitL(t, e.org, r, 3, "firing", b, map[string]string{}) // after E_B
				}
				return nil
			})
			e.passAt(t, d2, w2, b)
			if !emitted || e.routedVersion(e.org) != 2 {
				t.Fatalf("cut assigned %v, routed %d", emitted, e.routedVersion(e.org))
			}
			js := e.sent(t, e.org)
			want := fmt.Sprintf("first@cp-r1[%s|] new_alerts@cp-r1[%s|]", fp(r, 1), strings.Join(sorted(fp(r, 1), fp(r, 2)), ","))
			if got := summary(js); got != want {
				t.Fatalf("after the takeover pass: %s, want %s", got, want)
			}
			e.passTimes(t, d2, w2, b, 10*time.Second, 5*time.Minute)
			js = e.sent(t, e.org)
			if got := summary(to(js, "cp-r1")); got != want {
				t.Errorf("R1 %s, want nothing after the switch", got)
			}
			if r2 := to(js, "cp-r2"); len(r2) != 1 || r2[0].N.Reason != "first" || len(r2[0].N.Firing) != 3 {
				t.Errorf("R2 %s, want first with three alerts", summary(r2))
			}
		})
	}
}

// TestTakeoverMoveInOutbox (N3): an event re-opening A, pending at a takeover, is folded under v:
// A's new episode goes to R1 and is decided there at W < B; the switch withdraws it from R1 (no
// resolved to R1) and R2 gets first.
func TestTakeoverMoveInOutbox(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.emitL(t, e.org, r, 1, "resolved", f.Add(time.Minute), map[string]string{})
			e.emitL(t, e.org, r, 1, "firing", f.Add(2*time.Minute), map[string]string{})
			e.put(t, e.org, `{"receiver":"cp-r2","routes":[]}`)
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passTimes(t, d2, w2, f, 7*time.Minute, 7*time.Minute+10*time.Second, 10*time.Minute, 15*time.Minute)
			js := e.sent(t, e.org)
			a := fp(r, 1)
			if got, want := summary(to(js, "cp-r1")), fmt.Sprintf("first@cp-r1[%s|] new_alerts@cp-r1[%s|%s]", a, a, a); got != want {
				t.Errorf("R1 %s, want %s", got, want)
			}
			if r2 := to(js, "cp-r2"); len(r2) != 1 || r2[0].N.Reason != "first" {
				t.Errorf("R2 %s, want first", summary(r2))
			}
		})
	}
}

// TestCutoverStallDeferred (R4-1): a pre-B group that fails every flush does not block the others:
// the leader drops B, counts the deferral and runs the old version's pass, so a healthy group's new
// firing and resolution are delivered under v; the switch commits once the failing group clears.
func TestCutoverStallDeferred(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","groupBy":["team"],"groupInterval":"10s","routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "g1"})
			e.emitL(t, e.org, r, 2, "firing", t0, map[string]string{"team": "g2"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.put(t, e.org, `{"receiver":"cp-r2","groupBy":["team"],"groupInterval":"10s","routes":[]}`)
			var mu sync.Mutex
			failing := true
			d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				mu.Lock()
				defer mu.Unlock()
				if p == hookFlushBeforeSnapshot && failing && reason == `r1|cp-r1|{team="g1"}` {
					return errCrash
				}
				return nil
			})
			e.passAt(t, d, w, t0.Add(25*time.Second))
			e.emitL(t, e.org, r, 3, "firing", t0.Add(26*time.Second), map[string]string{"team": "g2"})
			e.passAt(t, d, w, t0.Add(31*time.Second))
			e.emitL(t, e.org, r, 3, "resolved", t0.Add(35*time.Second), map[string]string{"team": "g2"})
			e.passAt(t, d, w, t0.Add(41*time.Second))
			if e.routedVersion(e.org) != 1 {
				t.Fatal("switched while a pre-B group failed")
			}
			if n := counter(t, reg, "dash_alerting_policy_cutover_deferred_total"); n < 1 {
				t.Errorf("deferred %v, want > 0", n)
			}
			g2 := `r1|cp-r1|{team="g2"}`
			var healthy []string
			for _, j := range to(e.sent(t, e.org), "cp-r1") {
				if j.N.GroupKey == g2 {
					healthy = append(healthy, j.N.Reason)
				}
			}
			if strings.Join(healthy, ",") != "first,new_alerts,some_resolved" {
				t.Errorf("the healthy group got %v under v, want first,new_alerts,some_resolved", healthy)
			}
			mu.Lock()
			failing = false
			mu.Unlock()
			e.passAt(t, d, w, t0.Add(51*time.Second))
			e.passAt(t, d, w, t0.Add(52*time.Second))
			if e.routedVersion(e.org) != 2 {
				t.Errorf("not switched once the failing group cleared")
			}
		})
	}
}

// TestPruneUsesMaxRepeat (§4.4): the retention cut of a routed organisation is now − (the longest
// repeat of its routed version, at least 4 h, + 24 h): a dead lineage 2.5 days old is kept with a
// repeat of 2 d, and pruned in an organisation at version 0 (cut 28 h).
func TestPruneUsesMaxRepeat(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			e.cp(t, e.orgP, "cp-p", true)
			r := e.ruleT(t, e.org, "a", "A")
			p := e.ruleT(t, e.orgP, "p", "P")
			d, _ := e.dispatcher(t, Timing{GroupWait: 200 * time.Millisecond, GroupInterval: time.Minute, RepeatInterval: time.Hour})
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"repeatInterval":"2d","routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.emit(t, e.orgP, p, 1, "firing", t0, time.Time{})
			e.passTimes(t, d, w, t0, 0, 200*time.Millisecond, 10*time.Second)
			e.emitL(t, e.org, r, 1, "resolved", t0.Add(time.Minute), map[string]string{})
			e.emit(t, e.orgP, p, 1, "resolved", t0.Add(time.Minute), time.Time{})
			e.passTimes(t, d, w, t0, time.Minute, 2*time.Minute, 6*time.Minute)
			lineages := func(org core.OrgID) int {
				return e.n(t, "SELECT count(*) FROM nflog_lineages WHERE org_id = $1", uuid.UUID(org))
			}
			if lineages(e.org) != 1 || lineages(e.orgP) != 1 {
				t.Fatalf("lineages %d/%d before the prune", lineages(e.org), lineages(e.orgP))
			}
			if _, err := d.Prune(itestCtx(t), t0.Add(60*time.Hour)); err != nil {
				t.Fatal(err)
			}
			if lineages(e.org) != 1 {
				t.Errorf("the routed organisation's lineage was pruned (cut 3 d)")
			}
			if lineages(e.orgP) != 0 {
				t.Errorf("the version-0 organisation's lineage was kept (cut 28 h)")
			}
		})
	}
}

// cutTrees are the policy versions TestCutoverLeaderKilled moves between.
var cutTrees = []string{
	`{"groupBy":["team"],"routes":[{"name":"x","matchers":[{"name":"team","op":"=","value":"x"}],"receiver":"cp-a"},{"name":"y","receiver":"cp-b"}]}`,
	`{"groupBy":["team"],"routes":[{"name":"x","matchers":[{"name":"team","op":"=","value":"x"}],"receiver":"cp-b","continue":true},{"name":"all","receiver":"cp-c","groupWait":"30s"}]}`,
	`{"groupBy":["alertname"],"routes":[{"name":"x","matchers":[{"name":"team","op":"=~","value":"x|y"}],"receiver":"cp-a","groupInterval":"2m"}]}`,
	`{"receiver":"cp-c","groupBy":["..."],"routes":[]}`,
}

// killRun is one run of the scenario: the decisions per (receiver, group key), the jobs and the
// receiver's replay.
type killRun struct {
	decisions map[string][]string
	jobs      []sentJob
	e         *henv
	kills     map[hookPoint]int // the kills at each hook point
	lost      int               // the lost replies
}

func runKillScenario(t *testing.T, c storetest.Cluster, kill bool) killRun {
	e := newEnv(t, c)
	for _, uid := range []string{"cp-a", "cp-b", "cp-c"} {
		e.cp(t, e.org, uid, false)
	}
	e.cp(t, e.org, "cp-d", true)
	rules := []uuid.UUID{e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")}
	newLeader := func() (*Dispatcher, *twriter) {
		d, err := New(Options{DB: e.db, Clock: e.clock.Now, PublicURL: "https://dash.example.test", Timing: tt, Budget: 60 * time.Second,
			Logger: e.logger})
		if err != nil {
			t.Fatal(err)
		}
		return d, e.leader(t)
	}
	d, w := newLeader()
	scen := rand.New(rand.NewPCG(575, 1))              //nolint:gosec // a reproducible scenario, not a secret
	killRand := rand.New(rand.NewPCG(575, 2))          //nolint:gosec // reproducible kills, not a secret
	t0 := time.Date(2026, 12, 4, 6, 0, 0, 0, time.UTC) // both runs share the clock
	e.clock.Set(t0)
	e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
	firing := map[byte]bool{}
	series := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	now := t0
	kills, lost := map[hookPoint]int{}, 0
	// pass runs passes at now until one completes, killing the leader at the hook points in the kill
	// run (a killed pass is retried at the same clock by a new leader), then one more pass.
	pass := func() {
		for {
			ctx, cancel := context.WithCancel(itestCtx(t))
			crashed := false
			if kill {
				d.withHook(func(_ context.Context, p hookPoint, _ string) error {
					if (p == hookSwitchBeforeCommit || p == hookSwitchCommitted || p == hookFlushAfterNflog) && killRand.IntN(5) == 0 {
						crashed = true
						kills[p]++
						cancel()
						return errCrash
					}
					return nil
				})
				w.mu.Lock()
				w.twice = killRand.IntN(6) == 0 // a lost reply: the work is retried in a second transaction
				if w.twice {
					lost++
				}
				w.mu.Unlock()
			}
			e.clock.Set(now)
			err := d.work(ctx, w)
			cancel()
			if !crashed {
				if err != nil {
					t.Fatalf("pass: %v", err)
				}
				break
			}
			d, w = newLeader()
		}
		if kill {
			d.withHook(nil)
			w.mu.Lock()
			w.twice = false
			w.mu.Unlock()
		}
		e.clock.Set(now)
		e.pass(t, d, w)
	}
	for range 200 {
		switch x := scen.IntN(100); {
		case x < 40:
			lh := series[scen.IntN(len(series))]
			team := []string{"x", "y", "z"}[scen.IntN(3)]
			e.emitL(t, e.org, rules[int(lh)%2], lh, "firing", now, map[string]string{"team": team})
			firing[lh] = true
		case x < 65:
			lh := series[scen.IntN(len(series))]
			if firing[lh] {
				e.emitL(t, e.org, rules[int(lh)%2], lh, "resolved", now, map[string]string{})
				delete(firing, lh)
			}
		case x < 80:
			e.put(t, e.org, cutTrees[scen.IntN(len(cutTrees))])
		}
		now = now.Add(time.Duration(1+scen.IntN(40)) * time.Second)
		pass()
	}
	for range 12 {
		now = now.Add(time.Minute)
		pass()
	}
	rows, err := e.super.Rows(`SELECT p.uid || ' ' || n.group_key, n.reason, n.firing::text, n.resolved::text,
		to_char(n.window_start AT TIME ZONE 'UTC', 'HH24:MI:SS.MS') FROM nflog n JOIN nflog_lineages l ON l.org_id = n.org_id AND l.id = n.lineage_id
		JOIN contact_points p ON p.org_id = l.org_id AND p.id = l.receiver WHERE n.org_id = $1 ORDER BY n.window_start, n.group_key, n.seq`, e.org)
	if err != nil {
		t.Fatal(err)
	}
	out := killRun{decisions: map[string][]string{}, jobs: e.sent(t, e.org), e: e, kills: kills, lost: lost}
	// The rules' ids differ between the runs: name them by title.
	norm := strings.NewReplacer(hex.EncodeToString(rules[0][:]), "A", hex.EncodeToString(rules[1][:]), "B")
	members := func(raw string) string {
		var ms []sent
		_ = json.Unmarshal([]byte(raw), &ms)
		out := make([]string, 0, len(ms))
		for _, m := range ms {
			out = append(out, fmt.Sprintf("%s/%s/%d", norm.Replace(m.K), m.S, m.T))
		}
		sort.Strings(out)
		return strings.Join(out, ",")
	}
	for _, r := range rows {
		out.decisions[r[0]] = append(out.decisions[r[0]], r[1]+" ["+members(r[2])+"] ["+members(r[3])+"] "+r[4])
	}
	return out
}

// TestCutoverLeaderKilled (itest:alert-ha-failover, T16-013, ENT-029): 200 random firings,
// resolutions and policy edits, with the leader killed at random before and after the switch's
// commit and after a flush's nflog row, and lost commit replies: per group, the decisions equal
// those of the same scenario without kills; every decision's job reaches each integration once;
// at the fake receiver each resolution closes an open firing, and every active member is firing at
// the receiver of its group (R4-4).
func TestCutoverLeaderKilled(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ref := runKillScenario(t, c, false)
			got := runKillScenario(t, c, true)
			for _, p := range []hookPoint{hookSwitchBeforeCommit, hookSwitchCommitted, hookFlushAfterNflog} {
				if got.kills[p] == 0 {
					t.Errorf("no kill at hook point %d", p)
				}
			}
			if got.lost == 0 {
				t.Error("no lost reply")
			}
			t.Logf("kills %v, lost replies %d", got.kills, got.lost)
			keys := map[string]bool{}
			for k := range ref.decisions {
				keys[k] = true
			}
			for k := range got.decisions {
				keys[k] = true
			}
			sorted := make([]string, 0, len(keys))
			for k := range keys {
				sorted = append(sorted, k)
			}
			sort.Strings(sorted)
			for _, k := range sorted {
				if a, b := strings.Join(ref.decisions[k], "\n"), strings.Join(got.decisions[k], "\n"); a != b {
					t.Errorf("group %s:\nwithout kills:\n%s\nwith kills:\n%s", k, a, b)
				}
			}
			e := got.e
			if n := e.n(t, "SELECT count(*) - count(DISTINCT idem_key) FROM delivery_jobs WHERE org_id = $1", e.org); n != 0 {
				t.Errorf("%d duplicate job keys", n)
			}
			if a, b := e.n(t, "SELECT coalesce(sum(jobs), 0) FROM nflog WHERE org_id = $1", e.org),
				e.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND kind = 'notification'", e.org); a != b {
				t.Errorf("nflog counts %d jobs, %d enqueued", a, b)
			}
			s := replay(got.jobs)
			if len(s.unmatched) != 0 {
				t.Errorf("resolutions without an open firing: %v", s.unmatched)
			}
			rows, err := e.super.Rows(`SELECT p.uid, g.group_key, encode(a.alert_key, 'hex') FROM notify_alerts a
				JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
				JOIN contact_points p ON p.org_id = g.org_id AND p.id = g.receiver WHERE a.org_id = $1 AND a.ends_at IS NULL`, e.org)
			if err != nil {
				t.Fatal(err)
			}
			for _, r := range rows {
				var rule uuid.UUID
				copy(rule[:], hexBytes(t, r[2])[:16])
				k := fireKey{r[0], r[1], fp(rule, hexBytes(t, r[2])[23])}
				if !s.open[k] {
					t.Errorf("active member %v is not firing at its receiver", k)
				}
			}
		})
	}
}

func hexBytes(t *testing.T, s string) []byte {
	t.Helper()
	out := make([]byte, len(s)/2)
	if _, err := fmt.Sscanf(s, "%x", &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// TestSwitchFailureRetried (review r1 #1): a switch that keeps failing is handled as the stall:
// B, E_B and the target are dropped and counted, the normal pass runs under the routed version (a
// healthy group's new firing and resolution are delivered), and the switch commits once the
// failure clears.
func TestSwitchFailureRetried(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","groupBy":["team"],"groupInterval":"10s","routes":[]}`)
			g := map[string]string{"team": "g"}
			e.emitL(t, e.org, r, 1, "firing", t0, g)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.put(t, e.org, `{"receiver":"cp-r2","groupBy":["team"],"groupInterval":"10s","routes":[]}`)
			var mu sync.Mutex
			failing := true
			d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				mu.Lock()
				defer mu.Unlock()
				if p == hookSwitchBeforeCommit && failing {
					return errCrash
				}
				return nil
			})
			e.passAt(t, d, w, t0.Add(15*time.Second))
			e.emitL(t, e.org, r, 2, "firing", t0.Add(16*time.Second), g)
			e.passAt(t, d, w, t0.Add(21*time.Second))
			e.emitL(t, e.org, r, 2, "resolved", t0.Add(25*time.Second), g)
			e.passAt(t, d, w, t0.Add(31*time.Second))
			if e.routedVersion(e.org) != 1 {
				t.Fatal("switched while the switch failed")
			}
			if n := counter(t, reg, "dash_alerting_policy_cutover_deferred_total"); n < 3 {
				t.Errorf("deferred %v, want one per failed switch (3)", n)
			}
			if got := jobReasonsOf(to(e.sent(t, e.org), "cp-r1")); got != "first,new_alerts,some_resolved" {
				t.Errorf("R1 got %s under the routed version, want first,new_alerts,some_resolved", got)
			}
			mu.Lock()
			failing = false
			mu.Unlock()
			e.passAt(t, d, w, t0.Add(35*time.Second))
			if e.routedVersion(e.org) != 2 {
				t.Errorf("not switched once the failure cleared")
			}
		})
	}
}

func jobReasonsOf(js []sentJob) string {
	out := make([]string, 0, len(js))
	for _, j := range js {
		out = append(out, j.N.Reason)
	}
	return strings.Join(out, ",")
}

// TestPolicyDiscoveryUnderLoad (review r1 #2): each organisation's policy state is read in its own
// ingest turn, so a slow read (here 40 ms per organisation, 240 ms over six against a 100 ms ingest
// allowance) delays only the organisations after it in that pass: over consecutive passes a queued
// firing is still ingested and delivered.
func TestPolicyDiscoveryUnderLoad(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			for i := range 4 {
				org := e.newOrg(t, fmt.Sprintf("busy-%d", i))
				e.put(t, org, `{"routes":[]}`)
			}
			r := e.ruleT(t, e.org, "a", "A")
			d, err := New(Options{DB: e.db, Clock: e.clock.Now, Timing: tt, Budget: 300 * time.Millisecond, Logger: e.logger})
			if err != nil {
				t.Fatal(err)
			}
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[]}`)
			d.withHook(func(ctx context.Context, p hookPoint, _ string) error {
				if p == hookPolicyRead {
					select {
					case <-time.After(40 * time.Millisecond):
					case <-ctx.Done():
						return ctx.Err()
					}
				}
				return nil
			})
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "x"})
			for range 14 {
				e.passAt(t, d, w, t0.Add(11*time.Second))
				if len(e.sent(t, e.org)) > 0 {
					return
				}
			}
			t.Fatalf("the firing was not delivered in 14 passes (pending %s)", e.q("SELECT count(*)::text FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", e.org))
		})
	}
}

// TestGuardSerialisesFirstSave (review r1 #3): an unmarked dispatcher write (the previous
// release's) takes the routing lock in shared mode until it commits: the first save, holding it
// exclusively, waits for a write that passed the guard, and a write after the save's lock waits
// for the save and is then refused.
func TestGuardSerialisesFirstSave(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			e.pass(t, d, w) // dispatch_state exists
			oldWrite := func(ctx context.Context, tx *store.OrgTx) error {
				return tx.ExecForTest(ctx, "UPDATE dispatch_state SET enabled_at = enabled_at WHERE org_id = $1", uuid.UUID(e.org))
			}
			// (a) The old write first, held open between its guarded write and its commit.
			written, release, oldDone := make(chan struct{}), make(chan struct{}), make(chan error, 1)
			go func() {
				oldDone <- e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
					if err := oldWrite(ctx, tx); err != nil {
						return err
					}
					close(written)
					<-release
					return nil
				})
			}()
			<-written
			saved := make(chan error, 1)
			go func() {
				_, err := e.pol.Save(itestCtx(t), rcOf(e.org), 0, []byte(`{"groupBy":["team"],"routes":[]}`))
				saved <- err
			}()
			select {
			case err := <-saved:
				t.Fatalf("the first save finished (%v) while an old write was uncommitted", err)
			case <-time.After(500 * time.Millisecond):
			}
			close(release)
			if err := <-oldDone; err != nil {
				t.Fatalf("the old write: %v", err)
			}
			if err := <-saved; err != nil {
				t.Fatalf("the save: %v", err)
			}
			// (b) A save holding the lock: the old write waits for it, then is refused.
			e2 := newEnv(t, c)
			e2.cp(t, e2.org, "cp-a", true)
			d2, _ := e2.dispatcher(t, tt)
			e2.pass(t, d2, e2.leader(t))
			inSave, releaseSave := make(chan struct{}), make(chan struct{})
			var once sync.Once
			e2.hookMu.Lock()
			e2.saveHook = func(context.Context) error {
				once.Do(func() { close(inSave) })
				<-releaseSave
				return nil
			}
			e2.hookMu.Unlock()
			saved2 := make(chan error, 1)
			go func() {
				_, err := e2.pol.Save(itestCtx(t), rcOf(e2.org), 0, []byte(`{"groupBy":["team"],"routes":[]}`))
				saved2 <- err
			}()
			<-inSave
			old2 := make(chan error, 1)
			go func() {
				old2 <- e2.db.Tx(itestCtx(t), e2.org, func(ctx context.Context, tx *store.OrgTx) error {
					return tx.ExecForTest(ctx, "UPDATE dispatch_state SET enabled_at = enabled_at WHERE org_id = $1", uuid.UUID(e2.org))
				})
			}()
			select {
			case err := <-old2:
				t.Fatalf("the old write finished (%v) while the save held the lock", err)
			case <-time.After(500 * time.Millisecond):
			}
			close(releaseSave)
			if err := <-saved2; err != nil {
				t.Fatalf("the save: %v", err)
			}
			if err := <-old2; store.SQLState(err) != "P0001" {
				t.Errorf("the old write after the save = %v, want refused (P0001)", err)
			}
		})
	}
}

// TestGuardRetentionDeletes (review r1 #6): in an organisation with a saved policy, unmarked
// deletes of consumed events and pause spans (the previous release's retention) are refused; the
// marked dispatcher's go through; an organisation without a policy is not guarded.
func TestGuardRetentionDeletes(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			r := e.ruleT(t, e.org, "a", "A")
			p := e.ruleT(t, e.orgP, "p", "P")
			seed := func(org core.OrgID, rule uuid.UUID) {
				e.emitL(t, org, rule, 1, "firing", e.clock.Now(), map[string]string{})
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_events SET consumed_at = now() - interval '8 days' WHERE org_id = $1", uuid.UUID(org))
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO rule_pause_spans (org_id, rule_id, span_id, paused_at, resumed_at, settled_at)
					VALUES ($1, $2, gen_random_uuid(), now() - interval '2 days', now() - interval '2 days', now() - interval '2 days')`, uuid.UUID(org), rule)
			}
			seed(e.org, r)
			seed(e.orgP, p)
			e.put(t, e.org, `{"routes":[]}`) // after seeding: the guard then refuses unmarked writes
			del := func(org core.OrgID, mark bool, table string) error {
				return e.db.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
					if mark {
						if err := tx.MarkDispatcher(ctx); err != nil {
							return err
						}
					}
					return tx.ExecForTest(ctx, "DELETE FROM "+table+" WHERE org_id = $1", uuid.UUID(org))
				})
			}
			for _, table := range []string{"alert_events", "rule_pause_spans"} {
				if err := del(e.org, false, table); store.SQLState(err) != "P0001" {
					t.Errorf("unmarked delete of %s in a routed organisation = %v, want P0001", table, err)
				}
				if err := del(e.orgP, false, table); err != nil {
					t.Errorf("unmarked delete of %s without a policy: %v", table, err)
				}
				if err := del(e.org, true, table); err != nil {
					t.Errorf("marked delete of %s: %v", table, err)
				}
			}
		})
	}
}

// TestDeferredDeadlineKept (review r3 #12): a deadline W1 deferred for its cutoff is persisted with
// it; after a takeover the retry decides W1 (nothing due) before the next deadline W2, even though
// W2 is past and a repeat would be due there, while A's resolution (after W1, before W2) is still
// queued: no stale repeat is sent, and the resolution follows at W2.
func TestDeferredDeadlineKept(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"groupInterval":"1m","repeatInterval":"2m","routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			w1, w2 := f.Add(time.Minute), f.Add(2*time.Minute)
			// An event committed after the ingest of the pass at W1 defers W1 (its cutoff covers it).
			e.emitL(t, e.org, b, 1, "firing", w1.Add(-time.Second), map[string]string{"team": "y"})
			once := false
			d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookIngestCommitted && !once {
					once = true
					e.emitL(t, e.org, b, 2, "firing", w1, map[string]string{"team": "y"})
				}
				return nil
			})
			e.passAt(t, d, w, w1)
			if s := e.q(`SELECT (cutoff_deadline IS NOT NULL)::text FROM notify_groups WHERE org_id = $1 AND group_key = $2`, e.org, `r1|@default|{team="x"}`); s != "true" {
				t.Fatalf("W1 was not deferred with its deadline (%s)", s)
			}
			e.emitL(t, e.org, a, 1, "resolved", w1.Add(30*time.Second), x)
			d2, _ := e.dispatcher(t, tt)
			d2.batch[e.org] = 1 // the takeover's first ingest folds the deferring event only
			w2r := e.leader(t)
			e.passAt(t, d2, w2r, w2.Add(30*time.Second))
			e.passAt(t, d2, w2r, w2.Add(31*time.Second))
			e.passAt(t, d2, w2r, w2.Add(32*time.Second))
			var gotA []string
			for _, j := range e.sent(t, e.org) {
				if j.N.GroupKey == `r1|@default|{team="x"}` {
					gotA = append(gotA, j.N.Reason)
				}
			}
			if strings.Join(gotA, ",") != "first,all_resolved" {
				t.Errorf("group A got %v, want first,all_resolved (no stale repeat at W2)", gotA)
			}
		})
	}
}

// TestPruneKeepsSpanForDeferredDeadline (review r4 #15): a shared routed group's deadline W1,
// deferred inside A's settled and expired pause span, keeps the span through a retention run (the
// group has no rule_id; it holds a copy of A); after the takeover W1 is decided with A held, so no
// repeat is sent at W1.
func TestPruneKeepsSpanForDeferredDeadline(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := time.Now().Add(-12 * time.Hour).UTC().Truncate(time.Millisecond) // the span is past retention (2 × 4 h)
			e.clock.Set(t0)
			e.route(t, d, w, e.org, `{"groupBy":["team"],"groupInterval":"1m","repeatInterval":"1m","routes":[]}`)
			x := map[string]string{"team": "x"}
			e.emitL(t, e.org, a, 1, "firing", t0, x)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			w1 := f.Add(time.Minute)
			e.pauseAt(t, a, f.Add(20*time.Second))
			e.emitL(t, e.org, a, 1, "paused", f.Add(20*time.Second), x)
			e.passAt(t, d, w, f.Add(20*time.Second))
			e.resumeAt(t, a, f.Add(80*time.Second))
			e.settleAt(t, a, f.Add(90*time.Second))
			// B joins after W1 (a copy, not active at W1); an event visible after the span's end,
			// committed after the ingest at W1, defers W1.
			e.emitL(t, e.org, b, 1, "firing", w1.Add(5*time.Second), x)
			once := false
			d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookIngestCommitted && !once {
					once = true
					e.emitL(t, e.org, b, 2, "firing", f.Add(95*time.Second), map[string]string{"team": "y"})
				}
				return nil
			})
			e.passAt(t, d, w, w1)
			if s := e.q(`SELECT (cutoff_deadline IS NOT NULL)::text FROM notify_groups WHERE org_id = $1 AND group_key = $2`, e.org, `r1|@default|{team="x"}`); s != "true" {
				t.Fatalf("W1 was not deferred (%s)", s)
			}
			if _, err := d.Prune(itestCtx(t), time.Now()); err != nil {
				t.Fatal(err)
			}
			if n := e.n(t, "SELECT count(*) FROM rule_pause_spans WHERE org_id = $1 AND rule_id = $2", e.org, a); n != 1 {
				t.Fatalf("%d spans of A after the prune, want 1 (a deferred deadline is inside it)", n)
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, f.Add(100*time.Second))
			for _, r := range e.nflog(t, e.org) {
				if r.Reason == "repeat" && r.WindowStart.Equal(w1) {
					t.Errorf("a repeat was sent at W1 for the held rule")
				}
			}
			gk := `r1|@default|{team="x"}`
			if s := e.q(`SELECT (cutoff_event_id IS NULL AND cutoff_deadline IS NULL)::text FROM notify_groups WHERE org_id = $1 AND group_key = $2`,
				e.org, gk); s != "true" {
				t.Errorf("the replacement leader left W1 deferred")
			}
			if got := e.nextFlush(t, e.org, gk); !got.Equal(w1.Add(time.Minute)) {
				t.Errorf("next deadline W1 + %v, want W1 + 1 m", got.Sub(w1))
			}
		})
	}
}

// TestStaleDeferredDeadlineAtB (review r9 #26): a previous leader deferred a catch-up at D with
// its cutoff; a policy moving the group to another receiver is saved; the replacement's boundary
// B equals D (its clock reads no later). The persisted D is not before B, so it is dropped and the
// bounded deadline (before B) is decided under the routed version with a fresh cutoff: no repeat
// reaches the old receiver at D, and the new receiver gets one first after the switch. The
// replacement's clock also reads D + 500 ns (review r10 #28): B is kept at stored (microsecond)
// precision, so D falls on the same side of B in Go as in SQL.
func TestStaleDeferredDeadlineAtB(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, off := range []time.Duration{0, 500 * time.Nanosecond} {
			t.Run(fmt.Sprintf("%s/offset=%s", c.Name, off), func(t *testing.T) {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-r1", false)
				e.cp(t, e.org, "cp-r2", false)
				a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now().UTC().Truncate(time.Microsecond) // D is a stored instant
				e.route(t, d, w, e.org, `{"receiver":"cp-r1","groupBy":["team"],"groupInterval":"1m","repeatInterval":"3m","routes":[]}`)
				e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{"team": "x"})
				e.passTimes(t, d, w, t0, 0, 10*time.Second)
				f := t0.Add(10 * time.Second)
				dl := f.Add(3 * time.Minute) // the catch-up deadline D, where a repeat (3 m) would be due
				e.emitL(t, e.org, b, 1, "firing", dl.Add(-time.Second), map[string]string{"team": "y"})
				once := false
				d.withHook(func(_ context.Context, p hookPoint, _ string) error {
					if p == hookIngestCommitted && !once {
						once = true
						e.emitL(t, e.org, b, 2, "firing", dl, map[string]string{"team": "y"})
					}
					return nil
				})
				e.passAt(t, d, w, dl)
				gk := `r1|cp-r1|{team="x"}`
				if s := e.q(`SELECT (cutoff_deadline = $3)::text FROM notify_groups WHERE org_id = $1 AND group_key = $2`, e.org, gk, dl); s != "true" {
					t.Fatalf("D was not deferred with its deadline (%s)", s)
				}
				e.put(t, e.org, `{"receiver":"cp-r2","groupBy":["team"],"groupInterval":"1m","repeatInterval":"3m","routes":[]}`)
				d2, _ := e.dispatcher(t, tt)
				w2 := e.leader(t)
				e.passAt(t, d2, w2, dl.Add(off)) // B = D at stored precision
				if e.routedVersion(e.org) != 2 {
					t.Fatalf("not switched at B")
				}
				if s := e.q(`SELECT (switched_at = $2)::text FROM dispatch_state WHERE org_id = $1`, e.org, dl); s != "true" {
					t.Fatalf("stored boundary is not D (%s)", s)
				}
				e.passTimes(t, d2, w2, dl, 10*time.Second, 20*time.Second)
				var r1, r2 []string
				for _, j := range e.sent(t, e.org) {
					if j.N.GroupKey == gk && j.CP == "cp-r1" {
						r1 = append(r1, j.N.Reason)
					}
					if j.CP == "cp-r2" && j.N.GroupKey == `r1|cp-r2|{team="x"}` {
						r2 = append(r2, j.N.Reason)
					}
				}
				if strings.Join(r1, ",") != "first" {
					t.Errorf("R1 got %v, want only the first (no repeat at D)", r1)
				}
				if strings.Join(r2, ",") != "first" {
					t.Errorf("R2 got %v, want one first", r2)
				}
			})
		}
	}
}
