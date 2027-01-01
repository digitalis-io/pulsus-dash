//go:build itest

package dispatch

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// saveNoData saves the rule with noData v ("" for a rule that doesn't say).
func (b *back) saveNoData(v string) {
	b.t.Helper()
	var spec map[string]any
	if err := json.Unmarshal(b.spec("0"), &spec); err != nil {
		b.t.Fatal(err)
	}
	spec["noData"] = v
	if v == "" {
		delete(spec, "noData")
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		b.t.Fatal(err)
	}
	if _, err := b.svc.SaveRule(itestCtx(b.t), b.who, b.uid, b.etag(), raw); err != nil {
		b.t.Fatal(err)
	}
	time.Sleep(time.Second) // the evaluator reads the rule again
}

func (b *back) history() string {
	return b.q("SELECT coalesce(string_agg(from_state || '>' || to_state, ' ' ORDER BY at, id), '') FROM alert_transitions WHERE rule_id = $1", b.rule)
}

// quietly checks that nobody was told of the alert's end, and that nothing is left of it.
func (b *back) quietly(what string, messages int) {
	b.t.Helper()
	b.settle()
	if n, eps, groups := b.rc.Count(), b.n64("SELECT count(*) FROM notify_alerts"), b.n64("SELECT count(*) FROM notify_groups"); n != messages || eps+groups != 0 {
		b.t.Errorf("%s: %d messages, %d alerts and %d groups left; want %d, 0, 0 (%s)", what, n, eps, groups, messages, b.events())
	}
}

// itest:no-data-optional: an alert that is open in NoData when its rule stops telling of missing data ends without a message, with the data
// gone or back, also when the rule was paused meanwhile; its group goes too, and the next alert of the rule is told (T16-003).
func TestNoDataTurnedOff(t *testing.T) {
	for name, tc := range map[string]struct {
		paused, back bool
		history      string
	}{
		"still gone":               {history: "normal>nodata nodata>normal"},
		"back":                     {back: true, history: "normal>nodata nodata>normal"},
		"saved while paused":       {paused: true, history: "normal>nodata nodata>paused paused>normal"},
		"saved while paused, back": {paused: true, back: true, history: "normal>nodata nodata>paused paused>normal"},
	} {
		for _, c := range storetest.Clusters(t) {
			t.Run(name+"/"+c.Name, func(t *testing.T) {
				t.Parallel()
				b := newBack(t, c, time.Second)
				waitFor(t, 20*time.Second, "the first tick", func() bool { return b.lastEval() != 0 })
				b.saveNoData("alert")
				b.src.setNone(errNoSeries)
				b.tick()
				b.tick()
				b.settle()
				if n := b.rc.Count(); n != 0 || b.state() != "normal" {
					t.Fatalf("two ticks without data: %d messages, %s; want 0, normal", n, b.state())
				}
				b.tick()
				b.rc.Wait(t, 1, 20*time.Second)
				if tc.paused {
					if _, err := b.svc.SetPaused(itestCtx(t), b.who, b.uid, b.etag(), core.PauseOn); err != nil {
						t.Fatal(err)
					}
					b.tick()
				}
				b.saveNoData("")
				if tc.paused {
					b.resume()
				}
				if tc.back {
					b.src.setNone(nil)
				}
				b.tick()
				b.quietly("after the end", 1)
				if got := b.history(); got != tc.history {
					t.Errorf("history %s, want %s", got, tc.history)
				}
				if got, want := b.q("SELECT last_eval_status FROM alert_rules WHERE id = $1", b.rule), map[bool]string{true: "ok", false: "noData"}[tc.back]; got != want {
					t.Errorf("the rule's last evaluation: %s, want %s", got, want)
				}
				b.src.setNone(nil)
				b.src.set(b.rule, true)
				b.tick()
				b.rc.Wait(t, 2, 20*time.Second)
			})
		}
	}
}

// itest:no-data-firing: a firing alert of a rule that doesn't tell of missing data goes on for an hour without data, across a pause in the
// ticks, and then ends without a message; the alert is told again when the data is back and bad. One whose data is back in time goes on as
// the same alert, and its end is told.
func TestFiringDataGone(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			b := newBack(t, c, time.Second)
			b.src.set(b.rule, true)
			b.rc.Wait(t, 1, 30*time.Second)
			b.src.setNone(errNoSeries)
			b.tick()
			b.ev.Add(55 * time.Minute)
			b.tick()
			b.tick()
			b.src.setNone(nil)
			b.tick()
			b.settle()
			if n := b.rc.Count(); n != 1 || b.state() != "firing" || b.history() != "normal>firing" {
				t.Fatalf("the data was back after 56 min: %d messages, %s, %s; want 1, firing, and no record of the gap", n, b.state(), b.history())
			}
			b.src.setNone(errNoSeries)
			b.tick()
			b.ev.Add(time.Hour)
			b.tick()
			if b.state() != "firing" {
				t.Errorf("%s at the second tick without data, want firing", b.state())
			}
			b.tick()
			if b.state() != "normal" {
				t.Errorf("%s after an hour and three ticks without data, want normal", b.state())
			}
			b.quietly("after the hour", 1)
			b.src.setNone(nil)
			b.tick()
			b.rc.Wait(t, 2, 20*time.Second)
			b.src.set(b.rule, false)
			b.tick()
			b.rc.Wait(t, 3, 20*time.Second)
			if got, want := b.history(), "normal>firing firing>normal normal>firing firing>resolved"; got != want {
				t.Errorf("history %s, want %s", got, want)
			}
		})
	}
}

// itest:no-data-error: the store of the data restarts: the queries of a firing alert fail, then find nothing for a while. Nothing is told as
// resolved, its incident stays open, and when the data is back and bad it is the same incident, told once more as firing; its real end is told.
func TestFiringErrorDataGone(t *testing.T) {
	for _, noData := range []string{"", "alert"} {
		for _, c := range storetest.Clusters(t) {
			t.Run(fmt.Sprintf("noData %q/%s", noData, c.Name), func(t *testing.T) {
				t.Parallel()
				b := newBack(t, c, time.Second)
				b.saveNoData(noData)
				pd := b.pagerDuty()
				b.src.set(b.rule, true)
				waitEvents(t, pd, 1, "the trigger")
				b.src.setNone(errors.New("the store is away"))
				b.tick()
				b.tick()
				waitEvents(t, pd, 2, "the error")
				b.src.setNone(errNoSeries)
				b.tick()
				b.tick()
				b.settle()
				if b.state() != "error" || len(pd.Events()) != 2 || b.n64("SELECT count(*) FROM notify_groups") != 1 {
					t.Errorf("after two checks without data: %s, %d events; want error, 2, and the group (%s)", b.state(), len(pd.Events()), b.events())
				}
				b.src.setNone(nil)
				b.tick()
				waitEvents(t, pd, 3, "firing again")
				b.src.set(b.rule, false)
				b.tick()
				waitEvents(t, pd, 4, "the end")
				b.settle()
				if got := actions(pd.Events()); got != "trigger,trigger,trigger,resolve" || len(pd.Incidents()) != 1 {
					t.Errorf("PagerDuty got %q and has %d incidents; want three triggers, one resolve and one incident", got, len(pd.Incidents()))
				}
			})
		}
	}
}

// pagerDuty makes a PagerDuty service the default contact point in place of the webhook.
func (b *back) pagerDuty() *notifytest.EventsRoute {
	b.t.Helper()
	pd := notifytest.PagerDutyEvents().NewRoute(b.t, nil)
	storetest.Exec(b.t, b.tdb.SuperURL, "UPDATE contact_points SET is_default = false")
	b.pdDefault(b.t, pd.Key, 10)
	return pd
}

// itest:no-data-firing, after a pause: what was firing before it and has no data after it ends without a message too.
func TestFiringPausedDataGone(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			t.Parallel()
			b := newBack(t, c, time.Second)
			b.src.set(b.rule, true)
			b.rc.Wait(t, 1, 30*time.Second)
			if _, err := b.svc.SetPaused(itestCtx(t), b.who, b.uid, b.etag(), core.PauseOn); err != nil {
				t.Fatal(err)
			}
			b.tick()
			b.src.setNone(errNoSeries)
			b.resume()
			b.tick()
			b.quietly("after the pause", 1)
			b.src.setNone(nil)
			b.tick()
			b.rc.Wait(t, 2, 20*time.Second)
		})
	}
}

// emitQuiet is emitL of an event that ends the alert of the state without a message.
func (e *henv) emitQuiet(t *testing.T, rule uuid.UUID, lh byte, state, to string, at time.Time, labels map[string]string) {
	t.Helper()
	id := e.emitL(t, e.org, rule, lh, to, at, labels)
	storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_events SET body = body || jsonb_build_object('quietEnd', jsonb_build_array($2::text)) WHERE id = $1`, id, state)
}

// podEndsQuietly is podIs of an event that ends the alert of the state without a message, with its row of the history.
func (x *podEnv) podEndsQuietly(t *testing.T, lh byte, node, state, to string, s int) {
	t.Helper()
	x.emitQuiet(t, x.pod, lh, state, to, x.at(s), map[string]string{"app": "shop", "pod": fmt.Sprintf("shop-%d", lh), "node": node})
	storetest.Exec(t, x.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
			to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
		VALUES ($1, 13, $3, gen_random_uuid(), $2, 1, $4, 'state', $5, $6, $3, 0, 0, 'SEV2', gen_random_uuid(), '{}', 1, 'ok')`,
		uuid.UUID(x.org), x.pod, x.at(s), lhBytes(lh), state, to)
}

// itest:quiet-end: in a routed organisation an alert that ends without a message leaves its group: the others go on and their end is told
// without it, and when it was the last one the incident of the group is closed. What follows in the same event is told.
func TestQuietEndRouted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			pd := notifytest.PagerDutyEvents().NewRoute(t, nil)
			e.pdCreate(t, e.pdContacts(), "pd-a", false, nil, pdInteg("pd", pd.Key))
			r := e.ruleT(t, e.org, "a", "A")
			d, _ := e.dispatcher(t, tt)
			w := e.leader(t)
			t0 := e.clock.Now()
			e.route(t, d, w, e.org, `{"receiver":"pd-a","groupWait":"1s","groupInterval":"1s"}`)
			one, two := map[string]string{"s": "1"}, map[string]string{"s": "2"}
			e.emitL(t, e.org, r, 1, "nodata", t0, one)
			e.emitL(t, e.org, r, 2, "firing", t0, two)
			e.passTimes(t, d, w, t0, 0, 10*time.Second)
			waitEvents(t, pd, 1, "the trigger")
			e.emitQuiet(t, r, 1, "nodata", "normal", t0.Add(20*time.Second), one)
			e.passTimes(t, d, w, t0, 30*time.Second, 40*time.Second)
			e.settle(t)
			if got := summary(e.sent(t, e.org)); got == "" || len(e.sent(t, e.org)) != 1 {
				t.Errorf("sent %s, want the first message alone", got)
			}
			e.emitL(t, e.org, r, 2, "resolved", t0.Add(50*time.Second), two)
			e.passTimes(t, d, w, t0, 60*time.Second)
			waitEvents(t, pd, 2, "the resolve")
			js := e.sent(t, e.org)
			if last := js[len(js)-1].N; last.Reason != "all_resolved" || len(last.Labels) != 1 || !slices.Equal(last.Resolved, []string{fp(r, 2)}) {
				t.Errorf("the end: %s with %v, want all_resolved with the other alert alone", last.Reason, last.Labels)
			}
			// Alone in its group, as firing: the incident closes, and no message says that the alert was resolved.
			e.emitL(t, e.org, r, 1, "firing", t0.Add(70*time.Second), one)
			e.passTimes(t, d, w, t0, 70*time.Second, 80*time.Second)
			waitEvents(t, pd, 3, "the second trigger")
			e.emitQuiet(t, r, 1, "firing", "normal", t0.Add(90*time.Second), one)
			e.passTimes(t, d, w, t0, 100*time.Second)
			waitEvents(t, pd, 4, "the closing of the incident")
			js = e.sent(t, e.org)
			if last := js[len(js)-1].N; last.Reason != "emptied" || len(last.Labels) != 0 {
				t.Errorf("the end alone: %s with %v, want emptied with no alert", last.Reason, last.Labels)
			}
			if n := e.q("SELECT (SELECT count(*) FROM notify_groups) || ' ' || (SELECT count(*) FROM notify_alerts)"); n != "0 0" {
				t.Errorf("groups and alerts left: %s, want none", n)
			}
			for _, inc := range pd.Incidents() {
				if !inc.Resolved {
					t.Errorf("incident %+v is still open", inc)
				}
			}
			// NoData that turns into Firing under such a rule: only the firing alert is told.
			e.emitL(t, e.org, r, 1, "nodata", t0.Add(110*time.Second), one)
			e.passTimes(t, d, w, t0, 110*time.Second, 120*time.Second)
			waitEvents(t, pd, 5, "the third trigger")
			e.emitQuiet(t, r, 1, "nodata", "firing", t0.Add(130*time.Second), one)
			e.passTimes(t, d, w, t0, 140*time.Second)
			waitEvents(t, pd, 6, "the firing alert")
			js = e.sent(t, e.org)
			if last := js[len(js)-1].N; last.Reason != "new_alerts" || len(last.Labels) != 1 || !slices.Equal(last.Firing, []string{fp(r, 1)}) {
				t.Errorf("NoData to Firing: %s with %v, want new_alerts with the firing one alone", last.Reason, last.Labels)
			}
		})
	}
}

// itest:quiet-end-inhibits: an alert that ended without a message no longer inhibits others.
func TestQuietEndInhibits(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e, d, w, _, s, _, t0, _ := pdInhibitEnv(t, c)
			open := func() string {
				return e.q("SELECT count(*)::text FROM inhibit_sources WHERE substring(alert_key FROM 1 FOR 16) = uuid_send($1) AND effective_to IS NULL", s)
			}
			if got := open(); got != "1" {
				t.Fatalf("%s open sources, want 1", got)
			}
			e.emitQuiet(t, s, 1, "firing", "normal", t0.Add(70*time.Second), map[string]string{"severity": "critical", "cluster": "a"})
			e.passAt(t, d, w, t0.Add(121*time.Second))
			if got := open(); got != "0" {
				t.Errorf("%s open sources after the end, want none", got)
			}
			if got := e.q("SELECT count(*)::text FROM notify_alerts WHERE inhibited_by IS NOT NULL AND ends_at IS NULL"); got != "0" {
				t.Errorf("%s alerts are still inhibited", got)
			}
		})
	}
}
