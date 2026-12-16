//go:build itest

package dispatch

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The routing part B itests (#635): the simulator's inhibition, scoped sources, tenancy, the
// rule_routes retention and imported timings.

// checkTargetFailed checks each inhibition step's TargetFailed: a rule whose target side does not
// match names its first failing matcher with the target's value (nil when the label is missing).
func checkTargetFailed(t *testing.T, what string, steps []policy.InhibitStep, labels map[string]string) {
	t.Helper()
	for _, st := range steps {
		if st.TargetMatched {
			if st.TargetFailed != nil {
				t.Errorf("%s: step %s matched and failed", what, st.Name)
			}
			continue
		}
		if st.TargetFailed == nil || st.TargetFailed.Matcher == "" {
			t.Errorf("%s: step %s did not match and names no matcher", what, st.Name)
			continue
		}
		lname := strings.FieldsFunc(st.TargetFailed.Matcher, func(r rune) bool { return r == '=' || r == '!' || r == '~' })[0]
		if v, ok := labels[lname]; (ok && (st.TargetFailed.Value == nil || *st.TargetFailed.Value != v)) || (!ok && st.TargetFailed.Value != nil) {
			t.Errorf("%s: step %s names %s with value %v, labels %v", what, st.Name, st.TargetFailed.Matcher, st.TargetFailed.Value, labels)
		}
	}
}

func inhibitedName(sim policy.SimResult) string {
	if sim.Inhibition.InhibitedBy == nil {
		return ""
	}
	return sim.Inhibition.InhibitedBy.Name
}

// TestSimulatorInhibitParity (itest:routing-simulator-parity, ALR-072, #635 §3.3): the simulator's
// inhibitedBy is the dispatcher's: (a) over the live sources; (b) over given sources, every
// inhibition fixture case; (c) three fixture trees and 40 label sets each, every alert a source
// of the others; and each rule's step names its failing target matcher.
func TestSimulatorInhibitParity(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ctx := itestCtx(t)
			t0 := e.clock.Now()
			fxs := routingFixtures(t)

			// (a) The live sources.
			org := e.newOrg(t, "isim-a")
			nd, s, tg := e.ruleT(t, org, "u-nodedown", "NodeDown"), e.ruleT(t, org, "u-s", "S"), e.ruleT(t, org, "u-t", "T")
			e.route(t, d, w, org, string(fxs["16-inhibit-multi.json"].Tree))
			e.emitL(t, org, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			e.emitL(t, org, nd, 1, "firing", t0, map[string]string{"node": "n1"})
			e.passAt(t, d, w, t0)
			targets := []map[string]string{{"severity": "warning", "cluster": "a", "node": "n1"}, {"severity": "info", "node": "n1"},
				{"severity": "info", "node": "n2"}}
			want := map[string]string{}
			for i, series := range targets {
				sim, err := e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: routingLabels(series, tg, "T")})
				if err != nil {
					t.Fatal(err)
				}
				if sim.Inhibition.Scope != "all" {
					t.Errorf("(a) scope %q, want all", sim.Inhibition.Scope)
				}
				want[fp(tg, byte(i+1))] = inhibitedName(sim)
				e.emitL(t, org, tg, byte(i+1), "firing", t0.Add(time.Second), series)
			}
			if want[fp(tg, 1)] != "R1" || want[fp(tg, 2)] != "R2" || want[fp(tg, 3)] != "" {
				t.Fatalf("(a) simulated %v, want R1, R2, none", want)
			}
			e.passTimes(t, d, w, t0, time.Second, 11*time.Second)
			got := deliveredGroups(e.sent(t, org))
			for f, by := range want {
				if (len(got[f]) == 0) != (by != "") {
					t.Errorf("(a) %s: simulated inhibited by %q, delivered to {%s}", f, by, setOf(got[f]))
				}
			}

			// (b) Given sources: every inhibition fixture case.
			n := 0
			for name, fx := range fxs {
				if !strings.Contains(string(fx.Tree), `"inhibitRules"`) {
					continue
				}
				for k, cs := range fx.Cases {
					n++
					sources := cs.Active
					if sources == nil {
						sources = []map[string]string{}
					}
					sim, err := e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: cs.Labels, Draft: fx.Tree, Sources: sources, HasSources: true})
					if err != nil {
						t.Fatalf("(b) %s case %d: %v", name, k, err)
					}
					wantBy := ""
					if cs.InhibitedBy != nil {
						wantBy = *cs.InhibitedBy
					}
					if got := inhibitedName(sim); got != wantBy {
						t.Errorf("(b) %s case %d: simulated %q, want %q", name, k, got, wantBy)
					}
					checkTargetFailed(t, fmt.Sprintf("(b) %s case %d", name, k), sim.Inhibition.Rules, cs.Labels)
				}
			}
			if n < 27 {
				t.Errorf("(b) %d cases, want every inhibition case (27)", n)
			}

			// (c) Three trees, 40 label sets each: every alert is a live source of the others.
			for m, name := range []string{"14-inhibit-equal.json", "15-inhibit-two-sided.json", "16-inhibit-multi.json"} {
				org := e.newOrg(t, fmt.Sprintf("isim-c%d", m))
				rules := map[string]uuid.UUID{"NodeDown": e.ruleT(t, org, "u-nodedown", "NodeDown"), "T": e.ruleT(t, org, "u-t", "T")}
				tc := t0.Add(time.Duration(m+1) * time.Hour)
				e.clock.Set(tc)
				e.route(t, d, w, org, string(fxs[name].Tree))
				r := rand.New(rand.NewPCG(uint64(m), 635)) //nolint:gosec // reproducible label sets, not a secret
				type alert struct {
					rule   uuid.UUID
					title  string
					series map[string]string
				}
				var alerts []alert
				for k := range 40 {
					title := []string{"NodeDown", "T", "T"}[r.IntN(3)]
					series := map[string]string{}
					for key, vals := range map[string][]string{"severity": {"critical", "warning", "info", ""}, "cluster": {"a", "b", ""},
						"node": {"n1", "n2", ""}, "team": {"x", "y", ""}, "svc": {"1", "2", ""}} {
						if v := vals[r.IntN(len(vals))]; v != "" {
							series[key] = v
						}
					}
					alerts = append(alerts, alert{rules[title], title, series})
					e.emitL(t, org, rules[title], byte(k+1), "firing", tc.Add(time.Second), series)
				}
				e.passAt(t, d, w, tc.Add(time.Second))
				want := map[string]string{}
				for k, a := range alerts {
					ls := routingLabels(a.series, a.rule, a.title)
					sim, err := e.pol.Simulate(ctx, rcOf(org), policy.SimRequest{Labels: ls})
					if err != nil {
						t.Fatal(err)
					}
					want[fp(a.rule, byte(k+1))] = inhibitedName(sim)
					checkTargetFailed(t, fmt.Sprintf("(c) %s set %d", name, k), sim.Inhibition.Rules, ls)
				}
				e.passTimes(t, d, w, tc, 12*time.Second, 5*time.Minute+time.Second)
				got := deliveredGroups(e.sent(t, org))
				inhibited := 0
				for f, by := range want {
					if by != "" {
						inhibited++
					}
					if (len(got[f]) == 0) != (by != "") {
						t.Errorf("(c) %s: %s simulated inhibited by %q, delivered to {%s}", name, f, by, setOf(got[f]))
					}
				}
				t.Logf("(c) %s: %d of 40 inhibited", name, inhibited)
			}
		})
	}
}

// TestSimulatorScopedSource (T16-036, plan reviews r1 #3, r2 #3): a caller who reads T1 only gets
// scope "readable" and the note, and answers byte-equal to those with T2's source deleted, for
// targets in clusters a, b and z; an organisation-wide caller sees c=a inhibited.
func TestSimulatorScopedSource(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.org, "cp-a", false)
			t1, t2 := e.ruleT(t, e.org, "t1", "T1"), e.ruleT(t, e.org, "t2", "T2")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, inhTree("", inhR1))
			e.emitL(t, e.org, t2, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			e.passAt(t, d, w, t0)
			scoped := &core.RuleSet{IDs: []uuid.UUID{t1}, OwnerTeams: []string{""}}
			ask := func(cluster string, rs *core.RuleSet) policy.SimResult {
				sim, err := e.pol.Simulate(itestCtx(t), rcOf(e.org), policy.SimRequest{Readable: rs,
					Labels: routingLabels(map[string]string{"severity": "warning", "cluster": cluster}, t1, "T1")})
				if err != nil {
					t.Fatal(err)
				}
				return sim
			}
			before := map[string]string{}
			for _, cl := range []string{"a", "b", "z"} {
				sim := ask(cl, scoped)
				if sim.Inhibition.Scope != "readable" || sim.Inhibition.Note != "Sources outside your rule scope were not evaluated" {
					t.Errorf("cluster %s: scope %q note %q", cl, sim.Inhibition.Scope, sim.Inhibition.Note)
				}
				b, _ := json.Marshal(sim)
				before[cl] = string(b)
			}
			if sim := ask("a", nil); inhibitedName(sim) != "R1" || sim.Inhibition.Scope != "all" {
				t.Errorf("organisation-wide: %+v, want c=a inhibited by R1", sim.Inhibition)
			}
			e.super.String("SELECT set_config('pulsus.dispatcher', '3', false)")
			if _, err := e.super.Rows("DELETE FROM inhibit_sources WHERE org_id = $1 AND rule_id = $2", uuid.UUID(e.org), t2); err != nil {
				t.Fatal(err)
			}
			for _, cl := range []string{"a", "b", "z"} {
				b, _ := json.Marshal(ask(cl, scoped))
				if string(b) != before[cl] {
					t.Errorf("cluster %s: the scoped answer depends on T2's source:\n%s\n%s", cl, before[cl], b)
				}
			}
		})
	}
}

// TestInhibitRLS (T11-003): a source in organisation P never inhibits a target in O: paged.
func TestInhibitRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			for _, org := range []core.OrgID{e.org, e.orgP} {
				e.cp(t, org, "cp-d", true)
				e.cp(t, org, "cp-a", false)
			}
			s, tg := e.ruleT(t, e.orgP, "s", "S"), e.ruleT(t, e.org, "t", "T")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.orgP, inhTree("", inhR1))
			e.route(t, d, w, e.org, inhTree("", inhR1))
			e.emitL(t, e.orgP, s, 1, "firing", t0, map[string]string{"severity": "critical", "cluster": "a"})
			e.emitL(t, e.org, tg, 1, "firing", t0, map[string]string{"severity": "warning", "cluster": "a"})
			e.passTimes(t, d, w, t0, 0, time.Second)
			if js := to(e.sent(t, e.org), "cp-a"); len(js) != 1 || js[0].N.Reason != "first" {
				t.Errorf("O's target got %s, want first (P's source is not O's)", summary(js))
			}
		})
	}
}

// TestRuleRoutesPrune (plan review #5): rows seen 40 days ago are kept for a live rule at a route
// of the routed version, and pruned for a route id in neither the routed nor the head version.
func TestRuleRoutesPrune(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			r := e.ruleT(t, e.org, "r", "R")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			e.route(t, d, w, e.org, `{"groupBy":["team"],"routes":[{"name":"a","matchers":[{"name":"team","op":"=","value":"a"}]}]}`)
			live := mustCompileTree(t, e, e.org).Root().ID
			e.super.String("SELECT set_config('pulsus.dispatcher', '3', false)")
			for _, id := range []string{live, "r0000000000000001"} {
				storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO rule_routes (org_id, rule_id, route_id, seen_at) VALUES ($1, $2, $3, now() - interval '40 days')",
					uuid.UUID(e.org), r, id)
			}
			if _, err := d.Prune(itestCtx(t), time.Now()); err != nil {
				t.Fatal(err)
			}
			if got := e.q("SELECT coalesce(string_agg(route_id, ',' ORDER BY route_id), '') FROM rule_routes WHERE org_id = $1", e.org); got != live {
				t.Errorf("rule_routes left %q, want only the routed route %s", got, live)
			}
		})
	}
}

// TestImportedTimingsDeliver (ALR-074, T16-025): an imported root without group_wait waits 10 s,
// its child with group_wait 30s waits 30 s.
func TestImportedTimingsDeliver(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-d", true)
			e.cp(t, e.org, "cp-a", false)
			r := e.ruleT(t, e.org, "r", "R")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			doc := "route:\n  receiver: cp-d\n  group_by: [team]\n  routes:\n    - matchers: ['team=\"a\"']\n      receiver: cp-a\n      group_wait: 30s\n"
			res, err := e.pol.Import(itestCtx(t), rcOf(e.org), []byte(doc), policy.ImportOptions{IfMatch: e.head(t, e.org)})
			if err != nil || !res.Changed {
				t.Fatalf("import: %+v, %v", res, err)
			}
			e.passAt(t, d, w, t0)
			if e.routedVersion(e.org) != res.Version {
				t.Fatalf("the import was not switched to")
			}
			e.emitL(t, e.org, r, 1, "firing", t0, map[string]string{"team": "b"})
			e.emitL(t, e.org, r, 2, "firing", t0, map[string]string{"team": "a"})
			e.passAt(t, d, w, t0.Add(time.Second))
			for gk, wait := range map[string]time.Duration{`r1|@default|{team="b"}`: 10 * time.Second, `r1|cp-a|{team="a"}`: 30 * time.Second} {
				if got := e.nextFlush(t, e.org, gk); !got.Equal(t0.Add(wait)) {
					t.Errorf("%s: first deadline %v, want t0 + %v", gk, got.Sub(t0), wait)
				}
			}
		})
	}
}
