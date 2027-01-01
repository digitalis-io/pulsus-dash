//go:build itest

package dispatch

import (
	"errors"
	"fmt"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:data-gone-page: an alert fires, its data stops, and after an hour it ends here. Nobody saw it fine, so its incident at PagerDuty stays
// open until the data is back and fine, or a person closes it; whatever is done meanwhile. What fires again does so in the same incident.
func TestDataGoneKeepsPage(t *testing.T) {
	type env struct {
		*back
		pd *notifytest.EventsRoute
	}
	fine := func(b *env) { b.src.setNone(nil); b.src.set(b.rule, false); b.tick() }
	bad := func(b *env) { b.src.setNone(nil); b.tick() }
	pause := func(b *env, p core.Pause) {
		b.t.Helper()
		if _, err := b.svc.SetPaused(itestCtx(b.t), b.who, b.uid, b.etag(), p); err != nil {
			b.t.Fatal(err)
		}
	}
	for name, tc := range map[string]struct {
		then func(b *env)
		want string // what PagerDuty got in all
	}{
		"back and fine":        {fine, "trigger,resolve"},
		"back, bad, then fine": {func(b *env) { bad(b); waitEvents(b.t, b.pd, 2, "firing again"); fine(b) }, "trigger,trigger,resolve"},
		"gone again at once": {func(b *env) {
			bad(b)
			waitEvents(b.t, b.pd, 2, "firing again")
			b.src.setNone(errNoSeries)
			b.tick()
			b.clock.Add(time.Hour)
			b.ev.Add(time.Hour)
			b.tick()
			b.tick()
			b.settle()
			if got := actions(b.pd.Events()); got != "trigger,trigger" {
				b.t.Errorf("gone for a second hour: PagerDuty got %s, want no more", got)
			}
			fine(b)
		}, "trigger,trigger,resolve"},
		"failed queries, then fine": {func(b *env) {
			b.src.setNone(errors.New("the store is away"))
			b.tick()
			b.tick()
			waitEvents(b.t, b.pd, 2, "the error")
			b.src.setNone(errNoSeries)
			b.tick()
			b.settle()
			if got := actions(b.pd.Events()); got != "trigger,trigger" {
				b.t.Errorf("the query works and finds nothing: PagerDuty got %s, want no more", got)
			}
			fine(b)
		}, "trigger,trigger,resolve"},
		"paused and resumed meanwhile": {func(b *env) {
			pause(b, core.PauseOn)
			b.tick()
			b.resume()
			b.tick()
			b.settle()
			if got := actions(b.pd.Events()); got != "trigger" {
				b.t.Errorf("resumed without data: PagerDuty got %s, want no more", got)
			}
			fine(b)
		}, "trigger,resolve"},
		"edited meanwhile": {func(b *env) { b.saveNoData("alert"); b.saveNoData(""); b.tick(); fine(b) }, "trigger,resolve"},
		"another leader, back and fine": {func(b *env) {
			b.node.crash()
			b.node = b.startNode(b.t, pnodeOpts{name: "b", src: &evaltest.FakeSource{Fn: b.src.fn}, evalClock: b.ev.Now,
				timing: Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Hour}})
			waitFor(b.t, 40*time.Second, "another leader", b.node.leading)
			b.tick()
			b.settle()
			fine(b)
		}, "trigger,resolve"},
		"deleted":                        {func(b *env) { b.remove() }, "trigger,resolve"},
		"deleted and back at once, fine": {func(b *env) { b.remove(); b.create("0", false); fine(b) }, "trigger,resolve"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := &env{back: newBack(t, c, time.Second)}
				b.saveNoData("")
				b.pd = b.pagerDuty()
				b.src.set(b.rule, true)
				b.tick()
				waitEvents(t, b.pd, 1, "the trigger")
				b.src.setNone(errNoSeries)
				b.tick()
				b.ev.Add(time.Hour)
				b.tick()
				b.tick()
				b.settle()
				if got := actions(b.pd.Events()); got != "trigger" || b.state() != "normal" || b.history() != "normal>firing firing>normal" {
					t.Errorf("after the hour: PagerDuty got %s, %s, %s; want the trigger alone, normal, and its end in the history", got, b.state(), b.history())
				}
				tc.then(b)
				waitCond(t, "the end", func() bool { return b.n64("SELECT count(*) FROM notify_groups") == 0 })
				b.settle()
				if got := actions(b.pd.Events()); got != tc.want || len(b.pd.Incidents()) != 1 {
					t.Errorf("PagerDuty got %s in %d incidents, want %s in one (%s)", got, len(b.pd.Incidents()), tc.want, b.events())
				}
				if n := b.n64("SELECT count(*) FROM notify_alerts"); n != 0 {
					t.Errorf("%d alerts are left", n)
				}
			})
		}
	}
}

// itest:data-gone-nan: a ratio of a service that gets no requests any more is NaN. That says nothing of the alert that fired: its incident stays open,
// through the hour and after it, and the rule says so until a value is fine.
func TestNaNKeepsPage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			b := newBack(t, c, time.Second)
			b.saveNoData("")
			pd := b.pagerDuty()
			outside := func() *core.OpenOutside {
				t.Helper()
				r, err := b.svc.GetRule(itestCtx(t), b.who, b.uid)
				if err != nil {
					t.Fatal(err)
				}
				l, _, _, err := b.svc.ListRules(itestCtx(t), b.who, core.RuleFilter{Readable: core.RuleSet{All: true}, Limit: 10})
				if err != nil || len(l) != 1 || !reflect.DeepEqual(l[0].Outside, r.Outside) {
					t.Errorf("the list has %+v (%v), the rule %+v", l, err, r.Outside)
				}
				return r.Outside
			}
			b.src.set(b.rule, true)
			b.tick()
			waitEvents(t, pd, 1, "the trigger")
			b.src.setNone(errNaN)
			b.tick()
			stopped := b.ev.Now()
			b.settle()
			if got := actions(pd.Events()); got != "trigger" || b.state() != "firing" {
				t.Errorf("one check that answers NaN: PagerDuty got %s, %s; want the trigger alone, firing", got, b.state())
			}
			if o := outside(); o != nil {
				t.Errorf("open outside, of an alert that fires: %+v", o)
			}
			b.ev.Add(time.Hour)
			b.tick()
			b.tick()
			b.settle()
			if got := actions(pd.Events()); got != "trigger" || b.state() != "normal" || b.history() != "normal>firing firing>normal" {
				t.Errorf("after the hour: PagerDuty got %s, %s, %s; want the trigger alone, normal, and its end in the history", got, b.state(), b.history())
			}
			o := outside()
			if o == nil || o.Count != 1 || o.Since == nil || o.Since.Sub(stopped).Abs() > time.Minute || !slices.Equal(o.At, []string{"pagerduty"}) {
				t.Errorf("open outside: %+v, want one at pagerduty since about %s", o, stopped)
			}
			// The jobs are pruned after a day, and a kind that is added now was never told.
			storetest.Exec(t, b.tdb.SuperURL, "DELETE FROM delivery_jobs")
			storetest.Exec(t, b.tdb.SuperURL, `UPDATE contact_points SET integrations = integrations || '[{"uid":"later","kind":"jira"}]' WHERE uid = 'pd'`)
			if later := outside(); !reflect.DeepEqual(later, o) {
				t.Errorf("open outside, a day later: %+v, want %+v as before", later, o)
			}
			storetest.Exec(t, b.tdb.SuperURL, "UPDATE contact_points SET integrations = integrations - 1 WHERE uid = 'pd'")
			b.src.setNone(nil)
			b.src.set(b.rule, false)
			b.tick()
			waitEvents(t, pd, 2, "the end")
			waitCond(t, "the end", func() bool { return b.n64("SELECT count(*) FROM notify_groups") == 0 })
			if got := actions(pd.Events()); got != "trigger,resolve" || len(pd.Incidents()) != 1 {
				t.Errorf("fine: PagerDuty got %s in %d incidents, want the end of the one", got, len(pd.Incidents()))
			}
			if o := outside(); o != nil {
				t.Errorf("open outside, of an alert that is fine: %+v", o)
			}
		})
	}
}

// itest:data-gone-count: error lines are counted, and there are none any more. That is 0, so the alert is over and its incident closed at once. A query
// that fails is no 0.
func TestNoLinesEndPage(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			b := newBack(t, c, time.Second)
			b.saveNoData("")
			pd := b.pagerDuty()
			b.src.mu.Lock()
			b.src.counts = true
			b.src.mu.Unlock()
			b.src.set(b.rule, true)
			b.tick()
			waitEvents(t, pd, 1, "the trigger")
			b.src.setNone(errors.New("the store is away"))
			b.tick()
			b.tick()
			waitEvents(t, pd, 2, "the error")
			b.settle()
			if got := actions(pd.Events()); got != "trigger,trigger" {
				t.Errorf("failed queries: PagerDuty got %s, want no end", got)
			}
			b.src.setNone(errNoSeries)
			b.tick()
			waitEvents(t, pd, 3, "the end")
			waitCond(t, "the end", func() bool { return b.n64("SELECT count(*) FROM notify_groups") == 0 })
			if got := actions(pd.Events()); got != "trigger,trigger,resolve" || len(pd.Incidents()) != 1 {
				t.Errorf("no lines: PagerDuty got %s in %d incidents, want the end of the one", got, len(pd.Incidents()))
			}
		})
	}
}

// itest:data-gone-outside: a ticket of Jira and an alert of incident.io stay open as an incident of PagerDuty does, are used again when the alert
// fires again, and are closed when it is seen fine. A ticket that a person closed meanwhile stays closed, and the next page is a new one.
func TestDataGoneOutside(t *testing.T) {
	type env struct {
		*henv
		fire, unseen, fine func(s int)
	}
	start := func(t *testing.T, c storetest.Cluster, contact func(e *henv)) *env {
		e := &env{henv: newEnv(t, c)}
		contact(e.henv)
		r := e.rule(t, e.org, "r", nil)
		d, _ := e.dispatcher(t, tt)
		w := e.leader(t)
		t0 := e.clock.Now()
		labels := map[string]string{"series": "s1"}
		pass := func(s int) {
			for i := range 8 { // the deadlines since the last one, one after the other
				e.passTimes(t, d, w, t0.Add(time.Duration(s)*time.Second), time.Duration(i)*500*time.Millisecond)
			}
			e.settle(t)
		}
		at := func(s int) time.Time { return t0.Add(time.Duration(s) * time.Second) }
		e.fire = func(s int) { e.emitL(t, e.org, r, 1, "firing", at(s), labels); pass(s) }
		e.unseen = func(s int) { e.emitUnseen(t, r, 1, "firing", "normal", at(s), labels); pass(s) }
		e.fine = func(s int) { e.emitL(t, e.org, r, 1, "normal", at(s), labels); pass(s) }
		return e
	}
	for _, c := range storetest.Clusters(t) {
		t.Run("incident.io/"+c.Name, func(t *testing.T) {
			src := notifytest.IncidentSources().NewSource(t, nil)
			e := start(t, c, func(e *henv) { e.ioDefault(t, src) })
			e.fire(0)
			waitSource(t, src, 1, "the alert")
			e.unseen(6)
			if got := actions(src.Events()); got != "firing" {
				t.Errorf("after the unseen end: %s, want the first event alone", got)
			}
			e.fire(12)
			waitSource(t, src, 2, "firing again")
			e.fine(18)
			waitSource(t, src, 3, "the end")
			if as := src.Alerts(); len(as) != 1 || !as[0].Resolved {
				t.Errorf("alerts %+v, want one, closed", as)
			}
		})
		for _, closed := range []bool{false, true} {
			t.Run(fmt.Sprintf("Jira, closed by hand %v/%s", closed, c.Name), func(t *testing.T) {
				site := notifytest.JiraSites().NewSite(t, notifytest.SiteOptions{})
				e := start(t, c, func(e *henv) { e.jiraDefault(t, site) })
				e.fire(0)
				waitIssues(t, site, "the ticket", issuesAre(1, 0))
				e.unseen(6)
				if is := site.Issues(); !issuesAre(1, 0)(is) || len(is[0].Comments) != 0 {
					t.Errorf("after the unseen end: %+v, want the ticket as it was", is)
				}
				tickets, done := 1, 0
				if closed {
					site.Edit(0, func(i *notifytest.JiraIssue) { i.Status = "Done" })
					tickets, done = 2, 1
				}
				e.fire(12)
				waitIssues(t, site, "firing again", issuesAre(tickets, done))
				e.settle(t)
				e.fine(18)
				waitIssues(t, site, "the end", issuesAre(tickets, tickets))
			})
		}
	}
}

// goneEnv is a routed organisation with two PagerDuty services. want compares what they got.
type goneEnv struct {
	*henv
	a, b *notifytest.EventsRoute
	t    *testing.T
	t0   time.Time
	rule uuid.UUID
	is   func(lh byte, to string, s int)
	gone func(lh byte, s int)
	pass func(s int)
	tree func(tree string, s int)
}

func (x *goneEnv) want(a, b string) {
	x.t.Helper()
	if ga, gb := actions(x.a.Events()), actions(x.b.Events()); ga != a || gb != b {
		x.t.Errorf("the services got %q and %q, want %q and %q", ga, gb, a, b)
	}
	if ia, ib := len(x.a.Incidents()), len(x.b.Incidents()); ia > 1 || ib > 1 {
		x.t.Errorf("%d and %d incidents, want one at most at each", ia, ib)
	}
}

// itest:data-gone-routes: what a policy or a contact point does meanwhile to an incident whose alert ended unseen.
func TestDataGoneRoutes(t *testing.T) {
	const a, b = `{"receiver":"pd-a","groupWait":"1s","groupInterval":"1s"}`, `{"receiver":"pd-b","groupWait":"1s","groupInterval":"1s"}`
	for name, run := range map[string]func(x *goneEnv){
		"grouped otherwise: the same incident": func(x *goneEnv) {
			x.tree(`{"receiver":"pd-a","groupBy":["s"],"groupWait":"1s","groupInterval":"1s"}`, 40)
			x.is(1, "firing", 60)
			x.pass(61)
			x.want("trigger,trigger", "")
			x.is(1, "normal", 80)
			x.pass(81)
			x.want("trigger,trigger,resolve", "")
		},
		"to another contact point: the page there is the new one": func(x *goneEnv) {
			x.tree(b, 40)
			x.pass(50)
			x.want("trigger", "")
			x.is(1, "firing", 60)
			x.pass(61)
			x.want("trigger,resolve", "trigger")
			x.is(1, "normal", 80)
			x.pass(81)
			x.want("trigger,resolve", "trigger,resolve")
		},
		"to another contact point, and fine": func(x *goneEnv) {
			x.tree(b, 40)
			x.is(1, "normal", 60)
			x.pass(61)
			x.want("trigger,resolve", "")
		},
		"with another alert that goes on": func(x *goneEnv) {
			x.is(2, "firing", 40)
			x.pass(41)
			x.want("trigger,trigger", "")
			x.is(2, "normal", 50)
			x.pass(51)
			x.want("trigger,trigger", "")
			x.is(1, "normal", 80)
			x.pass(81)
			x.want("trigger,trigger,resolve", "")
		},
		"its rule no longer notifies: closed, as for one that fires": func(x *goneEnv) {
			x.oldRuleVersion(x.t, x.org, x.rule, map[string]any{"title": "A", "severity": "", "notify": false})
			x.pass(50)
			x.want("trigger,resolve", "")
		},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				e := newEnv(t, c)
				x := &goneEnv{henv: e, t: t, a: notifytest.PagerDutyEvents().NewRoute(t, nil), b: notifytest.PagerDutyEvents().NewRoute(t, nil)}
				svc := e.pdContacts()
				e.pdCreate(t, svc, "pd-a", true, nil, pdInteg("pd", x.a.Key))
				e.pdCreate(t, svc, "pd-b", false, nil, pdInteg("pd", x.b.Key))
				r := e.ruleT(t, e.org, "a", "A")
				d, _ := e.dispatcher(t, tt)
				w := e.leader(t)
				x.t0, x.rule = e.clock.Now(), r
				at := func(s int) time.Time { return x.t0.Add(time.Duration(s) * time.Second) }
				labels := func(lh byte) map[string]string { return map[string]string{"s": fmt.Sprint(lh)} }
				x.is = func(lh byte, to string, s int) { e.emitL(t, e.org, r, lh, to, at(s), labels(lh)) }
				x.gone = func(lh byte, s int) { e.emitUnseen(t, r, lh, "firing", "normal", at(s), labels(lh)) }
				x.pass = func(s int) {
					e.passTimes(t, d, w, x.t0, time.Duration(s)*time.Second, time.Duration(s+2)*time.Second, time.Duration(s+4)*time.Second)
					e.settle(t)
				}
				x.tree = func(tree string, s int) { e.clock.Set(at(s)); e.route(t, d, w, e.org, tree); x.pass(s + 1) }
				x.tree(a, 0)
				x.is(1, "firing", 10)
				x.pass(11)
				x.gone(1, 20)
				x.pass(21)
				x.want("trigger", "")
				run(x)
				if t.Failed() {
					t.Log(summary(e.sent(t, e.org)))
				}
			})
		}
	}
}

// itest:data-gone-routes, grouped by incident: an alert that fires again long after its data stopped is in a new incident here, and goes on in the
// group, and so in the one incident outside, where it was told.
func TestDataGoneIncident(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			e.pdCreate(t, e.pdContacts(), "cp-w", true, nil, pdInteg("pd", pd.Key))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			ig := e.incGrouper(t, w)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, incidentTree)
			at := func(m, s int) time.Time {
				return t0.Add(time.Duration(m)*time.Minute + time.Duration(s)*time.Second)
			}
			pass := func(m int) {
				e.clock.Set(at(m, 1))
				e.group(t, ig, w)
				for s := range 4 {
					e.passAt(t, d, w, at(m, 1+10*s))
				}
				e.settle(t)
			}
			e.fireI(t, e.org, r, 1, "firing", t0, "e1")
			pass(0)
			waitEvents(t, pd, 1, "the trigger")
			id := e.fireI(t, e.org, r, 1, "normal", at(60, 0), "e1")
			storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_events SET body = body || '{"unseen":"firing"}' WHERE id = $1`, id)
			pass(60)
			e.fireI(t, e.org, r, 1, "firing", at(24*60, 0), "e1")
			pass(24 * 60)
			waitEvents(t, pd, 2, "firing again")
			if n := e.q("SELECT count(*)::text FROM incidents"); n != "2" {
				t.Errorf("%s incidents here, want 2", n)
			}
			e.fireI(t, e.org, r, 1, "resolved", at(24*60+10, 0), "e1")
			pass(24*60 + 10)
			waitEvents(t, pd, 3, "the end")
			if got := actions(pd.Events()); got != "trigger,trigger,resolve" || len(pd.Incidents()) != 1 {
				t.Errorf("PagerDuty got %s in %d incidents, want one that is resolved at the end (%s)", got, len(pd.Incidents()), summary(e.sent(t, e.org)))
			}
		})
	}
}
