//go:build itest

package dispatch

import (
	"context"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestShortIntervalBounded (R4-3): a group with groupInterval 1s decides once per pass at its
// latest due deadline: through 30 minutes of 2-second passes and a takeover at 20 minutes, every
// resolution is sent within one pass + 1 s, and repeats coalesce (at most one row per pass).
func TestShortIntervalBounded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupWait":"0s","groupInterval":"1s","repeatInterval":"1m","routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"series": "base"})
			resolvedAt := map[string]time.Time{}
			lh := byte(2)
			for step := 0; step <= 900; step++ {
				now := t0.Add(time.Duration(step) * 2 * time.Second)
				if step == 600 {
					d, _ = e.dispatcher(t, tt) // the takeover at 20 minutes
					w = e.leader(t)
				}
				switch step % 60 {
				case 5:
					e.emitL(t, e.org, r, lh, "firing", now.Add(500*time.Millisecond), map[string]string{"series": strconv.Itoa(int(lh))})
				case 20:
					at := now.Add(500 * time.Millisecond)
					e.emitL(t, e.org, r, lh, "resolved", at, map[string]string{"series": strconv.Itoa(int(lh))})
					resolvedAt[keyHex(r, lh)] = at
					lh++
				}
				e.passAt(t, d, w, now)
			}
			end := t0.Add(1801 * time.Second)
			e.emitL(t, e.org, r, 1, "resolved", end, map[string]string{"series": "base"})
			resolvedAt[keyHex(r, 1)] = end
			e.passAt(t, d, w, end.Add(time.Second))
			e.passAt(t, d, w, end.Add(2*time.Second))
			rows, err := e.super.Rows(`SELECT m->>'k', extract(epoch FROM min(n.sent_at))::text FROM nflog n, jsonb_array_elements(n.resolved) m
				WHERE n.org_id = $1 GROUP BY 1`, e.org)
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != len(resolvedAt) {
				t.Fatalf("%d resolutions sent, want %d", len(rows), len(resolvedAt))
			}
			for _, row := range rows {
				sec, _ := strconv.ParseFloat(row[1], 64)
				sent := time.UnixMilli(int64(sec * 1000))
				if delay := sent.Sub(resolvedAt[row[0]]); delay < 0 || delay > 3*time.Second {
					t.Errorf("resolution of %s sent %v after it, want at most one pass (2 s) + 1 s", row[0], delay)
				}
			}
			if n := e.n(t, "SELECT coalesce(max(c), 0) FROM (SELECT count(*) AS c FROM nflog WHERE org_id = $1 AND reason <> 'reset' GROUP BY sent_at) x", e.org); n > 1 {
				t.Errorf("%d rows in one pass, want repeats coalesced to one:\n%s", n, fmtRows(e.nflog(t, e.org)))
			}
			if n := e.n(t, "SELECT count(*) FROM nflog WHERE org_id = $1 AND reason = 'repeat'", e.org); n > 31 {
				t.Errorf("%d repeats in 30 minutes, want about one a minute", n)
			}
		})
	}
}

// TestCutCatchUpBeforeB (R5-1): a pre-B catch-up decides at the latest deadline strictly before
// B: a repeat due exactly at B is not sent to the old receiver; after the switch the new one gets
// first.
func TestCutCatchUpBeforeB(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","groupInterval":"1s","repeatInterval":"1m","routes":[]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.put(t, e.org, `{"receiver":"cp-r2","groupInterval":"1s","repeatInterval":"1m","routes":[]}`)
			b := f.Add(time.Minute)
			e.passAt(t, d, w, b)
			if got := e.routedVersion(e.org); got != 2 {
				t.Fatalf("routed version %d after the pass at B, want 2", got)
			}
			e.passAt(t, d, w, b.Add(10*time.Second))
			js := e.sent(t, e.org)
			if got := summary(to(js, "cp-r1")); got != "first@cp-r1["+fp(r, 1)+"|]" {
				t.Errorf("R1 got %s, want only the first (no repeat at B)", got)
			}
			if got := to(js, "cp-r2"); len(got) != 1 || got[0].N.Reason != "first" {
				t.Errorf("R2 got %s, want first", summary(got))
			}
		})
	}
}

// TestSameEndpointTwoRefs (N5, R3-5): @default and an explicit uid naming the same contact point
// are two groups with distinct group keys; so are a retained legacy group and an explicit ref
// "default"; each resolution closes only its own firing.
func TestSameEndpointTwoRefs(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-c", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"routes":[{"name":"d","continue":true},{"name":"x","receiver":"cp-c"}]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.emitL(t, e.org, r, 1, "resolved", t0.Add(20*time.Second), map[string]string{})
			e.passTimes(t, d, w, t0, 20*time.Second, 5*time.Minute+10*time.Second)
			js := e.sent(t, e.org)
			keys := map[string]int{}
			for _, j := range js {
				keys[j.N.GroupKey]++
			}
			if len(js) != 4 || keys[`r1|@default|{alertname="A"}`] != 2 || keys[`r1|cp-c|{alertname="A"}`] != 2 {
				t.Fatalf("(a) jobs %s", summary(js))
			}
			if s := replay(js); len(s.open) != 0 || len(s.unmatched) != 0 {
				t.Errorf("(a) open %v unmatched %v", s.open, s.unmatched)
			}

			// (b) A retained legacy group default:{rule="U"} and an explicit ref "default".
			e2 := newEnv(t, c)
			e2.cp(t, e2.org, "default", true)
			u := e2.ruleT(t, e2.org, "u", "U")
			d2, _ := e2.dispatcher(t, tt)
			w2 := e2.leader(t)
			s0 := e2.clock.Now()
			e2.emitL(t, e2.org, u, 1, "firing", s0, map[string]string{"series": "s1"})
			e2.passTimes(t, d2, w2, s0, 0, 200*time.Millisecond)
			e2.clock.Set(s0.Add(time.Second))
			e2.route(t, d2, w2, e2.org, `{"routes":[{"name":"u","matchers":[{"name":"rule","op":"=","value":"`+u.String()+`"}],
				"receiver":"default","groupBy":["rule"]}]}`)
			e2.emitL(t, e2.org, u, 2, "firing", s0.Add(2*time.Second), map[string]string{"rule": u.String()})
			e2.passTimes(t, d2, w2, s0, 2*time.Second, 12*time.Second)
			e2.emitL(t, e2.org, u, 1, "resolved", s0.Add(20*time.Second), map[string]string{"series": "s1"})
			e2.emitL(t, e2.org, u, 2, "resolved", s0.Add(20*time.Second), map[string]string{"rule": u.String()})
			e2.passTimes(t, d2, w2, s0, 20*time.Second, 6*time.Minute)
			js = e2.sent(t, e2.org)
			legacy, explicit := `default:{rule="`+u.String()+`"}`, `r1|default|{rule="`+u.String()+`"}`
			var lk, ek int
			for _, j := range js {
				switch j.N.GroupKey {
				case legacy:
					lk++
				case explicit:
					ek++
				}
			}
			if lk != 2 || ek != 2 || len(js) != 4 {
				t.Fatalf("(b) jobs %s", summary(js))
			}
			if s := replay(js); len(s.open) != 0 || len(s.unmatched) != 0 {
				t.Errorf("(b) open %v unmatched %v", s.open, s.unmatched)
			}
		})
	}
}

// TestTwoRulesSameSeries (N6): two rules with the same series labels in one routed group have
// distinct fingerprints; one resolving closes only its firing.
func TestTwoRulesSameSeries(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["host"],"routes":[]}`)
			e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{"host": "h1"})
			e.emitL(t, e.org, b, 1, "firing", t0, map[string]string{"host": "h1"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			e.emitL(t, e.org, a, 1, "resolved", t0.Add(time.Minute), map[string]string{"host": "h1"})
			e.passTimes(t, d, w, t0, time.Minute, 5*time.Minute+10*time.Second)
			js := e.sent(t, e.org)
			if fp(a, 1) == fp(b, 1) {
				t.Fatal("the two rules' fingerprints are equal")
			}
			if len(js) != 2 || len(js[0].N.Firing) != 2 || js[1].N.Reason != "some_resolved" ||
				strings.Join(js[1].N.Resolved, ",") != fp(a, 1) || strings.Join(js[1].N.Firing, ",") != fp(b, 1) {
				t.Fatalf("jobs %s", summary(js))
			}
			s := replay(js)
			if len(s.unmatched) != 0 || len(s.open) != 1 || !s.open[fireKey{"cp-a", `r1|@default|{host="h1"}`, fp(b, 1)}] {
				t.Errorf("open %v unmatched %v", s.open, s.unmatched)
			}
		})
	}
}

// TestMigrationNoRepage (R1-4): the first save of an organisation that was sending on the interim
// route moves nothing: no job at the switch, a resolution closes the original legacy firing with
// its legacy fingerprint, and a new alert gets first in a routed group.
func TestMigrationNoRepage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			var rules []uuid.UUID
			for i := range 5 {
				rules = append(rules, e.ruleT(t, e.org, "r"+strconv.Itoa(i), "R"+strconv.Itoa(i)))
			}
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			for _, r := range rules {
				e.emit(t, e.org, r, 1, "firing", t0, time.Time{})
			}
			e.passTimes(t, d, w, t0, 0, 200*time.Millisecond)
			if n := len(e.sent(t, e.org)); n != 5 {
				t.Fatalf("%d legacy firsts, want 5", n)
			}
			e.clock.Set(t0.Add(time.Second))
			e.route(t, d, w, e.org, `{"groupBy":["alertname"],"routes":[]}`)
			e.passAt(t, d, w, t0.Add(2*time.Second))
			if n := len(e.sent(t, e.org)); n != 5 {
				t.Fatalf("%d jobs after the switch, want none new", n-5)
			}
			e.emit(t, e.org, rules[0], 1, "resolved", t0.Add(10*time.Second), time.Time{})
			e.emitL(t, e.org, rules[1], 9, "firing", t0.Add(10*time.Second), map[string]string{"series": "new"})
			e.passTimes(t, d, w, t0, 10*time.Second, 20*time.Second, 5*time.Minute+2*time.Second)
			js := e.sent(t, e.org)[5:]
			var res, first *sentJob
			for i := range js {
				switch js[i].N.Reason {
				case "all_resolved":
					res = &js[i]
				case "first":
					first = &js[i]
				}
			}
			if len(js) != 2 || res == nil || first == nil {
				t.Fatalf("jobs after the switch %s", summary(js))
			}
			if res.N.GroupKey != GroupKey(rules[0]) || strings.Join(res.N.Resolved, ",") != legacyFP(1) {
				t.Errorf("resolution %+v, want the legacy group and fingerprint", res.N)
			}
			if first.N.GroupKey != `r1|@default|{alertname="R1"}` || strings.Join(first.N.Firing, ",") != fp(rules[1], 9) {
				t.Errorf("new alert %+v", first.N)
			}
			if s := replay(e.sent(t, e.org)); len(s.unmatched) != 0 {
				t.Errorf("unmatched resolutions %v", s.unmatched)
			}
		})
	}
}

// TestEditTwoRoutesOneReceiver (R1-3): an edit that drops G1's route and points G2's route at
// G1's receiver keeps the alert in G1 (no second job to R1) and withdraws it from G2 (a reset, no
// resolved), across a kill inside the switch; R1's resolution closes its original group key.
func TestEditTwoRoutesOneReceiver(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-r1", false)
			e.cp(t, e.org, "cp-r2", false)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-r1","routes":[{"name":"g1","continue":true,"receiver":"cp-r1"},
				{"name":"g2","matchers":[{"name":"team","op":"=","value":"a"}],"receiver":"cp-r2"}]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			if js := e.sent(t, e.org); len(js) != 2 {
				t.Fatalf("first jobs %s", summary(js))
			}
			e.put(t, e.org, `{"receiver":"cp-r1","routes":[{"name":"g2","matchers":[{"name":"team","op":"=","value":"a"}],"receiver":"cp-r1"}]}`)
			killed := false
			d.withHook(func(_ context.Context, p hookPoint, _ string) error {
				if p == hookSwitchBeforeCommit && !killed {
					killed = true
					return errCrash
				}
				return nil
			})
			e.clock.Set(t0.Add(time.Minute))
			_ = d.work(itestCtx(t), w)
			if !killed || e.routedVersion(e.org) != 1 {
				t.Fatalf("the switch was not killed (killed %v, routed %d)", killed, e.routedVersion(e.org))
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, t0.Add(time.Minute))
			if e.routedVersion(e.org) != 2 {
				t.Fatalf("not switched after the takeover")
			}
			e.passTimes(t, d2, w2, t0, 5*time.Minute+10*time.Second)
			e.emitL(t, e.org, r, 1, "resolved", t0.Add(6*time.Minute), map[string]string{"team": "a"})
			e.passTimes(t, d2, w2, t0, 6*time.Minute, 10*time.Minute+10*time.Second)
			js := e.sent(t, e.org)
			r1, r2 := to(js, "cp-r1"), to(js, "cp-r2")
			if len(r1) != 2 || r1[0].N.Reason != "first" || r1[1].N.Reason != "all_resolved" || r1[1].N.GroupKey != r1[0].N.GroupKey ||
				r1[0].N.GroupKey != `r1|cp-r1|{alertname="A"}` {
				t.Errorf("R1 got %s", summary(r1))
			}
			if len(r2) != 1 || r2[0].N.Reason != "first" {
				t.Errorf("R2 got %s, want its first only", summary(r2))
			}
			if n := e.n(t, `SELECT count(*) FROM nflog n JOIN nflog_lineages l ON l.org_id = n.org_id AND l.id = n.lineage_id
				JOIN contact_points p ON p.org_id = l.org_id AND p.id = l.receiver WHERE n.org_id = $1 AND p.uid = 'cp-r2' AND n.reason = 'reset'`, e.org); n != 1 {
				t.Errorf("%d reset rows on R2, want 1", n)
			}
		})
	}
}

// TestRecreatedGroupWait (review r1 #5): a group emptied at W with episodes starting after it is
// recreated with the earliest of each future copy's origin + its own wait: a copy at t+1 with 30 s
// and one at t+9 with 10 s give t+19, not t+1 + 10 s.
func TestRecreatedGroupWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"groupInterval":"1m","routes":[
				{"name":"s10","matchers":[{"name":"x","op":"=","value":"10"}],"groupWait":"10s"},
				{"name":"s30","matchers":[{"name":"x","op":"=","value":"30"}],"groupWait":"30s"}]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "x", "x": "10"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			e.emitL(t, e.org, r, 1, "resolved", f.Add(20*time.Second), map[string]string{"team": "x", "x": "10"})
			e.passAt(t, d, w, f.Add(20*time.Second))
			base := f.Add(60 * time.Second) // the group's deadline W
			e.emitL(t, e.org, r, 2, "firing", base.Add(time.Second), map[string]string{"team": "x", "x": "30"})
			e.emitL(t, e.org, r, 3, "firing", base.Add(9*time.Second), map[string]string{"team": "x", "x": "10"})
			e.passAt(t, d, w, base.Add(10*time.Second))
			if got := reasons(e.nflog(t, e.org), false); got != "first,all_resolved" {
				t.Fatalf("nflog %s", got)
			}
			if got := e.nextFlush(t, e.org, `r1|@default|{team="x"}`); !got.Equal(base.Add(19 * time.Second)) {
				t.Errorf("recreated group's first deadline W + %v, want W + 19 s", got.Sub(base))
			}
		})
	}
}
