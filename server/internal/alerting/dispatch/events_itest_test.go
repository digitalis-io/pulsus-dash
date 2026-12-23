//go:build itest

package dispatch

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// eventRun is one alert event of a rule with the messages that its page lists, oldest first.
type eventRun struct {
	start, end int64
	endedBy    string
	msgs       []string // "<sentAs> <startsAt>"
	told       map[string]any
}

// eventRuns reads a rule's events, oldest first, and each one's messages through the routes, with a
// clock that is ahead by later.
func (e *henv) eventRuns(t *testing.T, uid string, later time.Duration) []eventRun {
	t.Helper()
	pol, err := redact.NewLoader(redact.LoaderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	now := func() time.Time { return e.clock.Now().Add(later) }
	svc := history.New(e.db, pol, e.sec)
	history.SetNow(svc, now)
	h := gateway.New(gateway.Deps{AlertHistory: svc, Org: e.org, Now: now})
	get := func(path string) map[string]any {
		t.Helper()
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/dash/v1/alerting/"+path, nil))
		var b map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body)
		}
		return b
	}
	items := func(b map[string]any) []map[string]any {
		var out []map[string]any
		for _, x := range b["items"].([]any) {
			m, _ := x.(map[string]any)
			out = append(out, m)
		}
		slices.Reverse(out)
		return out
	}
	num := func(m map[string]any, k string) int64 { v, _ := m[k].(float64); return int64(v) }
	var out []eventRun
	for _, ev := range items(get(fmt.Sprintf("events?limit=200&rule=%s&from=%d", uid, now().Add(-60*24*time.Hour).UnixMilli()))) {
		page := get(fmt.Sprintf("rules/%s/notifications?limit=200&instance=%v&event=%d", uid, ev["instance"], num(ev, "at")))
		r := eventRun{start: num(ev, "start"), end: num(ev, "end"), endedBy: fmt.Sprint(ev["endedBy"])}
		for _, m := range items(page) {
			r.msgs = append(r.msgs, fmt.Sprintf("%v %d", m["sentAs"], num(m, "startsAt")))
		}
		r.told, _ = page["toldBefore"].(map[string]any)
		out = append(out, r)
	}
	return out
}

// TestEventNotifications (#792 §3.4, review 1 finding 1), with the real evaluator, dispatcher and worker:
// a paused and resumed rule without for has two events under one message; a damped rule is told a tick
// late, and one of its messages can cover two events. Every event lists its messages, the resolved one
// too, also 40 days later; one that nobody was told about says who was told before.
func TestEventNotifications(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		for _, damped := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s damped %v", c.Name, damped), func(t *testing.T) {
				e := newEnv(t, c)
				e.cp(t, e.org, "cp-a", true)
				ev := &clock{}
				ev.Set(evalStart())
				e.clock.Real()
				e.clock.Add(15 * time.Minute) // every tick is in the dispatcher's past
				src := &switchSource{firing: map[uuid.UUID]bool{}, n: 1}
				n := e.startNode(t, pnodeOpts{name: "a", src: &evaltest.FakeSource{Fn: src.fn}, evalClock: ev.Now,
					timing: Timing{GroupWait: ms2(200), GroupInterval: time.Second, RepeatInterval: time.Hour}})
				waitFor(t, 20*time.Second, "leading", n.leading)
				r := e.evalRule(t, "events")
				uid := e.q("SELECT uid FROM alert_rules WHERE id = $1", r)
				if damped {
					storetest.Exec(t, e.tdb.SuperURL, `UPDATE alert_rule_versions SET spec = spec || '{"damping": true}' WHERE rule_id = $1`, r)
					storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_notify('dash_alerting_rules', $1)", uuid.UUID(e.org).String()+":"+r.String())
					time.Sleep(time.Second)
				}
				waitFor(t, 30*time.Second, "the first tick", func() bool {
					return e.q("SELECT (last_eval_at IS NOT NULL)::text FROM alert_rules WHERE id = $1", r) == "true"
				})
				// tick evaluates once more, firing or not, and returns its time.
				tick := func(on bool) int64 {
					t.Helper()
					src.set(r, on)
					last, err := time.Parse(time.RFC3339Nano, e.q(`SELECT to_char(last_eval_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
						FROM alert_rules WHERE id = $1`, r))
					if err != nil {
						t.Fatal(err)
					}
					at := last.Add(30 * time.Second)
					ev.Set(at.Add(100 * time.Millisecond))
					waitFor(t, 30*time.Second, "a tick", func() bool {
						return e.q("SELECT (last_eval_at >= $2::timestamptz)::text FROM alert_rules WHERE id = $1", r, at) == "true"
					})
					return at.UnixMilli()
				}
				moved := []uuid.UUID{}
				delivered := func(as string, start int64) {
					t.Helper()
					waitFor(t, 30*time.Second, fmt.Sprintf("the %s message of %d delivered", as, start), func() bool {
						return e.n(t, `SELECT count(*) FROM alert_notifications a JOIN notification_job_log l USING (org_id, job_id) WHERE a.rule_id = $1
							AND a.sent_as = $2 AND a.starts_at = $3 AND l.outcome = 'delivered'`, r, as, time.UnixMilli(start)) > 0
					})
					// The ticks run ahead of the database's clock here, by which messages are recorded, and never do
					// otherwise: the new ones are moved to just after the tick that they answer.
					for _, table := range []string{"notification_job_log", "alert_notifications"} {
						storetest.Exec(t, e.tdb.SuperURL, "UPDATE "+table+" SET at = $1::timestamptz + (at - date_trunc('second', at)) WHERE NOT job_id = ANY($2)",
							ev.Now().Add(time.Second), moved)
					}
					if err := json.Unmarshal([]byte(e.q("SELECT coalesce(json_agg(job_id), '[]')::text FROM notification_job_log")), &moved); err != nil {
						t.Fatal(err)
					}
				}
				check := func(what string, runs []eventRun, want ...eventRun) {
					t.Helper()
					if len(runs) < len(want) {
						t.Fatalf("%s: %d events, want at least %d", what, len(runs), len(want))
					}
					for i, w := range want {
						g := runs[len(runs)-len(want)+i]
						if g.start != w.start || g.endedBy != w.endedBy || !slices.Equal(g.msgs, w.msgs) || (g.told == nil) != (w.told == nil) {
							t.Errorf("%s: event %d: %+v, want %+v", what, i, g, w)
						}
						for k, v := range w.told {
							if fmt.Sprint(g.told[k]) != fmt.Sprint(v) {
								t.Errorf("%s: event %d: toldBefore %v, want %s %v", what, i, g.told, k, v)
							}
						}
					}
				}
				f := func(x int64) string { return fmt.Sprintf("firing %d", x) }
				res := func(x int64) string { return fmt.Sprintf("resolved %d", x) }
				if !damped {
					svc := rules.New(e.db, nil)
					rc := &core.RequestCtx{Org: e.org, Actor: core.LocalActor(), RequestID: "itest-events", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
					first := tick(true)
					delivered("firing", first)
					p, err := svc.SetPaused(itestCtx(t), rc, uid, 1, core.PauseOn)
					if err != nil {
						t.Fatal(err)
					}
					time.Sleep(time.Second)
					tick(true)
					if _, err := svc.SetPaused(itestCtx(t), rc, uid, p.Rule.ETag, core.PauseOff); err != nil {
						t.Fatal(err)
					}
					time.Sleep(time.Second)
					second := tick(true)
					n.waitPasses(t, 2)
					told := map[string]any{"cause": "pause", "startsAt": float64(first), "event": float64(first)}
					check("resumed", e.eventRuns(t, uid, 0), eventRun{start: first, endedBy: "paused", msgs: []string{f(first)}},
						eventRun{start: second, endedBy: "<nil>", told: told})
					tick(false)
					delivered("resolved", first)
					for _, later := range []time.Duration{0, 40 * 24 * time.Hour} {
						check(fmt.Sprintf("resolved, %v later", later), e.eventRuns(t, uid, later),
							eventRun{start: first, endedBy: "paused", msgs: []string{f(first), res(first)}},
							eventRun{start: second, endedBy: "resolved", msgs: []string{res(first)}, told: told})
					}
					return
				}
				for i := range 3 {
					f := tick(true)
					delivered("firing", f)
					tick(false)
					if i == 2 { // flapping from here: a change is told only once it holds, a tick later
						tick(false)
					}
					delivered("resolved", f)
				}
				start := tick(true)
				late := tick(true)
				delivered("firing", late)
				check("told a tick late", e.eventRuns(t, uid, 0), eventRun{start: start, endedBy: "<nil>", msgs: []string{f(late)}})
				tick(false)
				again := tick(true)
				tick(true)
				n.waitPasses(t, 2)
				told := map[string]any{"cause": "damping", "startsAt": float64(late), "event": float64(start)}
				check("over two runs", e.eventRuns(t, uid, 0), eventRun{start: start, endedBy: "resolved", msgs: []string{f(late)}},
					eventRun{start: again, endedBy: "<nil>", told: told})
				tick(false)
				tick(false)
				delivered("resolved", late)
				for _, later := range []time.Duration{0, 40 * 24 * time.Hour} {
					check(fmt.Sprintf("over, %v later", later), e.eventRuns(t, uid, later),
						eventRun{start: start, endedBy: "resolved", msgs: []string{f(late), res(late)}},
						eventRun{start: again, endedBy: "resolved", msgs: []string{res(late)}, told: told})
				}
			})
		}
	}
}
