//go:build itest

package dispatch

import (
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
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

// The incident routing itests (#694, itest:incident-routing): the evaluator's outbox events and
// transitions are written as it would, the incident grouper (#678) folds them on the env's clock
// with a published frontier, and the dispatcher routes them by incident.

// incGrouper is the incident grouper on the env's clock; its frontier is published for the
// writer's term while set (zero: none).
type incGrouper struct {
	g        *incidents.Grouper
	frontier time.Time
}

func (e *henv) incGrouper(t *testing.T, w *twriter) *incGrouper {
	t.Helper()
	ig := &incGrouper{}
	// group runs one pass and expects it to visit every organisation, so the pass has no real time
	// limit: at the default 300 ms slow visits leave the last ones to the next pass.
	g, err := incidents.New(incidents.Options{DB: e.db, Clock: e.clock.Now, Logger: e.logger, Registerer: prometheus.NewRegistry(), TestDBNow: e.clock.Now,
		Budget: time.Minute,
		Progress: func(_ core.OrgID, tok int64) (time.Time, bool, bool) {
			if ig.frontier.IsZero() || tok != w.fence.Token {
				return time.Time{}, false, false
			}
			return ig.frontier, true, true
		}})
	if err != nil {
		t.Fatal(err)
	}
	ig.g = g
	return ig
}

// group runs one grouper pass with the frontier at the clock plus 1 ms (every event emitted so far
// is committed).
func (e *henv) group(t *testing.T, ig *incGrouper, w *twriter) {
	t.Helper()
	ig.frontier = e.clock.Now().Add(time.Millisecond)
	if err := ig.g.Pass(itestCtx(t), w); err != nil {
		t.Fatalf("grouper pass: %v", err)
	}
}

// fireI writes rule's series lh moving to to at at (visible at at), with the entity_id label
// (none when ""), as the evaluator does: the outbox event, the state transition and the instance.
func (e *henv) fireI(t *testing.T, org core.OrgID, rule uuid.UUID, lh byte, to string, at time.Time, entity string) int64 {
	t.Helper()
	labels := map[string]string{"series": "s" + strconv.Itoa(int(lh))}
	if entity != "" {
		labels["entity_id"] = entity
	}
	id := e.emitL(t, org, rule, lh, to, at, labels)
	incidentstest.Transition(t, e.tdb.SuperURL, org, rule, lh, to, at, false)
	incidentstest.Instance(t, e.tdb.SuperURL, org, rule, lh, to, entity, at)
	return id
}

// incID is the id of incident number n of org.
func (e *henv) incID(t *testing.T, org core.OrgID, n int) uuid.UUID {
	t.Helper()
	return uuid.MustParse(e.q("SELECT id::text FROM incidents WHERE org_id = $1 AND number = $2", uuid.UUID(org), n))
}

const incidentTree = `{"receiver":"cp-w","groupBy":["@incident"],"routes":[]}`

// TestIncidentRouteOnePage (ALR-074, SCN-006): with the root grouping by incident, 14 alerts of 5
// rules on one entity (incident 1) and 2 on another (incident 2) are two jobs at their first
// visibility + 10 s, keyed by incident, each listing its incident's alerts, with group label and
// payload naming the incident.
func TestIncidentRouteOnePage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			var rules []uuid.UUID
			for _, n := range []string{"a", "b", "c", "d", "e"} {
				rules = append(rules, e.ruleT(t, e.org, n, strings.ToUpper(n)))
			}
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentTree)
			for i := range 14 {
				e.fireI(t, e.org, rules[i%5], byte(i+1), "firing", t0, "e1")
			}
			e.fireI(t, e.org, rules[0], 31, "firing", t0.Add(time.Second), "e2")
			e.fireI(t, e.org, rules[1], 32, "firing", t0.Add(time.Second), "e2")
			e.clock.Set(t0.Add(time.Second))
			e.group(t, ig, w)
			e.passAt(t, d, w, t0.Add(time.Second))
			e.passAt(t, d, w, t0.Add(9999*time.Millisecond))
			if js := e.jobs(t, e.org); len(js) != 0 {
				t.Fatalf("%d jobs before the group wait ended", len(js))
			}
			e.passAt(t, d, w, t0.Add(11*time.Second))
			js := e.jobs(t, e.org)
			i1, i2 := e.incID(t, e.org, 1), e.incID(t, e.org, 2)
			want := map[string]struct {
				n   int
				inc string
			}{policy.IncidentKey("cp-w", i1): {14, "INC-1"}, policy.IncidentKey("cp-w", i2): {2, "INC-2"}}
			if len(js) != 2 {
				t.Fatalf("%d jobs, want 2 (groups %v)", len(js), e.groupKeys(t, e.org))
			}
			for _, j := range js {
				x, ok := want[j.Payload.GroupKey]
				if !ok || len(j.Payload.Alerts) != x.n || j.Payload.Reason != "first" {
					t.Errorf("job %s: %d alerts (%s); want one of %v", j.Payload.GroupKey, len(j.Payload.Alerts), j.Payload.Reason, want)
					continue
				}
				if j.Payload.GroupLabels["incident"] != x.inc || len(j.Payload.GroupLabels) != 1 {
					t.Errorf("job %s: group labels %v, want {incident: %s}", j.Payload.GroupKey, j.Payload.GroupLabels, x.inc)
				}
				if j.Payload.Incident == nil || j.Payload.Incident.ID != x.inc {
					t.Errorf("job %s: payload incident %v, want %s", j.Payload.GroupKey, j.Payload.Incident, x.inc)
				}
			}
		})
	}
}

// TestIncidentRouteImportedWait (T16-025): an incident route keeps its imported groupWait: the
// first job is at the first visibility + 30 s.
func TestIncidentRouteImportedWait(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-w","groupBy":["@incident"],"groupWait":"30s","routes":[]}`)
			e.fireI(t, e.org, r, 1, "firing", t0, "e1")
			e.group(t, ig, w)
			e.passTimes(t, d, w, t0, 0, 29*time.Second)
			if js := e.jobs(t, e.org); len(js) != 0 {
				t.Fatalf("%d jobs before 30 s", len(js))
			}
			e.passAt(t, d, w, t0.Add(30*time.Second))
			if js := e.jobs(t, e.org); len(js) != 1 || js[0].Payload.GroupKey != policy.IncidentKey("cp-w", e.incID(t, e.org, 1)) {
				t.Fatalf("jobs at 30 s: %d (%v)", len(js), e.groupKeys(t, e.org))
			}
		})
	}
}

// TestIncidentRouteRecordOnce (#694 r1 #3): incident 1's first episode at cp-w was B's fallback (its
// Enter was not grouped within MaxHold): the incident adopts that group. When A of incident 1
// opens, it joins RuleKey(cp-w, B); one incident_routes row; no IncidentKey group.
func TestIncidentRouteRecordOnce(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentTree)
			e.fireI(t, e.org, b, 1, "firing", t0, "e1")
			e.passAt(t, d, w, t0.Add(151*time.Second)) // no grouper yet: the hold expires
			fb := policy.RuleKey("cp-w", b)
			if keys := e.groupKeys(t, e.org); !slices.Equal(keys, []string{fb}) {
				t.Fatalf("groups %v, want B's fallback %s", keys, fb)
			}
			e.group(t, ig, w)
			e.fireI(t, e.org, a, 1, "firing", t0.Add(152*time.Second), "e1")
			e.clock.Set(t0.Add(152 * time.Second))
			e.group(t, ig, w)
			e.passAt(t, d, w, t0.Add(152*time.Second))
			if keys := e.groupKeys(t, e.org); !slices.Equal(keys, []string{fb}) {
				t.Errorf("groups %v, want only %s (A joined B's fallback)", keys, fb)
			}
			if got := e.q("SELECT string_agg(group_key, ',') FROM incident_routes WHERE org_id = $1", uuid.UUID(e.org)); got != fb {
				t.Errorf("incident_routes %q, want one row %s", got, fb)
			}
			if n := e.n(t, `SELECT count(*) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
				WHERE g.group_key = $1`, fb); n != 2 {
				t.Errorf("%d episodes in %s, want A and B", n, fb)
			}
		})
	}
}

// TestIncidentRouteGateAndExpiry (#694 §4.1, r1 #3): the ingest of an incident-route organisation
// waits for the grouper: with e2 held by the grouper, only e1 is ingested; once the grouper folds
// e2, e2 and e3 join incident 1's group. A held event visible for more than MaxHold is ingested
// anyway into its rule's fallback group, recorded, and counted; its incident (2) later adopts it.
func TestIncidentRouteGateAndExpiry(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			ra, rb, rc, rd, re := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B"), e.ruleT(t, e.org, "c", "C"),
				e.ruleT(t, e.org, "d", "D"), e.ruleT(t, e.org, "e", "E")
			d, reg := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentTree)
			e.fireI(t, e.org, ra, 1, "firing", t0, "x")                     // e1
			e.fireI(t, e.org, rb, 1, "firing", t0.Add(20*time.Second), "x") // e2: past the frontier, held
			e.fireI(t, e.org, rc, 1, "firing", t0.Add(5*time.Second), "x")  // e3
			e.clock.Set(t0.Add(10 * time.Second))
			ig.frontier = t0.Add(10 * time.Second)
			if err := ig.g.Pass(itestCtx(t), w); err != nil {
				t.Fatal(err)
			}
			if n := e.n(t, "SELECT count(*) FROM incident_grouper_pending"); n != 1 {
				t.Fatalf("%d held by the grouper, want e2", n)
			}
			e.passAt(t, d, w, t0.Add(10*time.Second))
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NOT NULL", uuid.UUID(e.org)); n != 1 {
				t.Fatalf("%d events ingested, want e1 only", n)
			}
			e.clock.Set(t0.Add(21 * time.Second))
			e.group(t, ig, w)
			e.passAt(t, d, w, t0.Add(21*time.Second))
			i1 := policy.IncidentKey("cp-w", e.incID(t, e.org, 1))
			if n := e.n(t, `SELECT count(*) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
				WHERE g.group_key = $1`, i1); n != 3 || !slices.Equal(e.groupKeys(t, e.org), []string{i1}) {
				t.Fatalf("incident 1's group has %d episodes (groups %v), want e1, e2 and e3", n, e.groupKeys(t, e.org))
			}
			// The grouper stalls: D's event waits past MaxHold.
			e.fireI(t, e.org, rd, 1, "firing", t0.Add(30*time.Second), "y")
			e.passAt(t, d, w, t0.Add(30*time.Second+150*time.Second))
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND consumed_at IS NULL", uuid.UUID(e.org)); n != 1 {
				t.Fatalf("D ingested within MaxHold (%d pending, want 1)", n)
			}
			e.passAt(t, d, w, t0.Add(30*time.Second+151*time.Second))
			fb := policy.RuleKey("cp-w", rd)
			if !slices.Contains(e.groupKeys(t, e.org), fb) || e.n(t, "SELECT count(*) FROM incident_route_fallbacks WHERE group_key = $1", fb) != 1 {
				t.Fatalf("groups %v, want D's fallback %s recorded", e.groupKeys(t, e.org), fb)
			}
			if v := counter(t, reg, "dash_alerting_incident_route_fallback_total", "reason", "hold_expired"); v != 1 {
				t.Errorf("fallback{hold_expired} = %v, want 1", v)
			}
			// The grouper resumes: D opens incident 2; E of incident 2 joins D's fallback group.
			e.clock.Set(t0.Add(182 * time.Second))
			e.group(t, ig, w)
			e.fireI(t, e.org, re, 1, "firing", t0.Add(183*time.Second), "y")
			e.clock.Set(t0.Add(183 * time.Second))
			e.group(t, ig, w)
			e.passAt(t, d, w, t0.Add(183*time.Second))
			if got := e.q("SELECT coalesce((SELECT group_key FROM incident_routes WHERE org_id = $1 AND incident_id = $2), '')", uuid.UUID(e.org),
				e.incID(t, e.org, 2)); got != fb {
				t.Errorf("incident 2 records %q, want D's fallback %s", got, fb)
			}
		})
	}
}

// TestIncidentRouteNoGrouperState (#694 §4.5): before the grouper's first visit the ingest holds
// (G = 0) for at most MaxHold, then falls back.
func TestIncidentRouteNoGrouperState(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentTree)
			e.fireI(t, e.org, r, 1, "firing", t0, "e1")
			e.passTimes(t, d, w, t0, 0, 30*time.Second, 150*time.Second)
			if keys := e.groupKeys(t, e.org); len(keys) != 0 {
				t.Fatalf("groups %v within MaxHold without a grouper, want none", keys)
			}
			e.passAt(t, d, w, t0.Add(151*time.Second))
			if keys := e.groupKeys(t, e.org); !slices.Equal(keys, []string{policy.RuleKey("cp-w", r)}) {
				t.Fatalf("groups %v after MaxHold, want the rule's fallback", keys)
			}
		})
	}
}

// TestIncidentRouteAfterRecovery (#694 r1 #4): A was stamped with incident 1 before the grouper
// failed; B's Enter was pruned unread. The recovery opens incident 2 with A and B and maps both
// instances to it; A's NoData and B's firing opening after gap_until go to incident 2's group,
// never incident 1's.
func TestIncidentRouteAfterRecovery(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			// SEV2 heads: the recovery enters live alerts of a known severity only.
			a, b := e.rule(t, e.org, "a", map[string]any{"title": "A"}), e.rule(t, e.org, "b", map[string]any{"title": "B"})
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentTree)
			e.fireI(t, e.org, a, 1, "firing", t0, "e1")
			e.group(t, ig, w)
			// B fired; its event was pruned before the grouper read it: only its transition and
			// instance remain.
			incidentstest.Transition(t, e.tdb.SuperURL, e.org, b, 1, "firing", t0.Add(time.Minute), false)
			incidentstest.Instance(t, e.tdb.SuperURL, e.org, b, 1, "firing", "e1", t0.Add(time.Minute))
			e.q("UPDATE incident_grouper_state SET failed_at = $2 WHERE org_id = $1 RETURNING 'ok'", uuid.UUID(e.org), t0.Add(2*time.Minute))
			e.clock.Set(t0.Add(3 * time.Minute))
			e.group(t, ig, w) // the recovery: gap_until = T0+3m
			i1, i2 := e.incID(t, e.org, 1), e.incID(t, e.org, 2)
			if got := e.q("SELECT string_agg(coalesce(incident_id::text, 'null'), ',' ORDER BY rule_id = $2) FROM alert_instances WHERE org_id = $1",
				uuid.UUID(e.org), b); got != i2.String()+","+i2.String() {
				t.Fatalf("instances map to %s, want incident 2 (%s) for both", got, i2)
			}
			e.fireI(t, e.org, a, 1, "nodata", t0.Add(4*time.Minute), "e1")
			e.emitL(t, e.org, b, 1, "firing", t0.Add(4*time.Minute), map[string]string{"series": "s1", "entity_id": "e1"})
			e.clock.Set(t0.Add(4 * time.Minute))
			e.group(t, ig, w)
			e.passAt(t, d, w, t0.Add(4*time.Minute))
			k2 := policy.IncidentKey("cp-w", i2)
			if n := e.n(t, `SELECT count(*) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
				WHERE g.group_key = $1 AND a.starts_at = $2`, k2, t0.Add(4*time.Minute)); n != 2 {
				t.Errorf("incident 2's group has %d of the new episodes (groups %v), want A's NoData and B's firing", n, e.groupKeys(t, e.org))
			}
			if n := e.n(t, `SELECT count(*) FROM notify_alerts a JOIN notify_groups g ON g.org_id = a.org_id AND g.group_hash = a.group_hash
				WHERE g.group_key = $1 AND a.starts_at >= $2`, policy.IncidentKey("cp-w", i1), t0.Add(3*time.Minute)); n != 0 {
				t.Errorf("incident 1's group has %d episodes opened after the gap, want none", n)
			}
		})
	}
}

// incidentPayloadTree routes team a to cp-w1 and team b to cp-w2, each grouping by incident.
const incidentPayloadTree = `{"groupBy":["@incident"],"routes":[
	{"matchers":[{"name":"team","op":"=","value":"a"}],"receiver":"cp-w1"},
	{"matchers":[{"name":"team","op":"=","value":"b"}],"receiver":"cp-w2"}]}`

// renderTitle renders tpl as the title of a webhook notification of payload n.
func renderTitle(t *testing.T, n notify.Notification, tpl string) string {
	t.Helper()
	out, err := templates.New().Render(itestCtx(t), model.RenderInput{Kind: "webhook", N: &n, Receiver: "r", ExternalURL: "https://dash.example.test",
		Overrides: model.TemplateOverrides{Title: &tpl}}, redact.Default())
	if err != nil {
		t.Fatal(err)
	}
	return out.Title
}

// TestIncidentPayloadScope (#694 r1 #5): incident 1's members routed to two receivers by team: each
// payload carries the incident's number only and its own alerts; nothing of the other receiver's
// alerts; .Incident.Title is its own alerts' alertname.
func TestIncidentPayloadScope(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w1", true)
			e.cp(t, e.org, "cp-w2", false)
			a, b := e.ruleT(t, e.org, "a", "Disk A"), e.ruleT(t, e.org, "b", "Secret B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentPayloadTree)
			e.emitL(t, e.org, a, 1, "firing", t0, map[string]string{"team": "a", "entity_id": "e1"})
			incidentstest.Transition(t, e.tdb.SuperURL, e.org, a, 1, "firing", t0, false)
			e.emitL(t, e.org, b, 1, "firing", t0, map[string]string{"team": "b", "entity_id": "e1"})
			incidentstest.Transition(t, e.tdb.SuperURL, e.org, b, 1, "firing", t0, false)
			e.group(t, ig, w)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			if e.n(t, "SELECT count(*) FROM incidents") != 1 {
				t.Fatal("want one incident")
			}
			uids := e.cpUIDs(t)
			var w1 *notify.Notification
			for _, j := range e.jobs(t, e.org) {
				raw, _ := json.Marshal(j.Payload)
				if uids[j.ContactPoint] == "cp-w1" {
					p := j.Payload
					w1 = &p
					if strings.Contains(string(raw), "Secret B") {
						t.Errorf("cp-w1's payload carries the other receiver's alert: %s", raw)
					}
				}
				if j.Payload.Incident == nil || j.Payload.Incident.ID != "INC-1" || len(j.Payload.Alerts) != 1 {
					t.Errorf("payload %s: incident %v, %d alerts; want INC-1 and its own alert", j.Payload.GroupKey, j.Payload.Incident, len(j.Payload.Alerts))
				}
				var fields map[string]json.RawMessage
				_ = json.Unmarshal(raw, &fields)
				if string(fields["incident"]) != `{"id":"INC-1"}` {
					t.Errorf("payload incident %s, want the number only", fields["incident"])
				}
			}
			if w1 == nil {
				t.Fatal("no job for cp-w1")
			}
			if got := renderTitle(t, *w1, "{{ .Incident.ID }} {{ .Incident.Title }}"); got != "INC-1 Disk A" {
				t.Errorf("cp-w1 title %q, want \"INC-1 Disk A\"", got)
			}
		})
	}
}

// TestIncidentPayloadFailClosed (#694 r1 #5): a rule fallback group carries no incident; nor does a
// group whose (injected) incident key names another organisation's incident.
func TestIncidentPayloadFailClosed(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentTree)
			// Org P's incident, and an incident_routes row of incident 1 naming it.
			incP := uuid.New()
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
				VALUES ($1, $2, 7, 'P', 'SEV2', 'open', now(), now(), now())`, uuid.UUID(e.orgP), incP)
			e.fireI(t, e.org, a, 1, "firing", t0, "e1")
			e.group(t, ig, w)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incident_routes (org_id, incident_id, ref, group_key, created_at, fencing)
				VALUES ($1, $2, 'cp-w', $3, now(), 1)`, uuid.UUID(e.org), e.incID(t, e.org, 1), policy.IncidentKey("cp-w", incP))
			e.fireI(t, e.org, b, 1, "nodata", t0, "") // never grouped: B's fallback group
			e.group(t, ig, w)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			js := e.jobs(t, e.org)
			if len(js) != 2 {
				t.Fatalf("%d jobs (groups %v), want the injected key's and B's fallback", len(js), e.groupKeys(t, e.org))
			}
			for _, j := range js {
				if j.Payload.Incident != nil {
					t.Errorf("payload %s carries incident %v, want none", j.Payload.GroupKey, j.Payload.Incident)
				}
				if got := renderTitle(t, j.Payload, "[{{ .Incident.ID }}]"); got != "[]" {
					t.Errorf("payload %s: .Incident.ID renders %q, want empty", j.Payload.GroupKey, got)
				}
			}
		})
	}
}

// TestIncidentCutoverWaitsForGrouper (#694 code review r1 #1): A and B on one entity fired and were
// ingested under a label route while the grouper lagged, so their transitions are consumed but not
// folded. A save to an incident route waits for the grouper before switching: once it folds them,
// both open episodes join the incident's one group at the new receiver, which pages once.
func TestIncidentCutoverWaitsForGrouper(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-a", true)
			e.cp(t, e.org, "cp-w", false)
			a, b := e.ruleT(t, e.org, "a", "A"), e.ruleT(t, e.org, "b", "B")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-a","groupBy":["alertname"],"routes":[]}`)
			e.fireI(t, e.org, a, 1, "firing", t0, "e1")
			e.fireI(t, e.org, b, 1, "firing", t0, "e1")
			e.passAt(t, d, w, t0)
			if n := e.n(t, "SELECT count(*) FROM alert_events WHERE org_id = $1 AND kind = 'transition' AND consumed_at IS NULL", uuid.UUID(e.org)); n != 0 {
				t.Fatalf("%d transitions not ingested under the label route", n)
			}
			v := e.put(t, e.org, `{"receiver":"cp-w","groupBy":["@incident"],"routes":[]}`)
			e.passAt(t, d, w, t0.Add(5*time.Second))
			if got := e.routedVersion(e.org); got == v {
				t.Fatalf("switched to version %d before the grouper folded the consumed transitions (groups %v)", v, e.groupKeys(t, e.org))
			}
			e.clock.Set(t0.Add(6 * time.Second))
			e.group(t, ig, w)
			e.passTimes(t, d, w, t0, 6*time.Second, 20*time.Second, 30*time.Second)
			if got := e.routedVersion(e.org); got != v {
				t.Fatalf("routed version %d after the grouper folded, want %d", got, v)
			}
			key := policy.IncidentKey("cp-w", e.incID(t, e.org, 1))
			var atW []string
			for _, k := range e.groupKeys(t, e.org) {
				if strings.HasPrefix(k, "r1|cp-w|") {
					atW = append(atW, k)
				}
			}
			if !slices.Equal(atW, []string{key}) {
				t.Fatalf("groups at cp-w %v, want the incident's one group %s", atW, key)
			}
			if js := to(e.sent(t, e.org), "cp-w"); len(js) != 1 || len(js[0].N.Firing) != 2 {
				t.Errorf("cp-w jobs %s, want one page with A and B", summary(js))
			}
		})
	}
}

// TestIncidentCutoverMembershipChanges (#694 code review r2 #1, r3 #1): A's episode is unstamped
// (as a previous release folds it), and a switch to an incident route places it by the membership
// of A that covers the episode's start, the bounds inclusive: a unique cover at joined_at or at
// left_at places it with that incident; no cover, or two (one membership leaves as another joins,
// as a recovery's re-entry at the episode's start does), place it in A's fallback group. Each stays
// placed through a later pass.
func TestIncidentCutoverMembershipChanges(t *testing.T) {
	type row struct {
		inc            int // 1 or 2
		joined, left   time.Duration
		active, hasEnd bool
	}
	cases := []struct {
		name string
		rows []row
		want int // the incident placed with, 0 the fallback
	}{
		{"unique at joined_at", []row{{inc: 1, joined: 0, active: true}}, 1},
		{"unique at left_at", []row{{inc: 1, joined: -time.Minute, left: 0, hasEnd: true}}, 1},
		{"no membership covers", []row{{inc: 1, joined: time.Second, active: true}}, 0},
		{"leave and join at once", []row{{inc: 1, joined: -time.Minute, left: 0, hasEnd: true}, {inc: 2, joined: 0, active: true}}, 0},
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					e := newEnv(t, c)
					e.cp(t, e.org, "cp-a", true)
					e.cp(t, e.org, "cp-w", false)
					a := e.ruleT(t, e.org, "a", "A")
					d, _ := e.dispatcher(t, tt)
					w := e.leader(t)
					t0 := e.clock.Now()
					e.route(t, d, w, e.org, `{"receiver":"cp-a","groupBy":["alertname"],"routes":[]}`)
					ev := e.fireI(t, e.org, a, 1, "firing", t0, "e1")
					e.passAt(t, d, w, t0)
					// As a previous release leaves it: the grouper past A's event, A's memberships
					// written, no stamp and no instance mapping.
					e.q(`INSERT INTO incident_grouper_state (org_id, after_id, fencing, updated_at) VALUES ($1, $2, 1, now()) RETURNING 'ok'`,
						uuid.UUID(e.org), ev)
					incs := map[int]uuid.UUID{1: uuid.New(), 2: uuid.New()}
					for n, id := range incs {
						e.q(`INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
							VALUES ($1, $2, $3, 'I', 'SEV2', 'open', $4, $4, $4) RETURNING 'ok'`, uuid.UUID(e.org), id, n, t0.Add(-time.Hour))
					}
					for _, r := range tc.rows {
						var left *time.Time
						if r.hasEnd {
							l := t0.Add(r.left)
							left = &l
						}
						e.q(`INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at)
							VALUES ($1, $2, $3, $4, 'e1', $5, $5, $6, $7) RETURNING 'ok'`,
							uuid.UUID(e.org), incs[r.inc], a, lhBytes(1), t0.Add(r.joined), !r.hasEnd, left)
					}
					want := policy.RuleKey("cp-w", a)
					if tc.want != 0 {
						want = policy.IncidentKey("cp-w", incs[tc.want])
					}
					v := e.put(t, e.org, `{"receiver":"cp-w","groupBy":["@incident"],"routes":[]}`)
					placed := func() string {
						return e.q(`SELECT coalesce(string_agg(g.group_key, ','), '') FROM notify_alerts n JOIN notify_groups g
							ON g.org_id = n.org_id AND g.group_hash = n.group_hash
							WHERE n.org_id = $1 AND n.rule_id = $2 AND n.ends_at IS NULL AND g.receiver_ref = 'cp-w'`, uuid.UUID(e.org), a)
					}
					e.passAt(t, d, w, t0.Add(2*time.Second))
					if got := e.routedVersion(e.org); got != v {
						t.Fatalf("routed version %d, want %d", got, v)
					}
					if got := placed(); got != want {
						t.Fatalf("A's open episode at cp-w in %q, want %s", got, want)
					}
					e.passTimes(t, d, w, t0, 15*time.Second, time.Minute)
					if got := placed(); got != want {
						t.Errorf("after later passes A's open episode at cp-w in %q, want it still in %s", got, want)
					}
				})
			}
		})
	}
}

// TestDestinationsMatchDispatcher (#764 §3.1): over the captured trees, a rule with a case's labels
// has exactly the destinations the dispatcher delivers its alert to, all of them certain.
func TestDestinationsMatchDispatcher(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			base := e.clock.Now()
			i, checked := 0, 0
			for name, fx := range routingFixtures(t) {
				i++
				if strings.Contains(string(fx.Tree), `"inhibitRules"`) {
					continue
				}
				org := e.newOrg(t, "dest-"+strconv.Itoa(i))
				t0 := base.Add(time.Duration(i) * time.Hour)
				e.clock.Set(t0)
				e.route(t, d, w, org, string(fx.Tree))
				want := map[string]string{}
				for k, cs := range fx.Cases {
					// A rule per case: its title is the alertname, its labels the case's others.
					title, labels := cs.Labels["alertname"], maps.Clone(cs.Labels)
					delete(labels, "alertname")
					uid := "c" + strconv.Itoa(k)
					id := e.rule(t, org, uid, map[string]any{"title": title, "severity": "", "labels": labels})
					e.emitL(t, org, id, 1, "firing", t0.Add(time.Second), labels)
					res, err := e.pol.Destinations(itestCtx(t), rcOf(org), policy.DestRequest{Rule: &policy.RuleIn{UID: uid, Title: title, Labels: labels},
						Readable: core.RuleSet{All: true}})
					if err != nil {
						t.Fatalf("%s case %d: %v", name, k, err)
					}
					set := map[string]bool{}
					for _, x := range res.Rules[0].Now {
						if x.ContactPoint == nil {
							t.Fatalf("%s case %d: no contact point at %v", name, k, x.At)
						}
						set[x.ContactPoint.UID] = true
						// A missing label is unknown to the rule, so only what the labels decide is certain.
						if !x.Certain && len(res.Rules[0].Depends) == 0 {
							t.Errorf("%s case %d: %v is not certain and depends on nothing", name, k, x.At)
						}
					}
					if len(res.Rules[0].Depends) == 0 {
						want[fp(id, 1)] = setOf(set)
					}
				}
				e.passTimes(t, d, w, t0, time.Second, 1500*time.Millisecond, 11*time.Second, 31*time.Second, 5*time.Minute+time.Second)
				got := map[string]map[string]bool{}
				for _, j := range e.sent(t, org) {
					for _, f := range j.N.Firing {
						if got[f] == nil {
							got[f] = map[string]bool{}
						}
						got[f][j.CP] = true
					}
				}
				for f, x := range want {
					checked++
					if setOf(got[f]) != x {
						t.Errorf("%s: %s was delivered to {%s}, the destinations are {%s}", name, f, setOf(got[f]), x)
					}
				}
			}
			if checked < 30 {
				t.Errorf("%d cases checked", checked)
			}
		})
	}
}
