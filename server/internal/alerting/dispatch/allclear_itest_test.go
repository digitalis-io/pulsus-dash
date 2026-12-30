//go:build itest

package dispatch

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// The false all-clear: an alert was told, changes its state (Firing, NoData, Error) and is inhibited in the new
// one. The receiver must not hear that it ended before it has, and must hear so once when it has.

// podsTree routes the pods' alerts to receiver, grouped by app, and the rest to the default; a node that is down
// mutes its pods. extra are more routes, before the pods'.
func podsTree(receiver, extra string) string {
	return `{"groupBy":["app"],"groupWait":"1s","groupInterval":"1m","repeatInterval":"12h","routes":[` + extra +
		`{"name":"pods","matchers":[{"name":"alertname","op":"=","value":"PodNotReady"}],"receiver":"` + receiver + `"}],"inhibitRules":[` +
		`{"name":"node down mutes its pods","sourceMatchers":[{"name":"alertname","op":"=","value":"NodeDown"}],` +
		`"targetMatchers":[{"name":"alertname","op":"=","value":"PodNotReady"}],"equal":["node"]}]}`
}

// podEnv is a cluster whose pods page the contact point oncall: PagerDuty and a webhook.
type podEnv struct {
	*henv
	d         *Dispatcher
	w         *twriter
	pd        *notifytest.EventsRoute
	node, pod uuid.UUID
	t0        time.Time
}

func (x *podEnv) hook() map[string]any {
	return map[string]any{"uid": "hook", "kind": "webhook", "settings": map[string]any{"url": map[string]string{"value": x.rc.URL + "/oncall"}}}
}

func newPodEnv(t *testing.T, c storetest.Cluster, tree string, opts ...func(*envOptions)) *podEnv {
	t.Helper()
	x := &podEnv{henv: newEnv(t, c, opts...)}
	x.cp(t, x.org, "platform", true)
	x.cp(t, x.org, "second", false)
	x.pd = notifytest.PagerDutyEvents().NewRoute(t, nil)
	x.pdCreate(t, x.pdContacts(), "oncall", false, nil, pdInteg("pd", x.pd.Key), x.hook())
	x.node, x.pod = x.ruleT(t, x.org, "node-down", "NodeDown"), x.ruleT(t, x.org, "pod-not-ready", "PodNotReady")
	x.takeOver(t)
	x.t0 = x.clock.Now()
	x.route(t, x.d, x.w, x.org, tree)
	return x
}

// takeOver makes a new leader with a new dispatcher.
func (x *podEnv) takeOver(t *testing.T) {
	t.Helper()
	x.d, _ = x.dispatcher(t, tt)
	x.w = x.leader(t)
}

// podIs moves the pod lh of node to a state at s seconds; nodeIs the node.
func (x *podEnv) podIs(t *testing.T, lh byte, node, to string, s int) {
	t.Helper()
	x.emitL(t, x.org, x.pod, lh, to, x.at(s), map[string]string{"app": "shop", "pod": fmt.Sprintf("shop-%d", lh), "node": node})
}

func (x *podEnv) nodeIs(t *testing.T, lh byte, node, to string, s int) {
	t.Helper()
	x.emitL(t, x.org, x.node, lh, to, x.at(s), map[string]string{"node": node})
}

func (x *podEnv) at(s int) time.Time { return x.t0.Add(time.Duration(s) * time.Second) }

func (x *podEnv) passS(t *testing.T, ss ...int) {
	t.Helper()
	for _, s := range ss {
		x.passAt(t, x.d, x.w, x.at(s))
	}
}

// heard checks the PagerDuty events and the messages of the oncall webhook ("reason[firing|resolved]") so far.
func (x *podEnv) heard(t *testing.T, when, events string, hook ...string) {
	t.Helper()
	x.settle(t)
	if got := actions(x.pd.Events()); got != events {
		t.Fatalf("%s: PagerDuty heard %q, want %q", when, got, events)
	}
	var got []string
	for _, b := range posted(t, x.rc.Posts()) {
		if b["receiver"] != "oncall" {
			continue
		}
		var firing, resolved []string
		for _, a := range alertsOf(b) {
			s := label(a, "pod") + ":" + label(a, "pulsus_state")
			if a["status"] == "firing" {
				firing = append(firing, s)
			} else {
				resolved = append(resolved, s)
			}
		}
		slices.Sort(firing)
		slices.Sort(resolved)
		got = append(got, fmt.Sprintf("%v[%s|%s]", b["notificationReason"], strings.Join(firing, " "), strings.Join(resolved, " ")))
	}
	if !slices.Equal(got, hook) {
		t.Fatalf("%s: the webhook heard\n%q, want\n%q", when, got, hook)
	}
}

// incidents is "open" or "closed" per PagerDuty incident.
func (x *podEnv) incidents() string {
	var out []string
	for _, i := range x.pd.Incidents() {
		out = append(out, map[bool]string{false: "open", true: "closed"}[i.Resolved])
	}
	return strings.Join(out, ",")
}

// TestInhibitedStateChangeKeepsIncident: a pod's alert has paged; its node dies, which mutes it, and its series
// vanish: NoData (or Error). The incident stays open, whatever happens meanwhile, until the pod's alert is over.
func TestInhibitedStateChangeKeepsIncident(t *testing.T) {
	const first, over = "first[shop-1:firing|]", "all_resolved[|shop-1:firing]"
	byState := `{"name":"no data","matchers":[{"name":"pulsus_state","op":"=","value":"nodata"}],"receiver":"second"},`
	for _, k := range []struct {
		name, state, extra string
		run                func(t *testing.T, x *podEnv)
	}{
		{"recovers while the node is down", "nodata", "", func(t *testing.T, x *podEnv) {
			x.podIs(t, 1, "n1", "resolved", 80)
			x.passS(t, 121, 181, 241)
			x.heard(t, "the pod is back", "trigger,resolve", first, over)
			js := to(x.sent(t, x.org), "oncall")
			if end := js[len(js)-1].N.EndsAt[fp(x.pod, 1)]; !end.Equal(x.at(80)) {
				t.Errorf("the alert ended at %v, want %v, when the pod came back", end, x.at(80))
			}
		}},
		{"Error, recovers while the node is down", "error", "", func(t *testing.T, x *podEnv) {
			x.podIs(t, 1, "n1", "resolved", 80)
			x.passS(t, 121, 181)
			x.heard(t, "the pod is back", "trigger,resolve", first, over)
		}},
		{"the node comes back first", "nodata", "", func(t *testing.T, x *podEnv) {
			x.nodeIs(t, 9, "n1", "resolved", 80)
			x.passS(t, 121)
			told := "new_alerts[shop-1:nodata|shop-1:firing]"
			x.heard(t, "the node is back", "trigger,trigger", first, told)
			if got := x.incidents(); got != "open" {
				t.Fatalf("incidents %s, want the one still open", got)
			}
			x.podIs(t, 1, "n1", "resolved", 130)
			x.passS(t, 181, 241)
			x.heard(t, "the pod is back", "trigger,trigger,resolve", first, told, "all_resolved[|shop-1:nodata]")
		}},
		{"changes its state again and again", "nodata", "", func(t *testing.T, x *podEnv) {
			x.podIs(t, 1, "n1", "error", 80)
			x.passS(t, 121)
			x.podIs(t, 1, "n1", "firing", 130)
			x.passS(t, 181)
			x.podIs(t, 1, "n1", "nodata", 190)
			x.passS(t, 241)
			x.heard(t, "still down", "trigger", first)
			x.podIs(t, 1, "n1", "resolved", 250)
			x.passS(t, 301, 361)
			x.heard(t, "the pod is back", "trigger,resolve", first, over)
		}},
		{"a failover between the steps", "nodata", "", func(t *testing.T, x *podEnv) {
			x.takeOver(t)
			x.passS(t, 121)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.d.withHook(func(_ context.Context, p hookPoint, reason string) error {
				if p == hookFlushAfterNflog && reason == "all_resolved" {
					return errCrash
				}
				return nil
			})
			x.passS(t, 181)
			x.takeOver(t)
			x.passS(t, 182, 241)
			x.heard(t, "the pod is back", "trigger,resolve", first, over)
		}},
		{"the pods' rule is deleted", "nodata", "", func(t *testing.T, x *podEnv) {
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", x.pod, x.at(80))
			x.passS(t, 121, 181)
			x.heard(t, "the rule is gone", "trigger,resolve", first, over)
		}},
		{"the node's rule is deleted", "nodata", "", func(t *testing.T, x *podEnv) {
			storetest.Exec(t, x.tdb.SuperURL, "UPDATE alert_rules SET deleted_at = $2 WHERE id = $1", x.node, x.at(80))
			x.passS(t, 121)
			x.heard(t, "nothing mutes it", "trigger,trigger", first, "new_alerts[shop-1:nodata|shop-1:firing]")
		}},
		{"the pods' rule is paused meanwhile", "nodata", "", func(t *testing.T, x *podEnv) {
			x.pauseAt(t, x.pod, x.at(80))
			x.podIs(t, 1, "n1", "paused", 80)
			x.passS(t, 121, 181)
			x.resumeAt(t, x.pod, x.at(190))
			x.podIs(t, 1, "n1", "nodata", 200)
			x.settleAt(t, x.pod, x.at(200))
			x.passS(t, 241)
			x.heard(t, "after the pause", "trigger", first)
			x.podIs(t, 1, "n1", "resolved", 250)
			x.passS(t, 301, 361)
			x.heard(t, "the pod is back", "trigger,resolve", first, over)
		}},
		{"acknowledged", "nodata", "", func(t *testing.T, x *podEnv) {
			body, _ := json.Marshal(map[string]any{"v": 1, "to": "nodata", "from": "nodata", "flags": []string{}, "t": x.at(70).Format(time.RFC3339Nano),
				"labels": map[string]string{}, "actor": map[string]any{"kind": "local"}, "ack": true})
			storetest.Exec(t, x.tdb.SuperURL, `INSERT INTO alert_events (org_id, rule_id, labels_hash, kind, idem_key, body, visible_at)
				VALUES ($1, $2, $3, 'flag', sha256('ack'), $4::text::jsonb, $5)`, uuid.UUID(x.org), x.pod, lhBytes(1), string(body), x.at(70))
			x.passS(t, 121)
			x.heard(t, "acknowledged", "trigger", first)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.passS(t, 181, 241)
			x.heard(t, "the pod is back", "trigger,resolve", first, over)
		}},
		{"the contact point is edited, then the pod recovers", "nodata", "", func(t *testing.T, x *podEnv) {
			x.edit(t)
			x.passS(t, 121, 181)
			x.heard(t, "edited", "trigger", first)
			x.podIs(t, 1, "n1", "resolved", 190)
			x.passS(t, 241, 301)
			x.heard(t, "the pod is back", "trigger,resolve", first, over, over) // the integration that the edit added hears the end too
		}},
		{"the contact point is edited, then the node comes back", "nodata", "", func(t *testing.T, x *podEnv) {
			x.edit(t)
			x.passS(t, 121)
			x.nodeIs(t, 9, "n1", "resolved", 130)
			x.passS(t, 181)
			x.settle(t)
			if got := x.incidents(); got != "closed,open" {
				t.Fatalf("incidents %s, want the old one closed and a new one open", got)
			}
			x.podIs(t, 1, "n1", "resolved", 190)
			x.passS(t, 241, 301)
			x.settle(t)
			if got := x.incidents(); got != "closed,closed" {
				t.Errorf("incidents %s, want both closed", got)
			}
		}},
		{"the contact point is edited while another pod fires", "nodata", "", func(t *testing.T, x *podEnv) {
			x.podIs(t, 2, "n2", "firing", 70)
			x.passS(t, 121)
			x.edit(t)
			x.passS(t, 181)
			x.settle(t)
			if got := x.incidents(); got != "closed,open" {
				t.Fatalf("incidents %s, want the old one closed and a new one open", got)
			}
			x.podIs(t, 2, "n2", "resolved", 190)
			x.passS(t, 241)
			x.settle(t)
			if got := x.incidents(); got != "closed,open" {
				t.Fatalf("incidents %s after the other pod is back, want the new one open: shop-1 is still down", got)
			}
			x.podIs(t, 1, "n1", "resolved", 250)
			x.passS(t, 301, 361)
			x.settle(t)
			if got := x.incidents(); got != "closed,closed" {
				t.Errorf("incidents %s, want both closed", got)
			}
		}},
		{"the policy moves the alert, then the node comes back", "nodata", "", func(t *testing.T, x *podEnv) {
			x.clock.Set(x.at(90))
			x.route(t, x.d, x.w, x.org, podsTree("second", ""))
			x.passS(t, 121, 181)
			x.heard(t, "moved", "trigger", first)
			x.nodeIs(t, 9, "n1", "resolved", 190)
			x.passS(t, 241, 301)
			x.settle(t)
			if got, js := x.incidents(), to(x.sent(t, x.org), "second"); got != "closed" || len(js) != 1 || js[0].N.Reason != "first" {
				t.Errorf("incidents %s and %s, want the old one closed and a first at the new contact point", got, summary(js))
			}
		}},
		{"the policy moves the alert, then the pod recovers", "nodata", "", func(t *testing.T, x *podEnv) {
			x.clock.Set(x.at(90))
			x.route(t, x.d, x.w, x.org, podsTree("second", ""))
			x.passS(t, 121)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.passS(t, 181, 241)
			x.settle(t)
			if got, js := x.incidents(), to(x.sent(t, x.org), "second"); got != "closed" || len(js) != 0 {
				t.Errorf("incidents %s and %s, want it closed and nothing at the new contact point", got, summary(js))
			}
		}},
		{"NoData has a route of its own", "nodata", byState, func(t *testing.T, x *podEnv) {
			x.passS(t, 121)
			x.heard(t, "still down", "trigger", first)
			x.podIs(t, 1, "n1", "resolved", 130)
			x.passS(t, 181, 241)
			x.heard(t, "the pod is back", "trigger,resolve", first, over)
			if js := to(x.sent(t, x.org), "second"); len(js) != 0 {
				t.Errorf("the NoData route heard %s, want nothing", summary(js))
			}
		}},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(k.name+"/"+c.Name, func(t *testing.T) {
				x := newPodEnv(t, c, podsTree("oncall", k.extra))
				x.podIs(t, 1, "n1", "firing", 0)
				x.passS(t, 0, 1)
				x.heard(t, "the pod fails", "trigger", first)
				x.nodeIs(t, 9, "n1", "firing", 10)
				x.podIs(t, 1, "n1", k.state, 20)
				x.passS(t, 61)
				x.heard(t, "the node is down and the pod's series are gone", "trigger", first)
				k.run(t, x)
				if n := x.n(t, "SELECT count(*) FROM delivery_jobs WHERE org_id = $1 AND done_at IS NULL", uuid.UUID(x.org)); n != 0 {
					t.Errorf("%d jobs left", n)
				}
			})
		}
	}
}

// edit adds an integration to oncall, which retires the lineages of its groups.
func (x *podEnv) edit(t *testing.T) {
	t.Helper()
	x.pdSave(t, x.pdContacts(), "oncall", 1, false, nil, pdInteg("pd", x.pd.Key), x.hook(),
		map[string]any{"uid": "hook2", "kind": "webhook", "settings": map[string]any{"url": map[string]string{"value": x.rc.URL + "/more"}}})
}

// TestInhibitedStateChangeOneOfTwo: two pods page together and the node of one dies: the other's end is told, without
// closing the incident, which closes with the first one's end.
func TestInhibitedStateChangeOneOfTwo(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			x := newPodEnv(t, c, podsTree("oncall", ""))
			x.podIs(t, 1, "n1", "firing", 0)
			x.podIs(t, 2, "n2", "firing", 0)
			x.passS(t, 0, 1)
			first := "first[shop-1:firing shop-2:firing|]"
			x.nodeIs(t, 9, "n1", "firing", 10)
			x.podIs(t, 1, "n1", "nodata", 20)
			x.passS(t, 61)
			x.heard(t, "shop-1 is muted", "trigger", first)
			x.podIs(t, 2, "n2", "resolved", 70)
			x.passS(t, 121)
			x.heard(t, "shop-2 is back", "trigger", first, "some_resolved[|shop-2:firing]")
			x.podIs(t, 1, "n1", "resolved", 130)
			x.passS(t, 181, 241)
			x.heard(t, "shop-1 is back", "trigger,resolve", first, "some_resolved[|shop-2:firing]", "all_resolved[|shop-1:firing]")
		})
	}
}

// TestInhibitedStateChangeIncidentGroup: the same in a policy that groups by incident.
func TestInhibitedStateChangeIncidentGroup(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			e.cp(t, e.org, "cp-w", true)
			node, pod := e.ruleT(t, e.org, "node-down", "NodeDown"), e.ruleT(t, e.org, "pod-not-ready", "PodNotReady")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"cp-w","groupBy":["@incident"],"groupWait":"1s","groupInterval":"1m","routes":[],"inhibitRules":[`+
				`{"name":"node","sourceMatchers":[{"name":"alertname","op":"=","value":"NodeDown"}],`+
				`"targetMatchers":[{"name":"alertname","op":"=","value":"PodNotReady"}],"equal":["entity_id"]}]}`)
			step := func(s int) {
				e.clock.Set(t0.Add(time.Duration(s) * time.Second))
				e.group(t, ig, w)
				e.passAt(t, d, w, t0.Add(time.Duration(s)*time.Second))
			}
			ofPod := func() string {
				var out []string
				for _, j := range e.sent(t, e.org) {
					if slices.Contains(j.N.Firing, fp(pod, 1)) || slices.Contains(j.N.Resolved, fp(pod, 1)) {
						out = append(out, j.N.Reason+":"+j.N.Status)
					}
				}
				return strings.Join(out, ",")
			}
			e.fireI(t, e.org, pod, 1, "firing", t0, "n1")
			step(0)
			step(1)
			e.fireI(t, e.org, node, 9, "firing", t0.Add(10*time.Second), "n1")
			step(10)
			e.fireI(t, e.org, pod, 1, "nodata", t0.Add(20*time.Second), "n1")
			step(20)
			step(61)
			step(121)
			if got := ofPod(); got != "first:firing" {
				t.Fatalf("the pod's messages while it is muted: %s, want the first only", got)
			}
			e.fireI(t, e.org, pod, 1, "resolved", t0.Add(130*time.Second), "n1")
			step(181)
			step(241)
			step(301)
			js := e.sent(t, e.org)
			ends := 0
			for _, j := range js {
				if slices.Contains(j.N.Resolved, fp(pod, 1)) {
					ends++
				}
			}
			if ends != 1 {
				t.Errorf("the pod's end was told %d times (%s), want once", ends, summary(js))
			}
		})
	}
}

// TestInhibitedStateChangeInDigest: the page waits in a digest when the node dies: the digest says that the alert fires, and not
// that it ended.
func TestInhibitedStateChangeInDigest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			srv := notifytest.NewSMTPServer(t, notifytest.SMTPOptions{Mode: notifytest.SMTPPlain})
			e.digestMail(t, srv, 100)
			e.activate(t)
			node, pod := e.ruleT(t, e.org, "node-down", "NodeDown"), e.ruleT(t, e.org, "pod-not-ready", "PodNotReady")
			d, _ := e.limitDispatcher(t, nil, 0)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, podsTree("mail", ""))
			at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
			l := map[string]string{"severity": "SEV4", "series": "A", "app": "shop", "node": "n1"}
			e.emitL(t, e.org, pod, 1, "firing", t0, l)
			e.passTimes(t, d, w, t0, 0, time.Second)
			e.emitL(t, e.org, node, 9, "firing", at(10), map[string]string{"severity": "SEV4", "series": "N", "node": "n1"})
			e.emitL(t, e.org, pod, 1, "nodata", at(20), l)
			e.passTimes(t, d, w, t0, 61*time.Second, 102*time.Second)
			if got := e.digested(t, pod); got != "A" {
				t.Errorf("the digest tells the pod %q, want A firing only", got)
			}
			e.emitL(t, e.org, pod, 1, "resolved", at(110), l)
			e.passTimes(t, d, w, t0, 121*time.Second, 222*time.Second, 223*time.Second)
			if got := e.digested(t, pod); got != "A | -A" && got != "-A | A" {
				t.Errorf("the digests tell the pod %q, want one that A fires and one that it ended", got)
			}
		})
	}
}

// TestAllClearRandom runs random hours of six pods on three nodes with a node rule that mutes them, routes by state in half of
// them, edits of the contact point, moves by the policy and new leaders. No message tells the end of an alert, and no
// incident is closed for good, while a told alert still runs muted; once the nodes are back
// every pod that is still bad was told; when everything is over every incident is closed, once.
func TestAllClearRandom(t *testing.T) {
	trees := []string{podsTree("oncall", ""), podsTree("oncall", `{"name":"no data","matchers":[{"name":"pulsus_state","op":"=","value":"nodata"}],"receiver":"second"},`),
		podsTree("second", "")}
	for _, c := range storetest.Clusters(t) {
		for seed := range uint64(8) {
			t.Run(fmt.Sprintf("%s/%d", c.Name, seed), func(t *testing.T) {
				r := rand.New(rand.NewPCG(seed, 635)) //nolint:gosec // reproducible scenarios, not a secret
				x := newPodEnv(t, c, trees[seed%2], func(o *envOptions) { o.noWorker = true })
				pods, nodes := map[byte]string{}, map[byte]bool{} // the states now
				version, seen := int64(1), 0
				open := map[string]bool{}            // PagerDuty incidents, by thread
				told := map[string]map[byte]bool{}   // by thread, the pods it told and that have not ended there
				says := map[string]map[byte]string{} // by contact point, the state in which it knows the pod
				podOf := map[string]byte{}
				for lh := range byte(6) {
					podOf[fp(x.pod, lh+1)] = lh + 1
				}
				// The states at each time, for a deadline W before the pass that decides it.
				type snapshot struct {
					s     int
					pods  map[byte]string
					nodes map[byte]bool
				}
				var past []snapshot
				stateAt := func(w time.Time, lh byte) (string, bool) { // the pod's state at w, and whether it is muted
					for _, p := range slices.Backward(past) {
						if !x.at(p.s).After(w) {
							return p.pods[lh], p.pods[lh] != "" && p.nodes[lh%3]
						}
					}
					return "", false
				}
				check := func(s int) {
					t.Helper()
					windows := map[string]time.Time{} // by job key
					for _, n := range x.nflog(t, x.org) {
						key, _ := hex.DecodeString(n.Key)
						for i := range n.Jobs + 1 {
							k := notify.JobKey(key, i)
							windows[hex.EncodeToString(k[:])] = n.WindowStart
						}
					}
					js := x.jobs(t, x.org)
					type closing struct{ thread, job string }
					var closed []closing
					for _, j := range js[seen:] {
						n, w := j.Payload, windows[j.Key]
						if w.IsZero() {
							t.Fatalf("%d s: a job without a row", s)
						}
						if len(j.Payload.Alerts) == 0 && n.Status != "resolved" {
							t.Fatalf("%d s: an empty message", s)
						}
						if told[n.Thread] == nil {
							told[n.Thread] = map[byte]bool{}
						}
						if says[j.ContactPoint] == nil {
							says[j.ContactPoint] = map[byte]string{}
						}
						for _, a := range slices.Backward(n.Alerts) { // the ends first
							lh, ok := podOf[a.Fingerprint]
							if st := a.Labels["pulsus_state"]; ok && a.Status == "firing" {
								says[j.ContactPoint][lh] = st
							} else if ok && says[j.ContactPoint][lh] == st {
								delete(says[j.ContactPoint], lh)
							}
							state, muted := stateAt(w, lh)
							switch {
							case !ok:
							case a.Status == "firing":
								told[n.Thread][lh] = true
							case muted:
								t.Fatalf("%d s: %s tells the end of pod %d, which is %s and muted", s, n.Reason, lh, state)
							default:
								if !slices.ContainsFunc(n.Alerts, func(b notify.Alert) bool { return b.Fingerprint == a.Fingerprint && b.Status == "firing" }) {
									delete(told[n.Thread], lh)
								}
							}
						}
						kind := x.q("SELECT integration_kind FROM delivery_jobs WHERE encode(idem_key, 'hex') = $1", j.Key)
						if kind != "pagerduty" {
							continue
						}
						if n.Status == "firing" {
							open[n.Thread] = true
							continue
						}
						if !open[n.Thread] {
							t.Fatalf("%d s: %s closes an incident that is not open", s, n.Reason)
						}
						delete(open, n.Thread)
						closed = append(closed, closing{n.Thread, j.Key})
					}
					seen = len(js)
					// An incident that was closed while one of its alerts is muted must have a successor: the
					// alerts of an edited contact point go on in a new one.
					for _, th := range closed {
						for lh := range told[th.thread] {
							if state, muted := stateAt(windows[th.job], lh); muted && len(open) == 0 {
								t.Fatalf("%d s: the incident of pod %d, %s and muted, is closed and none is open", s, lh, state)
							}
						}
					}
				}
				s := 0
				note := func() { past = append(past, snapshot{s, maps.Clone(pods), maps.Clone(nodes)}) }
				pass := func() {
					note()
					x.passS(t, s, s)
					check(s)
				}
				set := func(lh byte, to string) {
					if to == pods[lh] {
						return
					}
					ev := to
					if to == "" {
						ev = "resolved"
					}
					x.podIs(t, lh, fmt.Sprintf("n%d", lh%3), ev, s)
					pods[lh] = to
				}
				for range 60 {
					s += 5 + r.IntN(60)
					switch v := r.IntN(100); {
					case v < 60:
						set([]byte{1, 2, 3, 4, 5, 6}[r.IntN(6)], []string{"", "firing", "nodata", "error"}[r.IntN(4)])
					case v < 82:
						n := []byte{0, 1, 2}[r.IntN(3)]
						nodes[n] = !nodes[n]
						x.nodeIs(t, 100+n, fmt.Sprintf("n%d", n), map[bool]string{true: "firing", false: "resolved"}[nodes[n]], s)
					case v < 88:
						more := map[string]any{"uid": fmt.Sprintf("hook%d", version), "kind": "webhook", "settings": map[string]any{"url": map[string]string{"value": x.rc.URL + "/more"}}}
						x.pdSave(t, x.pdContacts(), "oncall", version, false, nil, pdInteg("pd", x.pd.Key), x.hook(), more)
						version++
					case v < 94:
						x.takeOver(t)
					default:
						x.put(t, x.org, trees[r.IntN(len(trees))])
					}
					pass()
				}
				// The nodes come back: every pod that is still bad was told, in the state it has.
				s++
				for n := range byte(3) {
					if nodes[n] {
						x.nodeIs(t, 100+n, fmt.Sprintf("n%d", n), "resolved", s)
						nodes[n] = false
					}
				}
				pass()
				for range 4 {
					s += 61
					pass()
				}
				for lh, state := range pods {
					known := false
					for _, m := range says {
						known = known || m[lh] == state
					}
					if state != "" && !known {
						t.Errorf("%d s: pod %d is %s, not muted, and no contact point knows it", s, lh, state)
					}
				}
				for lh := range byte(6) {
					s++
					set(lh+1, "")
					note()
				}
				for range 6 {
					s += 61
					pass()
				}
				if len(open) != 0 {
					t.Errorf("every alert is over and %d incidents are open", len(open))
				}
				if n := x.n(t, "SELECT count(*) FROM nflog_lineages WHERE org_id = $1 AND closed_at IS NULL AND receiver = (SELECT id FROM contact_points WHERE org_id = $1 AND uid = 'oncall')", uuid.UUID(x.org)); n != 0 {
					t.Errorf("%d lineages are open", n)
				}
			})
		}
	}
}
