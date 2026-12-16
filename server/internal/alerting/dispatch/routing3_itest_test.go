//go:build itest

package dispatch

import (
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// routingFixture is one file of wire/fixtures/routing.
type routingFixture struct {
	Tree  json.RawMessage `json:"tree"`
	Cases []struct {
		Labels map[string]string `json:"labels"`
		// Active and InhibitedBy are an inhibition case's sources and expected rule (#635).
		Active      []map[string]string `json:"active"`
		InhibitedBy *string             `json:"inhibitedBy"`
		Expect      []struct {
			Ref         string            `json:"ref"`
			RouteNames  []string          `json:"routeNames"`
			GroupLabels map[string]string `json:"groupLabels"`
		} `json:"expect"`
	} `json:"cases"`
}

func routingFixtures(t *testing.T) map[string]routingFixture {
	t.Helper()
	files, err := filepath.Glob("../../../../wire/fixtures/routing/*.json")
	if err != nil || len(files) < 12 {
		t.Fatalf("fixtures: %v (%d)", err, len(files))
	}
	out := map[string]routingFixture{}
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // the repository's fixtures
		if err != nil {
			t.Fatal(err)
		}
		var fx routingFixture
		if err := json.Unmarshal(b, &fx); err != nil {
			t.Fatal(err)
		}
		out[filepath.Base(f)] = fx
	}
	return out
}

// groupsAll reports whether the node at names groups by every label ("...", inherited).
func groupsAll(t *testing.T, raw json.RawMessage, names []string) bool {
	t.Helper()
	tr, fe := policy.ParseTree(raw)
	if fe != nil {
		t.Fatal(fe)
	}
	all := tr.GroupBy != nil && len(*tr.GroupBy) == 1 && (*tr.GroupBy)[0] == policy.AllLabels
	rs := tr.Routes
	for _, n := range names {
		for i := range rs {
			if rs[i].Name == n {
				if rs[i].GroupBy != nil {
					all = len(*rs[i].GroupBy) == 1 && (*rs[i].GroupBy)[0] == policy.AllLabels
				}
				rs = rs[i].Routes
				break
			}
		}
	}
	return all
}

// newOrg inserts an organisation with contact points cp-a, cp-b, cp-c and the default cp-d.
func (e *henv) newOrg(t *testing.T, slug string) core.OrgID {
	t.Helper()
	org, _ := core.NewOrgID()
	storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), slug)
	for _, uid := range []string{"cp-a", "cp-b", "cp-c"} {
		e.cp(t, org, uid, false)
	}
	e.cp(t, org, "cp-d", true)
	return org
}

// routingLabels are an alert's routing labels: its series labels with the rule's.
func routingLabels(series map[string]string, rule uuid.UUID, title string) map[string]string {
	out := maps.Clone(series)
	out["alertname"] = title
	out["pulsus_rule_uid"] = "u-" + strings.ToLower(title)
	out["alertstate"] = "firing"
	out["pulsus_state"] = "firing"
	return out
}

// deliveredGroups maps each firing fingerprint to the (contact point, group key) pairs of jobs.
func deliveredGroups(js []sentJob) map[string]map[string]bool {
	out := map[string]map[string]bool{}
	for _, j := range js {
		for _, f := range j.N.Firing {
			if out[f] == nil {
				out[f] = map[string]bool{}
			}
			out[f][j.CP+" "+j.N.GroupKey] = true
		}
	}
	return out
}

func setOf(m map[string]bool) string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return strings.Join(out, "; ")
}

// TestRoutingParity (itest:routing-parity, ALR-074, #635): every captured fixture tree, saved and
// switched, delivers each case's firing to exactly the expected contact points and group keys; an
// inhibition case (its own organisation, its sources fired first) is not delivered when inhibited.
func TestRoutingParity(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			base := e.clock.Now()
			i := 0
			for name, fx := range routingFixtures(t) {
				i++
				if strings.Contains(string(fx.Tree), `"inhibitRules"`) {
					e.inhibitParity(t, d, w, base.Add(time.Duration(i)*time.Hour), name, fx)
					continue
				}
				org := e.newOrg(t, fmt.Sprintf("parity-%d", i))
				rules := map[string]uuid.UUID{}
				for _, title := range []string{"A", "B", "C", "D"} {
					rules[title] = e.ruleT(t, org, "u-"+strings.ToLower(title), title)
				}
				t0 := base.Add(time.Duration(i) * time.Hour)
				e.clock.Set(t0)
				e.route(t, d, w, org, string(fx.Tree))
				want := map[string]map[string]bool{}
				for k, cs := range fx.Cases {
					title := cs.Labels["alertname"]
					series := maps.Clone(cs.Labels)
					delete(series, "alertname")
					lh := byte(k + 1)
					e.emitL(t, org, rules[title], lh, "firing", t0.Add(time.Second), series)
					f := fp(rules[title], lh)
					want[f] = map[string]bool{}
					for _, x := range cs.Expect {
						cp := x.Ref
						if cp == policy.DefaultRef {
							cp = "cp-d"
						}
						gl := x.GroupLabels
						if groupsAll(t, fx.Tree, x.RouteNames) {
							gl = routingLabels(series, rules[title], title)
						}
						want[f][cp+" "+policy.GroupKey(x.Ref, gl)] = true
					}
				}
				e.passTimes(t, d, w, t0, time.Second, 1500*time.Millisecond, 11*time.Second, 31*time.Second, 5*time.Minute+time.Second)
				got := deliveredGroups(e.sent(t, org))
				for f, wantSet := range want {
					if setOf(got[f]) != setOf(wantSet) {
						t.Errorf("%s: %s delivered to {%s}, want {%s}", name, f, setOf(got[f]), setOf(wantSet))
					}
				}
			}
		})
	}
}

// inhibitParity runs an inhibition fixture's cases, each in its own organisation: the sources
// (rule titled by their alertname, else S) fire first, then the target (rule T); the target is
// delivered to its expected group exactly when it is not inhibited.
func (e *henv) inhibitParity(t *testing.T, d *Dispatcher, w writer, base time.Time, name string, fx routingFixture) {
	t.Helper()
	for k, cs := range fx.Cases {
		org := e.newOrg(t, fmt.Sprintf("inh-%s-%d", name[:2], k))
		rules := map[string]uuid.UUID{}
		ruleOf := func(labels map[string]string, def string) (uuid.UUID, string) {
			title := def
			if a, ok := labels["alertname"]; ok {
				title = a
			}
			if _, ok := rules[title]; !ok {
				rules[title] = e.ruleT(t, org, "u-"+strings.ToLower(title), title)
			}
			return rules[title], title
		}
		t0 := base.Add(time.Duration(k) * time.Minute)
		e.clock.Set(t0)
		e.route(t, d, w, org, string(fx.Tree))
		for j, src := range cs.Active {
			r, _ := ruleOf(src, "S")
			series := maps.Clone(src)
			delete(series, "alertname")
			e.emitL(t, org, r, byte(j+1), "firing", t0.Add(time.Second), series)
		}
		tr, _ := ruleOf(cs.Labels, "T")
		series := maps.Clone(cs.Labels)
		delete(series, "alertname")
		e.emitL(t, org, tr, 100, "firing", t0.Add(2*time.Second), series)
		e.passTimes(t, d, w, t0, 2*time.Second, 12*time.Second)
		f := fp(tr, 100)
		got := deliveredGroups(e.sent(t, org))[f]
		want := map[string]bool{}
		if cs.InhibitedBy == nil {
			for _, x := range cs.Expect {
				cp := x.Ref
				if cp == policy.DefaultRef {
					cp = "cp-d"
				}
				want[cp+" "+policy.GroupKey(x.Ref, x.GroupLabels)] = true
			}
		}
		if setOf(got) != setOf(want) {
			t.Errorf("%s case %d (inhibited by %v): the target was delivered to {%s}, want {%s}", name, k, cs.InhibitedBy, setOf(got), setOf(want))
		}
	}
}

// TestSimulatorParity (itest:routing-simulator-parity, ALR-072, N9): the simulator predicts the
// dispatcher: (a) at version 0 the legacy group key of the rule; (b) "routed" the delivery under
// the routed version while a newer head is saved and not yet switched, "head" the delivery after
// the switch; (c) for three fixture trees and 60 label sets each, the matches are the groups and
// jobs, and the trace names the failing matchers.
func TestSimulatorParity(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ctx := itestCtx(t)
			t0 := e.clock.Now()

			// (a) Version 0.
			org := e.newOrg(t, "sim-a")
			u := e.ruleT(t, org, "u-a", "A")
			e.emitL(t, org, u, 1, "firing", t0, map[string]string{})
			e.passTimes(t, d, w, t0, 0, 200*time.Millisecond)
			sim, err := e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: routingLabels(map[string]string{}, u, "A")})
			if err != nil {
				t.Fatalf("simulate: %v", err)
			}
			js := e.sent(t, org)
			if len(js) != 1 || sim.Version != 0 || len(sim.Matches) != 1 || sim.Matches[0].GroupKey == nil ||
				*sim.Matches[0].GroupKey != js[0].N.GroupKey || sim.Matches[0].Receiver.UID == nil || *sim.Matches[0].Receiver.UID != js[0].CP {
				t.Fatalf("(a) simulated %+v, sent %s", sim, summary(js))
			}

			// (b) Routed v1, head v2 saved, the dispatcher paused.
			org = e.newOrg(t, "sim-b")
			a := e.ruleT(t, org, "u-a", "A")
			e.clock.Set(t0.Add(time.Hour))
			e.route(t, d, w, org, `{"receiver":"cp-a","routes":[]}`)
			e.put(t, org, `{"receiver":"cp-b","routes":[]}`)
			labels := routingLabels(map[string]string{"x": "1"}, a, "A")
			routed, err := e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: labels, Version: "routed"})
			if err != nil {
				t.Fatal(err)
			}
			head, err := e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: labels, Version: "head"})
			if err != nil {
				t.Fatal(err)
			}
			if routed.Version != 1 || head.Version != 2 || *routed.Matches[0].Receiver.UID != "cp-a" || *head.Matches[0].Receiver.UID != "cp-b" {
				t.Fatalf("(b) routed %+v head %+v", routed, head)
			}
			e.emitL(t, org, a, 1, "firing", t0.Add(time.Hour+time.Second), map[string]string{"x": "1"})
			e.passTimes(t, d, w, t0.Add(time.Hour), time.Second, 11*time.Second)
			js = e.sent(t, org)
			if len(js) != 1 || js[0].CP != "cp-b" || js[0].N.GroupKey != *head.Matches[0].GroupKey {
				t.Fatalf("(b) sent %s, want the head's prediction %s", summary(js), *head.Matches[0].GroupKey)
			}

			// (c) Three fixture trees, 60 label sets each.
			fxs := routingFixtures(t)
			for n, name := range []string{"02-continue.json", "09-deep.json", "10-regex.json"} {
				org := e.newOrg(t, fmt.Sprintf("sim-c%d", n))
				rules := map[string]uuid.UUID{}
				for _, title := range []string{"A", "B", "C", "D"} {
					rules[title] = e.ruleT(t, org, "u-"+strings.ToLower(title), title)
				}
				tc := t0.Add(time.Duration(2+n) * time.Hour)
				e.clock.Set(tc)
				e.route(t, d, w, org, string(fxs[name].Tree))
				r := rand.New(rand.NewPCG(uint64(n), 575)) //nolint:gosec // reproducible label sets, not a secret
				want := map[string]map[string]bool{}
				for k := range 60 {
					title := []string{"A", "B", "C", "D"}[r.IntN(4)]
					series := map[string]string{}
					for key, vals := range map[string][]string{"team": {"a", "b", "db", ""}, "severity": {"crit", "warn", "info", ""},
						"env": {"prod", "dev1", ""}, "region": {"eu", "EU", "us", ""}} {
						if v := vals[r.IntN(len(vals))]; v != "" {
							series[key] = v
						}
					}
					ls := routingLabels(series, rules[title], title)
					sim, err := e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: ls})
					if err != nil {
						t.Fatal(err)
					}
					f := fp(rules[title], byte(k+1))
					want[f] = map[string]bool{}
					for _, m := range sim.Matches {
						want[f][*m.Receiver.UID+" "+*m.GroupKey] = true
					}
					for _, s := range sim.Trace {
						if s.Evaluated && !s.Matched {
							if s.Failed == nil || s.Failed.Matcher == "" {
								t.Errorf("%s: step %s failed without naming its matcher", name, s.RouteID)
								continue
							}
							lname := strings.FieldsFunc(s.Failed.Matcher, func(r rune) bool { return r == '=' || r == '!' || r == '~' })[0]
							if v, ok := ls[lname]; (ok && (s.Failed.Value == nil || *s.Failed.Value != v)) || (!ok && s.Failed.Value != nil) {
								t.Errorf("%s: step %s names %s with value %v, labels %v", name, s.RouteID, s.Failed.Matcher, s.Failed.Value, ls)
							}
						}
					}
					e.emitL(t, org, rules[title], byte(k+1), "firing", tc.Add(time.Second), series)
				}
				e.passTimes(t, d, w, tc, time.Second, 11*time.Second, 5*time.Minute+time.Second)
				got := deliveredGroups(e.sent(t, org))
				for f, wantSet := range want {
					if setOf(got[f]) != setOf(wantSet) {
						t.Errorf("%s: %s delivered to {%s}, simulated {%s}", name, f, setOf(got[f]), setOf(wantSet))
					}
				}
			}

			// (d) An owner-of-origin route (#703) with the ownership seam unset: the fallback pages, as
			// the simulator's receiver says, in the incident key its owner placeholder stands for.
			org = e.newOrg(t, "sim-d")
			e.cp(t, org, "fallback", false)
			o := e.ruleT(t, org, "u-o", "O")
			ig := e.incGrouper(t, w)
			td := t0.Add(10 * time.Hour)
			e.clock.Set(td)
			e.route(t, d, w, org, `{"receiver":"fallback","groupBy":["@incident"],"ownerOfOrigin":true,"routes":[]}`)
			e.fireI(t, org, o, 1, "firing", td, "e1")
			e.clock.Set(td.Add(time.Second))
			e.group(t, ig, w)
			e.passTimes(t, d, w, td, time.Second, 11*time.Second)
			sim, err = e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: routingLabels(map[string]string{"entity_id": "e1"}, o, "O")})
			if err != nil || len(sim.Matches) != 1 {
				t.Fatalf("(d) simulate = %+v, %v", sim, err)
			}
			m := sim.Matches[0]
			js = e.sent(t, org)
			if len(js) != 1 || !m.OwnerOfOrigin || m.Receiver.UID == nil || *m.Receiver.UID != js[0].CP || m.GroupKey == nil ||
				!strings.HasPrefix(js[0].N.GroupKey, *m.GroupKey+"=") {
				t.Errorf("(d) simulated %+v (key %v), sent %s %v", m, m.GroupKey, summary(js), js)
			}
		})
	}
}
