//go:build itest

package history_test

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval/evaltest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func jobs(items []map[string]any) []string {
	out := []string{}
	for _, it := range items {
		labels, _ := it["labels"].(map[string]any)
		out = append(out, fmt.Sprint(labels["job"]))
	}
	return out
}

// TestEventsRunningAtFrom (#792 §3.2): the events that run as the range starts are listed after
// those that begin in it, whether they end inside it, after its end or not at all, and also when
// the first row in the range only changes a flag; one that ends as the range starts is not. At most
// 2,000 of them are listed, and the last page says that there are more.
func TestEventsRunningAtFrom(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			id, uid := e.createRule(t, spec("running"))
			from, to := base.Add(-2*time.Hour), base.Add(-time.Hour)
			h := func(n uint64, job string) *histBuilder {
				return newHist(id, lh(n), map[string]string{"job": job}, base.Add(-10*time.Hour))
			}
			at := func(d time.Duration) time.Time { return from.Add(d) }
			e.write(t,
				h(1, "inside").to(at(-50*time.Minute), core.StateFiring).to(at(10*time.Minute), core.StateResolved),
				h(2, "after").to(at(-40*time.Minute), core.StateFiring).to(at(90*time.Minute), core.StateNormal),
				h(3, "still").to(at(-30*time.Minute), core.StateNoData),
				h(4, "flagged").to(at(-20*time.Minute), core.StateFiring).flag(at(5*time.Minute), 2).to(at(20*time.Minute), core.StateError),
				h(5, "ends at from").to(at(-15*time.Minute), core.StateFiring).to(at(0), core.StateResolved),
				h(6, "starts at from").to(at(0), core.StateFiring),
				h(7, "begins inside").to(at(30*time.Minute), core.StateFiring),
				h(8, "later").to(at(61*time.Minute), core.StateFiring),
			)
			want := []string{"begins inside", "flagged", "starts at from", "flagged", "still", "after", "inside"}
			for _, limit := range []string{"1", "3", "50"} {
				items, _, last := eventPages(t, e.h, eventsQ(from, to, "limit", limit))
				if got := jobs(items); !slices.Equal(got, want) {
					t.Errorf("limit %s: %v, want %v", limit, got, want)
				}
				if last.body["beforeCapped"] != nil {
					t.Errorf("limit %s: beforeCapped with 4 events", limit)
				}
			}
			storetest.Exec(t, e.tdb.SuperURL, `WITH r AS (SELECT org_id, id FROM alert_rules WHERE uid = $1), n AS (
				INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state, to_state, from_since,
				  flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT org_id, 13, $2::timestamptz - make_interval(secs => k), gen_random_uuid(), id, 1, int8send((k + 1000)::bigint), 'state', 'normal', 'firing',
				  $2::timestamptz - interval '9 hours', 0, 0, 'SEV2', (SELECT id FROM tenant_bindings LIMIT 1), jsonb_build_object('job', 'many'), 1, 'ok'
				FROM r, generate_series(1, 2100) AS k)
				INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, fencing, eval_state, history_since)
				SELECT org_id, id, int8send((k + 1000)::bigint), '{"job":"many"}', '{}', 'firing', $2::timestamptz - make_interval(secs => k), 1, '{}', $2
				FROM r, generate_series(1, 2100) AS k`, uid, from)
			items, first, last := eventPages(t, e.h, eventsQ(from, to, "limit", "200"))
			if len(items) != 2003 || last.body["beforeCapped"] != true || first.body["beforeCapped"] != nil {
				t.Errorf("%d events, capped first %v last %v, want 3 in the range, 2,000 before it and the cap said last", len(items),
					first.body["beforeCapped"], last.body["beforeCapped"])
			}
		})
	}
}

// TestEventsEndCauses (#792 §3.3, review 1 finding 2): what ended an event is named, and only an
// alert that ended by itself is under resolved. A running alert's severity, value and rule version
// are those at its start, also from the list of firing alerts.
func TestEventsEndCauses(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			id, _ := e.createRule(t, spec("causes"))
			gone, _ := e.createRule(t, spec("gone"))
			start := base.Add(-time.Hour)
			var hs []*histBuilder
			causes := []string{core.StateResolved, core.StateNormal, core.StatePending, core.StateNoData, core.StateError, core.StatePaused}
			for i, to := range causes {
				b := newHist(id, lh(uint64(i+1)), map[string]string{"job": to}, start.Add(-time.Hour)) //nolint:gosec // small
				hs = append(hs, b.to(start.Add(time.Duration(-i)*time.Second), core.StateFiring).to(base.Add(-30*time.Minute-time.Duration(i)*time.Second), to))
			}
			hs = append(hs, newHist(gone, lh(1), map[string]string{"job": core.EndRuleDeleted}, start.Add(-time.Hour)).
				to(start.Add(-20*time.Second), core.StateFiring))
			sev := newHist(id, lh(50), map[string]string{"job": "live"}, start.Add(-time.Hour))
			sev.sev = "SEV1"
			hs = append(hs, sev.to(start.Add(-30*time.Second), core.StateFiring))
			hs = append(hs, newHist(id, lh(51), map[string]string{"job": "was error"}, start.Add(-time.Hour)).
				to(start.Add(-40*time.Second), core.StateError).to(base.Add(-20*time.Minute), core.StateFiring))
			e.write(t, hs...)
			e.setDeleted(t, gone, base.Add(-10*time.Minute), nil)
			endedBy := map[string]string{}
			for _, s := range core.EventStates {
				items, _, _ := eventPages(t, e.h, eventsQ(base.Add(-3*time.Hour), time.Time{}, "state", s))
				var got []string
				for i, it := range items {
					job := jobs(items)[i]
					got = append(got, job+"/"+fmt.Sprint(it["state"]))
					if it["endedBy"] != nil {
						endedBy[got[i]] = fmt.Sprint(it["endedBy"])
					}
					if job == "live" && (it["severity"] != "SEV1" || it["value"] != "1.5" || it["threshold"] != "1" || it["ruleVersion"] != 1.0) {
						t.Errorf("a firing alert %v, want the severity, value and version at its start", it)
					}
				}
				want := map[string][]string{
					core.EventFiring:      {"was error/firing", "live/firing"},
					core.EventResolved:    {"resolved/firing", "normal/firing"},
					core.EventInterrupted: {"pending/firing", "nodata/firing", "error/firing", "paused/firing", "ruleDeleted/firing"},
					core.EventNoData:      {"nodata/nodata"},
					core.EventError:       {"error/error", "was error/error"},
				}[s]
				if !slices.Equal(got, want) {
					t.Errorf("state %s: %v, want %v", s, got, want)
				}
			}
			for _, x := range append(causes, core.EndRuleDeleted) {
				if got := endedBy[x+"/firing"]; got != x {
					t.Errorf("an alert ended by %s says %q", x, got)
				}
			}
			for q, want := range map[string]int{"severity=SEV1": 1, "severity=SEV2": 11, "severity=SEV3,SEV4": 0, "severity=SEV1&state=firing": 1,
				"severity=SEV2&state=firing": 1} {
				if r := get(t, e.h, eventsQ(base.Add(-3*time.Hour), time.Time{})+"&"+q); r.status != http.StatusOK || len(r.items()) != want {
					t.Errorf("%s: %d, %d events, want %d", q, r.status, len(r.items()), want)
				}
			}
		})
	}
}

// TestEventsAckEpisode (#792 §3.2, review 1 finding 3): the tick of 12:50:00 commits at 12:50:03 and
// moves the alert to error; an ack at 12:50:01 was written on the firing run. It shows there, and
// the error that nobody acknowledged says so. An unack takes it back.
func TestEventsAckEpisode(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			id, _ := e.createRule(t, spec("acked"))
			tick := base.Add(-10 * time.Minute)
			h := newHist(id, lh(1), map[string]string{"job": "a"}, base.Add(-time.Hour)).to(tick.Add(-10*time.Minute), core.StateFiring)
			h.ack(tick.Add(time.Second), true)
			h.to(tick, core.StateError)
			back := newHist(id, lh(2), map[string]string{"job": "b"}, base.Add(-time.Hour)).to(tick.Add(-20*time.Minute), core.StateFiring)
			back.ack(tick, true).ack(tick.Add(time.Minute), false)
			live := newHist(id, lh(3), map[string]string{"job": "c"}, base.Add(-time.Hour)).to(tick.Add(-30*time.Minute), core.StateFiring)
			live.ack(tick, true)
			e.write(t, h, back, live)
			items, _, _ := eventPages(t, e.h, eventsQ(base.Add(-time.Hour), time.Time{}))
			got := map[string]int64{}
			for i, it := range items {
				got[jobs(items)[i]+"/"+fmt.Sprint(it["state"])] = eventMs(it, "ackedAt")
				if eventMs(it, "ackedAt") >= 0 && it["ackedBy"] != core.LocalPrincipalID.String() {
					t.Errorf("acknowledged by %v", it["ackedBy"])
				}
			}
			want := map[string]int64{"a/error": -1, "a/firing": tick.Add(time.Second).UnixMilli(), "b/firing": -1, "c/firing": tick.UnixMilli()}
			if fmt.Sprint(got) != fmt.Sprint(want) {
				t.Errorf("acks %v, want %v", got, want)
			}
		})
	}
}

// TestEventsStale (#792 §3.3, review 1 finding 4): a healthy evaluator is never called stopped: at
// an interval of 1 min between the checkpoints of its instances, nor at 10 min. Once it stops,
// staleSince is its last evaluation, but not for a range that ended before it. Without a rule that
// should run, noRules says so and nothing is said of gaps.
func TestEventsStale(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			// The reads have a clock of their own, so that the evaluator can stop.
			reads := &clock{t: base}
			svc := e.newService(e.db, e.sec)
			history.SetNow(svc, reads.Now)
			h := gateway.New(gateway.Deps{AlertHistory: svc, AlertRules: e.rules, Org: e.org, Now: reads.Now})
			head := func(from, to time.Time) map[string]any {
				t.Helper()
				r := get(t, h, eventsQ(from, to))
				if r.status != http.StatusOK {
					t.Fatalf("%d %s", r.status, r.raw)
				}
				return r.body
			}
			b := head(base.Add(-time.Hour), time.Time{})
			if b["noRules"] != true || b["staleSince"] != nil || b["gapsKnownFrom"] != nil || fmt.Sprint(b["gaps"]) != "[]" {
				t.Errorf("without rules: %v, want noRules alone", b)
			}
			slow := spec("each ten minutes")
			slow.Interval = "10m"
			a, ua := e.createRule(t, spec("each minute"))
			s, _ := e.createRule(t, slow)
			e.startEval(t, &evaltest.FakeSource{Fn: func(*eval.Rule, time.Time) (eval.Answer, error) { return answer(1, "a"), nil }})
			for k := range 5 {
				reads.Set(e.stepTo(t, k, a))
				b := head(base.Add(-time.Hour), time.Time{})
				if b["staleSince"] != nil || b["noRules"] != nil || fmt.Sprint(b["gaps"]) != "[]" {
					t.Errorf("after %d min: %v, want a healthy evaluator and no gap", k, b)
				}
			}
			// Only the slow rule is left: 25 min after its tick it is not overdue, 31 min after it is.
			e.setPaused(t, ua, core.PauseOn)
			tick := newest(s, 10*time.Minute, e.clock.Now())
			mark := fmt.Sprint(tick.UnixMilli())
			for end := time.Now().Add(30 * time.Second); e.super.String(
				"SELECT coalesce((extract(epoch FROM last_eval_at) * 1000)::bigint::text, '') FROM alert_rules WHERE id = $1", s) != mark; {
				if time.Now().After(end) {
					t.Fatal("the slow rule's tick was not evaluated within 30 s")
				}
				time.Sleep(20 * time.Millisecond)
			}
			reads.Set(tick.Add(25 * time.Minute))
			if b := head(base.Add(-time.Hour), time.Time{}); b["staleSince"] != nil {
				t.Errorf("25 min after a tick of a rule of 10 min: staleSince %v", b["staleSince"])
			}
			reads.Set(tick.Add(31 * time.Minute))
			if b := head(base.Add(-time.Hour), time.Time{}); eventMs(b, "staleSince") != tick.UnixMilli() {
				t.Errorf("31 min after its last tick: %v, want staleSince %d", b, tick.UnixMilli())
			}
			if b := head(base.Add(-3*time.Hour), base.Add(-2*time.Hour)); b["staleSince"] != nil {
				t.Errorf("a range that ended before the last evaluation says %v", b["staleSince"])
			}
		})
	}
}

// TestEventsGaps (#792 §3.2): the hours without a recorded evaluation are gaps, those side by side
// one gap, never the hour under way; before the recorded hours nothing is claimed, and before the
// kept history historyFrom says so. More than 20 gaps: what lies before them is unknown.
func TestEventsGaps(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			e.createRule(t, spec("gaps"))
			hour := base.Truncate(time.Hour)
			at := func(h int) time.Time { return hour.Add(time.Duration(h) * time.Hour) }
			e.evalHours(t, at(-100), at(-8), at(-7), at(-6), at(-3), at(0))
			gaps := func(b map[string]any) string {
				var out []string
				xs, _ := b["gaps"].([]any)
				for _, x := range xs {
					m, _ := x.(map[string]any)
					out = append(out, fmt.Sprintf("%d..%d", (eventMs(m, "from")-hour.UnixMilli())/3_600_000, (eventMs(m, "to")-hour.UnixMilli())/3_600_000))
				}
				return strings.Join(out, " ")
			}
			for _, x := range []struct {
				from, to time.Time
				gaps     string
				known    int64
			}{
				{at(-10), time.Time{}, "-3..-2 -8..-5", -1},
				{at(-7).Add(30 * time.Minute), at(-4), "-7..-5", -1},
				{at(-5), at(-3), "", -1},
				{at(-200), at(-90), "", at(-100).UnixMilli()},
			} {
				r := get(t, e.h, eventsQ(x.from, x.to))
				if r.status != http.StatusOK || gaps(r.body) != x.gaps || eventMs(r.body, "gapsKnownFrom") != x.known || r.body["historyFrom"] != nil {
					t.Errorf("from %v: %d %s, want gaps %q known from %d", x.from, r.status, r.raw, x.gaps, x.known)
				}
			}
			storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM alert_replay_hours WHERE extract(hour FROM hour AT TIME ZONE 'UTC')::int % 2 = 0")
			r := get(t, e.h, eventsQ(at(-90), time.Time{}))
			if xs, _ := r.body["gaps"].([]any); len(xs) != 20 || eventMs(r.body, "gapsKnownFrom") < at(-60).UnixMilli() {
				t.Errorf("many gaps: %s, want 20 and gapsKnownFrom", r.raw)
			}
			// The floor of a short retention.
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, 'alert_history', 3, now())`, uuid.UUID(e.org))
			r = get(t, e.h, eventsQ(base.Add(-200*24*time.Hour), time.Time{}))
			// By PostgreSQL's months: three before 31 December are 30 September, for Go's AddDate 1 October.
			floor := time.UnixMilli(storetest.QueryInt(t, e.tdb.SuperURL, "SELECT (extract(epoch FROM (now() AT TIME ZONE 'UTC') - interval '3 months') * 1000)::bigint"))
			if d := time.UnixMilli(eventMs(r.body, "historyFrom")).Sub(floor); d < 0 || d > time.Hour+time.Minute {
				t.Errorf("historyFrom %v, want the hour after the floor %v", r.body["historyFrom"], floor)
			}
		})
	}
}

// TestEventsPermission (#792 §3.2, T16-036): a rule that the caller may not read changes nothing in
// the answer, searchedTo and the counts included: it is byte for byte the answer without that
// rule. Another organisation's events are never listed, and a restricted scope reads nothing.
func TestEventsPermission(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			e.secondOrg(t, "other-rule")
			mine, _ := e.createRule(t, spec("mine"))
			hidden, hiddenUID := e.createRule(t, spec("hidden"))
			from := base.Add(-300 * 24 * time.Hour)
			e.evalHours(t, from)
			bulk := func(rule uuid.UUID, n int, off time.Duration) {
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
					to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
					SELECT r.org_id, 13, $3::timestamptz - make_interval(mins => 60 * k + s.off), gen_random_uuid(), r.id, 1, int8send((k % 40)::bigint), 'state', s.f, s.t,
					  $3::timestamptz - make_interval(mins => 60 * k + 100), 0, 0, 'SEV2', (SELECT id FROM tenant_bindings WHERE org_id = r.org_id LIMIT 1),
					  jsonb_build_object('job', 'j' || k % 40), 1, 'ok'
					FROM alert_rules r, generate_series(1, $2::int) AS k, (VALUES (30, 'normal', 'firing'), (10, 'firing', 'resolved')) AS s(off, f, t)
					WHERE r.id = $1`, rule, n, base.Add(-off))
			}
			bulk(mine, 5400, 0)
			h := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now, Authz: onlyRules{ids: []uuid.UUID{mine}}})
			queries := []string{"", "&state=firing", "&state=resolved&limit=7", "&labels=job%3Dnone", "&q=hidden", "&state=error", "&rule=" + hiddenUID}
			read := func() []string {
				var out []string
				for _, q := range queries {
					r := get(t, h, eventsQ(from, base)+q)
					if r.status != http.StatusOK {
						t.Fatalf("%s: %d %s", q, r.status, r.raw)
					}
					text := string(r.raw)
					if i := strings.Index(text, `,"nextCursor"`); i >= 0 {
						text = text[:i]
					}
					out = append(out, q+" "+text+fmt.Sprint(r.next() != ""))
				}
				return out
			}
			before := read()
			if !strings.Contains(before[3], "searchedTo") {
				t.Errorf("a label without a match: %.200s, want searchedTo", before[3])
			}
			bulk(hidden, 6000, 7*time.Minute)
			e.write(t, newHist(hidden, lh(900), map[string]string{"job": "secret"}, base.Add(-time.Hour)).to(base.Add(-20*time.Minute), core.StateFiring))
			after := read()
			for i := range queries {
				if before[i] != after[i] {
					t.Errorf("%q changed with a rule that cannot be read:\n%.400s\n%.400s", queries[i], before[i], after[i])
				}
			}
			for _, it := range get(t, e.h, eventsQ(from, base, "limit", "200")).items() {
				if r, _ := it["rule"].(map[string]any); r["uid"] == "other-rule" {
					t.Error("another organisation's event is listed")
				}
			}
			restricted := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now,
				Scope: func(core.Principal) core.DataScope {
					return core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
				}})
			if r := get(t, restricted, eventsQ(from, base)); r.status != http.StatusForbidden || r.reason() != "scope.restricted" {
				t.Errorf("a restricted scope: %d %s, want 403 scope.restricted", r.status, r.raw)
			}
		})
	}
}

// TestEventsRedacted (#792 §3.3, T16-019): labels and titles are masked, and a masked value is found
// only by its mask, in labels and in the text search. The rule's own labels are not repeated on
// its events, but they can be filtered by.
func TestEventsRedacted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			s := spec("Call +44 20 7946 0018 now")
			s.Labels = map[string]string{"team": "payments"}
			id, _ := e.createRule(t, s)
			e.setPolicy(t, e.tdb.SuperURL, protect("env"))
			e.write(t, newHist(id, lh(1), map[string]string{"env": "prod-secret", "job": "Api", "team": "payments"}, base.Add(-time.Hour)).
				to(base.Add(-20*time.Minute), core.StateFiring))
			list := func(more ...string) resp { return get(t, e.h, eventsQ(base.Add(-time.Hour), time.Time{}, more...)) }
			r := list()
			if len(r.items()) != 1 || strings.Contains(string(r.raw), "prod-secret") || strings.Contains(string(r.raw), "7946") {
				t.Fatalf("%d %s, want one event, masked", r.status, r.raw)
			}
			labels, _ := r.items()[0]["labels"].(map[string]any)
			mask := fmt.Sprint(labels["env"])
			if labels["job"] != "Api" || labels["team"] != nil || labels["env"] == nil {
				t.Errorf("labels %v, want job and the masked env without the rule's team", labels)
			}
			for _, x := range []struct {
				k, v string
				n    int
			}{{"labels", "env=prod-secret", 0}, {"labels", "env=" + mask, 1}, {"labels", "team=payments", 1}, {"labels", "job!=Api", 0},
				{"q", "secret", 0}, {"q", "7946", 0}, {"q", "api", 1}, {"q", "CALL", 1}, {"q", "nothing", 0}} {
				if r := list(x.k, x.v); r.status != http.StatusOK || len(r.items()) != x.n {
					t.Errorf("%s %s: %d, %d events, want %d", x.k, x.v, r.status, len(r.items()), x.n)
				}
			}
		})
	}
}

// TestEventsScanBudget (#792 §3.3): a label, a severity and a text only on the oldest of 12,000
// events: the pages before it are empty with searchedTo and a cursor, each further back than the
// last, and never read as the end; then comes the event. A page asked for again with its ETag is
// 304 although its cursor is new and time has passed.
func TestEventsScanBudget(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			id, uid := e.createRule(t, spec("budget"))
			from := base.Add(-300 * 24 * time.Hour)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
				to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
				SELECT r.org_id, 13, $2::timestamptz - make_interval(mins => 30 * k + s.off), gen_random_uuid(), r.id, 1, int8send(k::bigint), 'state', s.f, s.t,
				  $2::timestamptz - make_interval(mins => 30 * k + 100), 0, 0, CASE WHEN k = 12000 THEN 'SEV1' ELSE 'SEV3' END,
				  (SELECT id FROM tenant_bindings LIMIT 1), jsonb_build_object('job', CASE WHEN k = 12000 THEN 'needle' ELSE 'hay' END), 1, 'ok'
				FROM alert_rules r, generate_series(1, 12000) AS k, (VALUES (20, 'normal', 'firing'), (5, 'firing', 'resolved')) AS s(off, f, t)
				WHERE r.id = $1`, id, base)
			for _, q := range []string{"labels=job%3Dneedle", "severity=SEV1", "q=needle", "state=resolved&severity=SEV1", "rule=" + uid + "&q=needle",
				"rule=" + uid + "&fp=" + hexOf(lh(12000)), "rule=" + uid + "&fp=" + policy.Fingerprint(id, lh(12000))} {
				path := eventsQ(from, time.Time{}) + "&" + q
				p, empty, last := path, 0, base.UnixMilli()
				for {
					r := get(t, e.h, p)
					if r.status != http.StatusOK {
						t.Fatalf("%s: %d %s", q, r.status, r.raw)
					}
					if len(r.items()) == 1 {
						if r.items()[0]["severity"] != "SEV1" {
							t.Errorf("%s: found %s", q, r.raw)
						}
						break
					}
					to := eventMs(r.body, "searchedTo")
					if len(r.items()) != 0 || r.next() == "" || to < 0 || to >= last || empty > 100 {
						t.Fatalf("%s: page %d: %s, want an empty page with a cursor, searched further back than %d", q, empty, r.raw, last)
					}
					if (empty == 0) != (r.body["firingNow"] != nil) {
						t.Errorf("%s: page %d: firingNow %v, want it on the first page alone", q, empty, r.body["firingNow"])
					}
					last, empty = to, empty+1
					p = path + "&cursor=" + r.next()
				}
				if empty < 2 {
					t.Errorf("%s: %d empty pages, want at least 2 of 5,000 rows", q, empty)
				}
			}
			first := get(t, e.h, eventsQ(from, time.Time{}))
			e.clock.Set(base.Add(5 * time.Second))
			if again := get(t, e.h, eventsQ(from, time.Time{}), "If-None-Match", first.header.Get("ETag")); first.status != http.StatusOK ||
				again.status != http.StatusNotModified {
				t.Errorf("the same page 5 s later: %d, want 304", again.status)
			}
			if r := get(t, e.h, eventsQ(from, time.Time{}, "severity", "SEV2", "cursor", first.next())); r.status != http.StatusBadRequest {
				t.Errorf("a cursor of another filter: %d, want 400", r.status)
			}
		})
	}
}

// TestEventsPlaceholder: the rule-level event of a query without series says that it is one.
func TestEventsPlaceholder(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			id, _ := e.createRule(t, spec("placeholder"))
			e.write(t, newHist(id, keyhash.Placeholder(id), map[string]string{}, base.Add(-time.Hour)).to(base.Add(-20*time.Minute), core.StateNoData),
				newHist(id, lh(1), map[string]string{}, base.Add(-time.Hour)).to(base.Add(-30*time.Minute), core.StateFiring))
			items := get(t, e.h, eventsQ(base.Add(-time.Hour), time.Time{})).items()
			if len(items) != 2 || items[0]["isPlaceholder"] != true || items[1]["isPlaceholder"] != false {
				t.Errorf("%v, want the no-data event alone to be the placeholder", items)
			}
		})
	}
}

// TestEventsOverdue (#792 code review r1 finding 4): a rule that should run and isn't checked, beside
// healthy ones, is counted: of the rules asked for, not paused or deleted, last checked before the end
// of the range. A resume counts as a check until the rule's next tick is due.
func TestEventsOverdue(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			_, healthy := e.createRule(t, spec("healthy"))
			stuck, stuckUID := e.createRule(t, spec("stuck"))
			slow := spec("each ten minutes")
			slow.Interval = "10m"
			slowID, _ := e.createRule(t, slow)
			e.evalHours(t, base.Add(-10*24*time.Hour))
			last := func(id uuid.UUID, at time.Time) {
				storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET last_eval_at = $2 WHERE id = $1", id, at)
			}
			want := func(what string, n int64, to time.Time, more ...string) {
				t.Helper()
				r := get(t, e.h, eventsQ(base.Add(-6*24*time.Hour), to, more...))
				if r.status != http.StatusOK || eventMs(r.body, "overdue") != n || r.body["staleSince"] != nil {
					t.Errorf("%s: %d %s, want overdue %d (-1: absent) and no staleSince", what, r.status, r.raw, n)
				}
			}
			last(slowID, base.Add(-25*time.Minute))
			want("all healthy", -1, time.Time{})
			last(stuck, base.Add(-2*24*time.Hour))
			want("one stuck", 1, time.Time{})
			want("asked for", 1, time.Time{}, "rule", stuckUID)
			want("another asked for", -1, time.Time{}, "rule", healthy)
			want("a range that ended before its last check", -1, base.Add(-3*24*time.Hour))
			last(slowID, base.Add(-31*time.Minute))
			want("two", 2, time.Time{})
			last(slowID, base)
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO rule_pause_spans (org_id, rule_id, span_id, paused_at, resumed_at)
				SELECT org_id, id, gen_random_uuid(), $2, $3 FROM alert_rules WHERE id = $1`, stuck, base.Add(-47*time.Hour), base.Add(-time.Minute))
			want("just resumed", -1, time.Time{})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE rule_pause_spans SET resumed_at = $1", base.Add(-4*time.Minute))
			want("resumed and still not checked", 1, time.Time{})
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE id = $1", stuck)
			want("paused", -1, time.Time{})
		})
	}
}

// TestEventsCapCountsCandidates (code review r1 finding 8): the cap is on what was looked at. One
// candidate that turns out not to run as the range starts doesn't hide that more were left out.
func TestEventsCapCountsCandidates(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			id, _ := e.createRule(t, spec("cap"))
			from := base.Add(-2 * time.Hour)
			// It begins as the range starts, so it is in the range, not before it.
			hs := []*histBuilder{newHist(id, lh(1), map[string]string{"job": "at from"}, from.Add(-time.Hour)).
				to(from, core.StateFiring).to(from.Add(time.Minute), core.StateResolved)}
			for i := range uint64(2001) {
				hs = append(hs, newHist(id, lh(10+i), map[string]string{"job": "before"}, from.Add(-2*time.Hour)).
					to(from.Add(-time.Hour-time.Duration(i)*time.Second), core.StateFiring)) //nolint:gosec // small
			}
			e.write(t, hs...)
			items, _, last := eventPages(t, e.h, eventsQ(from, time.Time{}, "limit", "200"))
			if last.body["beforeCapped"] != true || len(items) < 2000 || len(items) > 2001 {
				t.Errorf("%d events, beforeCapped %v, want about 2,000 of 2,002 and the cap said", len(items), last.body["beforeCapped"])
			}
		})
	}
}

// TestHistoryReadsWithoutJIT (code review r1 finding 11): the reads never pay for compiling a
// statement whose estimate has grown with the history.
func TestHistoryReadsWithoutJIT(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			storetest.Exec(t, e.tdb.SuperURL, `DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET jit = on', current_database()); END $$`)
			db, err := store.Open(itestCtx(t), e.tdb.AppURL, 2)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			if off, err := history.JITOff(itestCtx(t), e.newService(db, e.newSecrets(t, db)), e.rc()); err != nil || !off {
				t.Errorf("jit off %v, %v, want it off in a history read", off, err)
			}
		})
	}
}
