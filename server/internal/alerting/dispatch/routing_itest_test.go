//go:build itest

package dispatch

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestFourteenAlertsOneNotification (ALR-074): with the root grouping by service, 14 series of
// three rules firing 0 to 8 s apart are one group: one job at the first one's visibility + 10 s,
// listing the 14 alerts.
func TestFourteenAlertsOneNotification(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			rules := []uuid.UUID{e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B"), e.ruleT(t, e.org, "c", "C")}
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["service"],"routes":[]}`)
			for i := range 14 {
				at := t0.Add(time.Duration(i) * 600 * time.Millisecond)
				e.emitL(t, e.org, rules[i%3], byte(i+1), "firing", at, map[string]string{"service": "api", "series": string(rune('a' + i))})
				e.passAt(t, d, w, at)
			}
			e.passAt(t, d, w, t0.Add(9999*time.Millisecond))
			if n := len(e.sent(t, e.org)); n != 0 {
				t.Fatalf("%d jobs before the group wait ended", n)
			}
			e.passAt(t, d, w, t0.Add(10*time.Second))
			js := e.sent(t, e.org)
			if len(js) != 1 || js[0].N.Reason != "first" || len(js[0].N.Firing) != 14 || js[0].N.GroupKey != `r1|@default|{service="api"}` {
				t.Fatalf("jobs %s (group %v)", summary(js), e.groupKeys(t, e.org))
			}
		})
	}
}

// TestRouteGroupWaitImported (ALR-074, T16-025): a child's groupWait 30s and groupInterval 1h30m
// apply to its group; a sibling with its timings unset takes the root's defaults (10 s).
func TestRouteGroupWaitImported(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[
				{"name":"slow","matchers":[{"name":"team","op":"=","value":"a"}],"groupWait":"30s","groupInterval":"1h30m"},
				{"name":"plain","matchers":[{"name":"team","op":"=","value":"b"}]}]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.emitL(t, e.org, r, 2, "firing", t0, map[string]string{"team": "b"})
			e.passTimes(t, d, w, t0, 0, 9*time.Second)
			if n := len(e.sent(t, e.org)); n != 0 {
				t.Fatalf("%d jobs before +10 s", n)
			}
			e.passTimes(t, d, w, t0, 10*time.Second, 29*time.Second)
			if js := e.sent(t, e.org); len(js) != 1 || js[0].N.Firing[0] != fp(r, 2) {
				t.Fatalf("at +10 s: %s, want the sibling's first", summary(js))
			}
			e.passAt(t, d, w, t0.Add(30*time.Second))
			if js := e.sent(t, e.org); len(js) != 2 || js[1].N.Firing[0] != fp(r, 1) || js[1].N.Reason != "first" {
				t.Fatalf("at +30 s: %s, want the slow child's first", summary(js))
			}
			// A new alert of the slow child waits for its next deadline, 1 h 30 m later.
			e.emitL(t, e.org, r, 3, "firing", t0.Add(time.Minute), map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, time.Minute, 30*time.Second+89*time.Minute)
			if n := len(e.sent(t, e.org)); n != 2 {
				t.Fatalf("%d jobs before +30 s + 1 h 30 m", n)
			}
			e.passAt(t, d, w, t0.Add(30*time.Second+90*time.Minute))
			if js := e.sent(t, e.org); len(js) != 3 || js[2].N.Reason != "new_alerts" {
				t.Fatalf("at +30 s + 1 h 30 m: %s", summary(js))
			}
		})
	}
}

// TestMergedRoutesTimings (N4, R3-6): two siblings place copies in one group; a new group's first
// deadline is lowered to the shortest wait of its copies until its first decision, and its
// interval is the shortest of its copies' routes.
func TestMergedRoutesTimings(t *testing.T) {
	tree := `{"groupBy":["team"],"routes":[
		{"name":"s10","matchers":[{"name":"x","op":"=","value":"10"}],"groupWait":"10s","groupInterval":"5m"},
		{"name":"s30","matchers":[{"name":"x","op":"=","value":"30"}],"groupWait":"30s","groupInterval":"2m"}]}`
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, order := range []struct {
				name        string
				first, then string
				want        time.Duration
			}{{"s10 first", "10", "30", 10 * time.Second}, {"s30 first", "30", "10", 12 * time.Second}} {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-a", true)
				r := e.ruleT(t, e.org, "a", "A")
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				t0 := e.clock.Now()
				e.route(t, d, w, e.org, tree)
				e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a", "x": order.first})
				e.passAt(t, d, w, t0)
				e.emitL(t, e.org, r, 2, "firing", t0.Add(2*time.Second), map[string]string{"team": "a", "x": order.then})
				e.passAt(t, d, w, t0.Add(2*time.Second))
				e.passAt(t, d, w, t0.Add(order.want-time.Millisecond))
				if n := len(e.sent(t, e.org)); n != 0 {
					t.Fatalf("%s: %d jobs before %v", order.name, n, order.want)
				}
				e.passAt(t, d, w, t0.Add(order.want))
				js := e.sent(t, e.org)
				if len(js) != 1 || len(js[0].N.Firing) != 2 {
					t.Fatalf("%s: jobs %s", order.name, summary(js))
				}
				if got := e.nextFlush(t, e.org, `r1|@default|{team="a"}`); !got.Equal(t0.Add(order.want + 2*time.Minute)) {
					t.Errorf("%s: next deadline %v, want first + 2 m", order.name, got.Sub(t0))
				}
			}
		})
	}
}

// TestOneAlertTwoSiblings (R3-1): one alert matching two continue siblings of one receiver and
// group labels is one copy with both route ids; the group takes the shortest interval (2 m) and
// repeat (1 h), after a leader restart too.
func TestOneAlertTwoSiblings(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"routes":[
				{"name":"s1","continue":true,"groupInterval":"2m","repeatInterval":"4h"},
				{"name":"s2","continue":true,"groupInterval":"5m","repeatInterval":"1h"}]}`)
			c := mustCompileTree(t, e, e.org)
			var s1, s2 string
			for _, m := range c.Route(map[string]string{"alertname": "A"}).Matches {
				if m.Node.Name == "s1" {
					s1 = m.Node.ID
				} else {
					s2 = m.Node.ID
				}
			}
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			gk := `r1|@default|{alertname="A"}`
			if js := e.sent(t, e.org); len(js) != 1 {
				t.Fatalf("first: %s", summary(js))
			}
			f := t0.Add(10 * time.Second)
			want := []string{s1, s2}
			slices.Sort(want)
			if got := e.routeIDs(t, e.org, gk, r, 1); !slices.Equal(got, want) {
				t.Errorf("route ids %v, want %v", got, want)
			}
			if got := e.nextFlush(t, e.org, gk); !got.Equal(f.Add(2 * time.Minute)) {
				t.Errorf("next deadline F + %v, want F + 2 m", got.Sub(f))
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, f.Add(59*time.Minute))
			if n := len(e.sent(t, e.org)); n != 1 {
				t.Fatalf("%d jobs before F + 1 h", n)
			}
			e.passAt(t, d2, w2, f.Add(60*time.Minute))
			if js := e.sent(t, e.org); len(js) != 2 || js[1].N.Reason != "repeat" {
				t.Fatalf("at F + 1 h: %s", summary(js))
			}
		})
	}
}

// TestKeptCopyRouteIdsRefreshed (R4-2): editing a child's matcher changes its id but not its
// receiver or group: the switch keeps the copy (same groupKey and lineage, no job) with the new
// route id, and the child's repeat (1 h) still applies after a restart.
func TestKeptCopyRouteIdsRefreshed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"routes":[{"name":"c","matchers":[{"name":"team","op":"=","value":"a"}],"repeatInterval":"1h"}]}`)
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "a"})
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			f := t0.Add(10 * time.Second)
			gk := `r1|@default|{alertname="A"}`
			lineage := e.q("SELECT lineage_id::text FROM nflog WHERE org_id = $1", e.org)
			e.clock.Set(f.Add(time.Minute))
			e.route(t, d, w, e.org, `{"routes":[{"name":"c","matchers":[{"name":"team","op":"=~","value":"a"}],"repeatInterval":"1h"}]}`)
			c := mustCompileTree(t, e, e.org)
			newID := c.Route(map[string]string{"team": "a"}).Matches[0].Node.ID
			if got := e.routeIDs(t, e.org, gk, r, 1); !slices.Equal(got, []string{newID}) {
				t.Errorf("route ids %v, want [%s]", got, newID)
			}
			if n := len(e.sent(t, e.org)); n != 1 {
				t.Fatalf("%d jobs after the save", n)
			}
			d2, _ := e.dispatcher(t, tt)
			w2 := e.leader(t)
			e.passAt(t, d2, w2, f.Add(59*time.Minute))
			e.passAt(t, d2, w2, f.Add(60*time.Minute))
			js := e.sent(t, e.org)
			if len(js) != 2 || js[1].N.Reason != "repeat" || js[1].N.GroupKey != gk {
				t.Fatalf("jobs %s", summary(js))
			}
			if n := e.n(t, "SELECT count(DISTINCT lineage_id) FROM nflog WHERE org_id = $1 AND lineage_id::text = $2", e.org, lineage); n != 1 ||
				e.n(t, "SELECT count(DISTINCT lineage_id) FROM nflog WHERE org_id = $1", e.org) != 1 {
				t.Errorf("the repeat is not on the original lineage")
			}
		})
	}
}
