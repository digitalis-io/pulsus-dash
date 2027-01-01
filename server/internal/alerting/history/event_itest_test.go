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

	"github.com/digitalis-io/pulsus-dash/server/internal/authz/authztest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func eventPath(uid, inst string, at time.Time) string {
	return eventsRoute + "/" + uid + "/" + inst + "/" + ms(at)
}

// instOf is the opaque id of the only instance of a rule's events.
func (e *henv) instOf(t *testing.T, uid string) string {
	t.Helper()
	items, _, _ := eventPages(t, e.h, eventsQ(e.clock.Now().Add(-399*24*time.Hour), time.Time{}, "rule", uid, "limit", "200"))
	if len(items) == 0 {
		t.Fatalf("no event of %s", uid)
	}
	return fmt.Sprint(items[0]["instance"])
}

func (e *henv) floor(t *testing.T) time.Time {
	t.Helper()
	f, err := time.Parse(time.RFC3339Nano, storetest.BoundQueryString(t, e.tdb.AppURL, e.org,
		`SELECT to_char(pulsus_floor('alert_history') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`))
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func atOf(m map[string]any, k string) int64 {
	o, _ := m[k].(map[string]any)
	return eventMs(o, "at")
}

// TestEventByTime (#792 §3.4): the run that holds the time, from its start to its last ms; the end is the
// next one's. It says what began, what ended it and what the rule says; a rename, a deletion and another
// firing don't move its address.
func TestEventByTime(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			s := spec("by time")
			s.For = "5m"
			s.Annotations = map[string]string{"summary": "Checkout is slow", "description": "Look at the pool", "runbook_url": "https://runbooks.example.test/pool"}
			id, uid := e.createRule(t, s)
			ago := func(min int) time.Time { return base.Add(-time.Duration(min) * time.Minute) }
			h := newHist(id, lh(1), map[string]string{"job": "a"}, ago(400)).to(ago(365), core.StatePending).to(ago(360), core.StateFiring).
				flag(ago(350), 8).ack(ago(340), true).to(ago(300), core.StateError).to(ago(240), core.StateFiring).to(ago(180), core.StateResolved).
				to(ago(60), core.StateFiring)
			e.write(t, h)
			e.evalHours(t, ago(500))
			inst := e.instOf(t, uid)
			read := func(at time.Time) resp { t.Helper(); return get(t, e.h, eventPath(uid, inst, at)) }
			start := func(name string, at time.Time, want int64) map[string]any {
				t.Helper()
				r := read(at)
				if r.status != http.StatusOK || eventMs(r.body, "start") != want || eventMs(r.body, "at") != want {
					t.Fatalf("%s: %d %s, want the event of %d", name, r.status, r.raw, want)
				}
				return r.body
			}
			b := start("its start", ago(360), ago(360).UnixMilli())
			start("its last ms", ago(300).Add(-time.Millisecond), ago(360).UnixMilli())
			start("its end", ago(300), ago(300).UnixMilli())
			start("running", base, ago(60).UnixMilli())
			for _, at := range []time.Time{ago(361), ago(180), ago(100), ago(380)} {
				if r := read(at); r.status != http.StatusNotFound || r.reason() != "" {
					t.Errorf("between the events, at %v: %d %s, want 404", at, r.status, r.raw)
				}
			}
			var log []string
			for _, x := range b["log"].([]any) {
				m, _ := x.(map[string]any)
				log = append(log, fmt.Sprintf("%d %v %v", (base.UnixMilli()-eventMs(m, "at"))/60_000, m["kind"], m["to"]))
			}
			if got, want := strings.Join(log, ", "), "300 state error, 340 flag firing, 350 flag firing, 360 state firing, 365 state pending"; got != want {
				t.Errorf("log %s, want %s", got, want)
			}
			cond, _ := b["condition"].(map[string]any)
			if b["endedBy"] != "error" || eventMs(b, "ackedAt") != ago(340).UnixMilli() || b["summary"] != "Checkout is slow" || b["description"] != "Look at the pool" ||
				b["runbookUrl"] != "https://runbooks.example.test/pool" || b["runbookRedacted"] != nil || b["for"] != "5m" || cond["op"] != "above" ||
				b["seriesKey"] != hexOf(lh(1)) || eventMs(b, "headVersion") != 1 || b["canAck"] != true || b["stale"] != false || b["logTruncated"] != false ||
				eventMs(b, "lastEvalAt") != base.UnixMilli() || fmt.Sprint(b["panels"]) != "[]" {
				t.Errorf("event %v", b)
			}
			if atOf(b, "previous") != -1 || atOf(b, "next") != ago(300).UnixMilli() {
				t.Errorf("beside the first: %v and %v, want none and the error", b["previous"], b["next"])
			}
			if b := start("the third", ago(240), ago(240).UnixMilli()); atOf(b, "previous") != ago(300).UnixMilli() || atOf(b, "next") != ago(60).UnixMilli() {
				t.Errorf("beside the third: %v and %v", b["previous"], b["next"])
			}
			if b := start("the last", ago(60), ago(60).UnixMilli()); b["next"] != nil || b["end"] != nil {
				t.Errorf("the running event: %v, want no end and no next", b)
			}
			r := read(ago(360))
			if n := get(t, e.h, eventPath(uid, inst, ago(360)), "If-None-Match", r.header.Get("ETag")); n.status != http.StatusNotModified {
				t.Errorf("with its ETag: %d, want 304", n.status)
			}
			e.clock.Set(base.Add(4 * time.Minute))
			if b := read(ago(60)).body; b["stale"] != true {
				t.Errorf("4 min after the last evaluation: stale %v, want true", b["stale"])
			}
			e.clock.Set(base)
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET title = 'renamed' WHERE id = $1", id)
			e.setDeleted(t, id, ago(10), nil)
			b = start("after the deletion", ago(60), ago(60).UnixMilli())
			rule, _ := b["rule"].(map[string]any)
			if rule["title"] != "renamed" || rule["deleted"] != true || b["endedBy"] != core.EndRuleDeleted || eventMs(b, "end") != ago(10).UnixMilli() ||
				b["canAck"] != false || b["stale"] != false || b["headVersion"] != nil || b["summary"] != "Checkout is slow" {
				t.Errorf("after the deletion: %v", b)
			}
			if r := read(ago(5)); r.status != http.StatusNotFound {
				t.Errorf("after the end by a deletion: %d, want 404", r.status)
			}
		})
	}
}

// TestEventLogBound (#792 §3.4): 500 rows of a run at most, the newest, and it says so.
func TestEventLogBound(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			id, uid := e.createRule(t, spec("log"))
			b := newHist(id, lh(1), map[string]string{"job": "a"}, base.Add(-20*time.Hour)).to(base.Add(-19*time.Hour), core.StateFiring)
			for i := range 520 {
				b.flag(base.Add(-18*time.Hour+time.Duration(i)*time.Minute), []int{0, 8}[i%2])
			}
			b.to(base.Add(-time.Hour), core.StateResolved)
			e.write(t, b)
			r := get(t, e.h, eventPath(uid, e.instOf(t, uid), base.Add(-19*time.Hour)))
			log, _ := r.body["log"].([]any)
			if r.status != http.StatusOK || len(log) != 500 || r.body["logTruncated"] != true {
				t.Fatalf("%d, %d rows, truncated %v, want 500 and truncated", r.status, len(log), r.body["logTruncated"])
			}
			if top, _ := log[0].(map[string]any); top["to"] != core.StateResolved {
				t.Errorf("first row %v, want the end", top)
			}
		})
	}
}

// TestEventPastRetention (#792 §5, review 2 finding 1): the address of an expired event says that it is
// past retention, never the later run of the same instance that lies across the floor, ended or live. A
// live run that began before the floor keeps its true start, and its address the next day too.
func TestEventPastRetention(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			// The months before the floor's too: their partitions are dropped, and here they hold rows.
			for _, parent := range []string{"alert_transitions_r13", "alert_transition_carries_r13"} {
				e.monthLeaves(t, parent, 14)
			}
			floor := e.floor(t).Truncate(time.Hour)
			day := 24 * time.Hour
			at := func(d time.Duration) time.Time { return floor.Add(d) }
			for _, live := range []bool{false, true} {
				id, uid := e.createRule(t, spec(fmt.Sprintf("retention, live %v", live)))
				h := newHist(id, lh(1), map[string]string{"job": "a"}, at(-6*day)).to(at(-5*day), core.StateFiring).to(at(-4*day), core.StateResolved).
					to(at(-2*day), core.StateFiring)
				end := at(3 * day)
				if !live {
					h.to(end, core.StateResolved)
				}
				e.write(t, h)
				inst := e.instOf(t, uid)
				old := get(t, e.h, eventPath(uid, inst, at(-5*day)))
				hintOf, _ := old.body["error"].(map[string]any)["hint"].(map[string]any)
				if old.status != http.StatusNotFound || old.reason() != "history.event.outOfRetention" || eventMs(hintOf, "oldest") < floor.UnixMilli() {
					t.Errorf("live %v: the expired address: %d %s, want 404 outOfRetention with oldest", live, old.status, old.raw)
				}
				// Between the two runs, before the floor.
				if r := get(t, e.h, eventPath(uid, inst, at(-3*day))); r.reason() != "history.event.outOfRetention" {
					t.Errorf("live %v: between: %d %s", live, r.status, r.raw)
				}
				listed := get(t, e.h, eventsQ(base.Add(-399*day), time.Time{}, "rule", uid)).items()
				if len(listed) != 1 {
					t.Fatalf("live %v: %d events listed, want 1", live, len(listed))
				}
				addr := time.UnixMilli(eventMs(listed[0], "at"))
				for range 2 {
					r := get(t, e.h, eventPath(uid, inst, addr))
					if r.status != http.StatusOK || eventMs(r.body, "at") != addr.UnixMilli() || eventMs(r.body, "start") != eventMs(listed[0], "start") {
						t.Fatalf("live %v: by its own address: %d %s", live, r.status, r.raw)
					}
					if live && (r.body["startsBefore"] != false || addr.UnixMilli() != at(-2*day).UnixMilli()) {
						t.Errorf("a live run: %s, want its true start", r.raw)
					}
					if !live && (r.body["startsBefore"] != true || addr.UnixMilli() != end.UnixMilli()-1) {
						t.Errorf("an ended run: %s, want startsBefore, by the last ms", r.raw)
					}
					e.clock.Set(base.Add(day))
				}
				e.clock.Set(base)
				if !live {
					if r := get(t, e.h, eventPath(uid, inst, at(-2*day))); r.reason() != "history.event.outOfRetention" {
						t.Errorf("the ended run by its start before the floor: %d %s", r.status, r.raw)
					}
				}
			}
		})
	}
}

// TestEventRefusals (#792 §3.4): what isn't there, may not be read, belongs to another organisation or is
// forged is one same 404, and one same outOfRetention before the floor. The boards that may not be read
// are absent, and what the rule says is masked.
func TestEventRefusals(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			e.secondOrg(t, "other-rule")
			s := spec("Call +44 20 7946 0018")
			s.Annotations = map[string]string{"summary": "Call +44 20 7946 0018", "runbook_url": "https://runbooks.example.test/+44 20 7946 0018"}
			id, uid := e.createRule(t, s)
			hidden, hiddenUID := e.createRule(t, spec("hidden"))
			at := base.Add(-20 * time.Minute)
			for i, r := range []uuid.UUID{id, hidden} {
				e.write(t, newHist(r, lh(uint64(i+1)), map[string]string{"job": "a"}, base.Add(-time.Hour)).to(at, core.StateFiring)) //nolint:gosec // small
			}
			inst, hiddenInst := e.instOf(t, uid), e.instOf(t, hiddenUID)
			for i, b := range []string{"seen", "unseen"} {
				bid := uuid.New()
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag)
					SELECT org_id, $1, $2, (SELECT id FROM folders f WHERE f.org_id = a.org_id LIMIT 1), $3, 1, 1 FROM alert_rules a WHERE a.id = $4`, bid, b, "Board "+b, id)
				panels := `"panels":[{"id":"p1","title":"Latency"}],"sections":[]`
				if i == 0 {
					panels = `"panels":[],"sections":[{"id":"s","panels":[{"id":"p1","title":"Latency"}]}]`
				}
				storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source)
					SELECT org_id, $1, 1, $2::jsonb, 1, decode(repeat('00', 32), 'hex'), 'local', 'ui' FROM alert_rules WHERE id = $3`, bid, "{"+panels+"}", id)
				for _, p := range []string{"p1", "gone"} {
					storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash)
						SELECT org_id, id, $2, $3, '{A}', false, 1, decode(repeat('00', 32), 'hex'), decode(repeat('00', 32), 'hex') FROM alert_rules WHERE id = $1`, id, b, p)
				}
			}
			who := core.LocalPrincipal
			who.ID = "event-reader"
			h := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now,
				Identify: func(*http.Request) (core.Principal, core.Actor) { return who, core.LocalActor() },
				Authz:    &authztest.Fixture{By: map[string]authztest.Grants{who.ID: {ReadRules: []uuid.UUID{id}, ReadBoards: []string{"seen"}}}}})
			r := get(t, h, eventPath(uid, inst, at))
			panels, _ := r.body["panels"].([]any)
			if r.status != http.StatusOK || fmt.Sprint(panels) != "[map[board:map[title:Board seen uid:seen] panel:map[id:p1 title:Latency]]]" {
				t.Errorf("%d %s, want the panel on the board that may be read", r.status, r.raw)
			}
			if strings.Contains(string(r.raw), "7946") || r.body["runbookRedacted"] != true || r.body["summary"] == nil {
				t.Errorf("%s, want the texts masked and the runbook marked", r.raw)
			}
			if r.body["canAck"] != false {
				t.Errorf("canAck %v without alert.ack", r.body["canAck"])
			}
			forged := strings.Repeat("0", 32)
			cases := map[string][2]string{"unknown rule": {"no-such-rule", inst}, "malformed rule": {"NO_RULE", inst}, "unreadable": {hiddenUID, hiddenInst},
				"another organisation": {"other-rule", inst}, "forged": {uid, forged}, "malformed instance": {uid, "zz"}, "another rule's instance": {uid, hiddenInst}}
			for _, w := range []struct {
				at     time.Time
				reason string
			}{{at, ""}, {e.floor(t).Add(-48 * time.Hour), "history.event.outOfRetention"}} {
				var first string
				names := make([]string, 0, len(cases))
				for n := range cases {
					names = append(names, n)
				}
				slices.Sort(names)
				for _, n := range names {
					r := get(t, h, eventPath(cases[n][0], cases[n][1], w.at))
					if first == "" {
						first = string(r.raw)
					}
					if r.status != http.StatusNotFound || r.reason() != w.reason || string(r.raw) != first {
						t.Errorf("%s: %d %s, want 404 %q, byte for byte %s", n, r.status, r.raw, w.reason, first)
					}
					// The messages of an event refuse the same.
					if cases[n][1] == "zz" || strings.ToLower(cases[n][0]) != cases[n][0] {
						continue
					}
					if r := get(t, h, rulesPath(cases[n][0])+"/notifications?instance="+cases[n][1]+"&event="+ms(w.at)); r.status != http.StatusNotFound || string(r.raw) != first {
						t.Errorf("messages, %s: %d %s, want %s", n, r.status, r.raw, first)
					}
				}
			}
			for _, bad := range []string{"now", "-1", "1e3"} {
				if r := get(t, h, eventsRoute+"/"+uid+"/"+inst+"/"+bad); r.status != http.StatusNotFound || r.reason() != "" {
					t.Errorf("at %s: %d %s, want 404", bad, r.status, r.raw)
				}
			}
			restricted := gateway.New(gateway.Deps{AlertHistory: e.svc, AlertRules: e.rules, Org: e.org, Now: e.clock.Now,
				Scope: func(core.Principal) core.DataScope {
					return core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"service": {"a"}}})
				}})
			if r := get(t, restricted, eventPath(uid, inst, at)); r.status != http.StatusForbidden || r.reason() != "scope.restricted" {
				t.Errorf("a restricted scope: %d %s", r.status, r.raw)
			}
		})
	}
}

func rulesPath(uid string) string { return "/api/dash/v1/alerting/rules/" + uid }

// TestAckSince (#792 §3.4): an ack or an unack of a run that is over is refused right after the lock,
// also when the run now under way is acknowledged already or when none is; nothing is written. A run
// that has lasted longer than the history is kept is acknowledged by its start. Without since: as before.
func TestAckSince(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("since"))
			first, now := base.Add(-time.Hour), base.Add(-10*time.Minute)
			long := e.floor(t).Add(-48 * time.Hour).Truncate(time.Millisecond)
			e.insertInstance(t, instanceRow{rule: id, hash: lh(1), labels: map[string]string{"job": "a"}, state: "firing", since: now})
			e.insertInstance(t, instanceRow{rule: id, hash: lh(2), labels: map[string]string{"job": "b"}, state: "resolved", since: now})
			e.insertInstance(t, instanceRow{rule: id, hash: lh(3), labels: map[string]string{"job": "c"}, state: "firing", since: long})
			a, b, l := e.instanceID(t, uid, "a"), e.instanceID(t, uid, "b"), e.instanceID(t, uid, "c")
			do := func(inst, verb, q string) resp { t.Helper(); return post(t, e.h, ackPath(uid, inst, verb)+q, nil) }
			moved := func(name string, r resp) {
				t.Helper()
				if r.status != http.StatusConflict || r.reason() != "alerts.ack.moved" {
					t.Errorf("%s: %d %s, want 409 alerts.ack.moved", name, r.status, r.raw)
				}
			}
			moved("the run before", do(a, "ack", "?since="+ms(first)))
			moved("its undo", do(a, "unack", "?since="+ms(first)))
			moved("none under way", do(b, "ack", "?since="+ms(first)))
			if got := e.ackRows(); got != "0 0 0 0" {
				t.Errorf("rows written by refusals: %s", got)
			}
			if r := do(a, "ack", "?since="+ms(now)); r.status != http.StatusOK || !slices.Contains(flagsOf(r.body), "acked") {
				t.Errorf("the run under way: %d %s", r.status, r.raw)
			}
			moved("the run before, the later one acknowledged", do(a, "ack", "?since="+ms(first)))
			moved("its undo", do(a, "unack", "?since="+ms(first)))
			if r := do(l, "ack", "?since="+ms(long)); r.status != http.StatusOK {
				t.Errorf("a run older than the history: %d %s", r.status, r.raw)
			}
			if r := do(a, "unack", ""); r.status != http.StatusOK || slices.Contains(flagsOf(r.body), "acked") {
				t.Errorf("without since: %d %s", r.status, r.raw)
			}
			if r := do(a, "ack", "?since=now"); r.status != http.StatusBadRequest || r.reason() != "alerts.query.since.invalid" {
				t.Errorf("a bad since: %d %s", r.status, r.raw)
			}
			if got := e.ackRows(); got != "3 3 3 3" {
				t.Errorf("rows %s, want three writes", got)
			}
		})
	}
}

// msg is one stored message about one instance.
type msg struct {
	at, starts time.Time
	as         string // sent_as
	outcome    string
	reason     string // of a decision row at its end ("" none)
	text       string // that row's error
	memberDrop bool   // a digest dropped another member first, a while before its end
	attempts   int
	unknown    bool   // a try whose outcome nobody knows
	class      string // a try that failed with this class, before the end
	held       bool   // its job waits for a paused rule
}

func (e *henv) send(t *testing.T, rule, cp uuid.UUID, hash [8]byte, m msg) {
	t.Helper()
	job, done := uuid.New(), m.at.Add(2*time.Second)
	if m.outcome == "" {
		m.outcome = "delivered"
	}
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind,
		route_id, reason, alerts, truncated, outcome, attempts, frozen_at, finished_at)
		SELECT bootstrap_org_id, 13, $1, $2, $3, 'hook', 'webhook', 'default', 'first', 1, 0, $4, $5, $1, $6 FROM install_state`, m.at, job, cp, m.outcome, m.attempts, done)
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
		SELECT bootstrap_org_id, 13, $1, $2, $3, $4, $5, $6, 'firing' FROM install_state`, m.at, job, rule, hash[:], m.starts, m.as)
	decision := func(at time.Time, reason, text string) {
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt, status, reason, error, job_id, fencing)
			SELECT bootstrap_org_id, 13, $1, gen_random_uuid(), '\\x00', 'default', '{}', 0, 'expired', $2, $3, $4, 1 FROM install_state`, at, reason, text, job)
	}
	if m.memberDrop {
		decision(m.at.Add(time.Second), "superseded", "superseded: receiver changed")
	}
	if m.reason != "" {
		decision(done, m.reason, m.text)
	}
	if m.unknown {
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt, status, error_class, job_id, fencing)
			SELECT bootstrap_org_id, 13, $1, gen_random_uuid(), '\x00', 'default', '{}', 1, 'unknown', 'lost', $2, 1 FROM install_state`, m.at.Add(time.Second), job)
	}
	if m.class != "" {
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_deliveries (org_id, rclass, at, id, group_key, route_id, route_path, attempt, status, error_class, job_id, fencing)
			SELECT bootstrap_org_id, 13, $1, gen_random_uuid(), '\x00', 'default', '{}', 1, 'retrying', $3, $2, 1 FROM install_state`, m.at.Add(time.Second), job, m.class)
	}
	if m.held {
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE notification_job_log SET outcome = 'retrying', finished_at = NULL WHERE job_id = $1", job)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, kind, contact_point_id, integration_uid, integration_idx, payload, status, attempt, max_attempts,
			  timeout_ms, due_at, expires_at, last_error, created_at, fencing)
			SELECT bootstrap_org_id, $1::uuid, sha256($2::text::bytea), 'notification', $3, 'hook', 0, '{}', 'pending', 0, 3, 5000, now() + interval '1 day', now() + interval '1 day', 'rule paused', $4, 1
			FROM install_state`, job, job.String(), cp, m.at)
	}
}

// messages is what the event's list of messages says, oldest first: minutes before base of the send
// and of its start.
func (e *henv) messages(t *testing.T, uid, inst string, at time.Time) (string, map[string]any) {
	t.Helper()
	path := rulesPath(uid) + "/notifications?limit=2&instance=" + inst + "&event=" + ms(at)
	var out []string
	var told map[string]any
	for p, i := path, 0; ; i++ {
		r := get(t, e.h, p)
		if r.status != http.StatusOK {
			t.Fatalf("messages: %d %s", r.status, r.raw)
		}
		// So that a client knows that it was answered for the event (code review r1 finding 11).
		if eventMs(r.body, "event") != at.UnixMilli() {
			t.Errorf("the page is for event %v, want %d", r.body["event"], at.UnixMilli())
		}
		if b, ok := r.body["toldBefore"].(map[string]any); ok {
			told = b
			if i > 0 {
				t.Error("toldBefore on a later page")
			}
		}
		for _, m := range r.items() {
			min := func(k string) int64 { return (base.UnixMilli() - eventMs(m, k)) / 60_000 }
			out = append(out, fmt.Sprintf("%d %v %d", min("at"), m["sentAs"], min("startsAt")))
		}
		if r.next() == "" {
			break
		}
		p = path + "&cursor=" + r.next()
	}
	slices.Reverse(out)
	return strings.Join(out, ", "), told
}

// TestEventMessages (#792 §3.4, review 1 finding 1, reviews 2 and 3): which messages belong to a run when
// a pause or damping makes one alert of several, and that a run nobody was told about lists none.
func TestEventMessages(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			cp := e.contactPoint(t, "pager", "Pager")
			ago := func(min int) time.Time { return base.Add(-time.Duration(min) * time.Minute) }
			type want struct {
				at   int
				says string
				told string // "<delivered> <starts> <cause> <event>"
			}
			for i, x := range []struct {
				name   string
				damped bool
				hist   func(b *histBuilder)
				msgs   []msg
				want   []want
			}{
				{"one run, told, repeated and resolved", false, func(b *histBuilder) { b.to(ago(100), core.StateFiring).to(ago(50), core.StateResolved) },
					[]msg{{at: ago(99), starts: ago(100), as: "firing"}, {at: ago(70), starts: ago(100), as: "firing"}, {at: ago(48), starts: ago(100), as: "resolved"}},
					[]want{{100, "99 firing 100, 70 firing 100, 48 resolved 100", ""}}},
				{"nobody was told about the second", false, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(95), core.StateResolved).to(ago(94), core.StateFiring).to(ago(92), core.StateResolved)
				},
					[]msg{{at: ago(99), starts: ago(100), as: "firing"}, {at: ago(90), starts: ago(100), as: "resolved"}},
					[]want{{100, "99 firing 100, 90 resolved 100", ""}, {94, "", ""}}},
				{"paused and resumed: the alert goes on", false, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(80), core.StatePaused).to(ago(60), core.StateFiring).to(ago(40), core.StateResolved)
				},
					[]msg{{at: ago(99), starts: ago(100), as: "firing"}, {at: ago(50), starts: ago(100), as: "firing"}, {at: ago(38), starts: ago(100), as: "resolved"}},
					[]want{{100, "99 firing 100, 50 firing 100, 38 resolved 100", ""}, {60, "50 firing 100, 38 resolved 100", ""}}},
				{"paused twice and not told again", false, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(90), core.StatePaused).to(ago(80), core.StateFiring).to(ago(70), core.StatePaused).to(ago(60), core.StateFiring)
				},
					[]msg{{at: ago(99), starts: ago(100), as: "firing"}}, []want{{60, "", "99 100 pause 100"}, {80, "", "99 100 pause 100"}}},
				{"resolved while paused: another alert", false, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(90), core.StatePaused).to(ago(80), core.StateNormal).to(ago(60), core.StateFiring)
				},
					[]msg{{at: ago(99), starts: ago(100), as: "firing"}}, []want{{60, "", ""}}},
				{"a message that was not delivered told nobody", false, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(90), core.StatePaused).to(ago(80), core.StateFiring)
				},
					[]msg{{at: ago(99), starts: ago(100), as: "firing", outcome: "failed", attempts: 3}}, []want{{80, "", ""}}},
				{"damped: one alert over two runs", true, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(95), core.StateNormal).to(ago(94), core.StateFiring).to(ago(60), core.StateResolved)
				},
					[]msg{{at: ago(98), starts: ago(99), as: "firing"}, {at: ago(58), starts: ago(99), as: "resolved"}},
					[]want{{100, "98 firing 99, 58 resolved 99", ""}, {94, "58 resolved 99", "98 99 damping 100"}}},
				{"damped: told that it was over, then a short run", true, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(95), core.StateNormal).to(ago(60), core.StateFiring).to(ago(59), core.StateNormal)
				},
					[]msg{{at: ago(98), starts: ago(99), as: "firing"}, {at: ago(93), starts: ago(99), as: "resolved"}},
					[]want{{100, "98 firing 99, 93 resolved 99", ""}, {60, "", ""}}},
				{"damped: that it was over reached nobody", true, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(95), core.StateNormal).to(ago(60), core.StateFiring)
				},
					[]msg{{at: ago(98), starts: ago(99), as: "firing"}, {at: ago(93), starts: ago(99), as: "resolved", outcome: "failed"}},
					[]want{{60, "", "98 99 damping 100"}}},
				{"damped: told of its own", true, func(b *histBuilder) {
					b.to(ago(100), core.StateFiring).to(ago(95), core.StateNormal).to(ago(94), core.StateFiring)
				},
					[]msg{{at: ago(98), starts: ago(99), as: "firing"}, {at: ago(90), starts: ago(93), as: "firing"}}, []want{{94, "90 firing 93", ""}}},
				{"damped: hours later it is another alert", true, func(b *histBuilder) {
					b.to(ago(600), core.StateFiring).to(ago(590), core.StateNormal).to(ago(94), core.StateFiring)
				},
					[]msg{{at: ago(598), starts: ago(599), as: "firing"}}, []want{{94, "", ""}}},
			} {
				s := spec(x.name)
				s.Damping = &x.damped
				id, uid := e.createRule(t, s)
				b := newHist(id, lh(uint64(i+1)), map[string]string{"job": "a"}, ago(700)) //nolint:gosec // small
				x.hist(b)
				e.write(t, b)
				for _, m := range x.msgs {
					e.send(t, id, cp, lh(uint64(i+1)), m) //nolint:gosec // small
				}
				inst := e.instOf(t, uid)
				for _, w := range x.want {
					got, told := e.messages(t, uid, inst, ago(w.at))
					says := ""
					if told != nil {
						m := func(k string) int64 { return (base.UnixMilli() - eventMs(told, k)) / 60_000 }
						says = fmt.Sprintf("%d %d %v %d", m("at"), m("startsAt"), told["cause"], m("event"))
					}
					// Delivered two seconds after it was made: the minute before.
					if w.told != "" {
						var d, st, ev int
						var cause string
						_, _ = fmt.Sscan(w.told, &d, &st, &cause, &ev)
						w.told = fmt.Sprintf("%d %d %s %d", d-1, st, cause, ev)
					}
					if got != w.says || says != w.told {
						t.Errorf("%s, the event at -%d min: %q told %q, want %q told %q", x.name, w.at, got, says, w.says, w.told)
					}
				}
			}
			r := get(t, e.h, rulesPath("x")+"/notifications?event="+ms(base))
			if r.status != http.StatusBadRequest || r.reason() != "alerts.query.instance.invalid" {
				t.Errorf("event without instance: %d %s", r.status, r.raw)
			}
		})
	}
}

// TestEventNotificationsMayHaveArrived (#840): a message that ended without a delivery may have arrived when a
// try of it timed out or lost its connection, whatever ended it; not when it was never sent, or every try got
// an answer or reached nobody.
func TestEventNotificationsMayHaveArrived(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			cp := e.contactPoint(t, "pager", "Pager")
			id, uid := e.createRule(t, spec("arrived"))
			start := base.Add(-time.Hour)
			e.write(t, newHist(id, lh(1), map[string]string{"job": "a"}, base.Add(-2*time.Hour)).to(start, core.StateFiring))
			replaced := msg{reason: "superseded", text: "superseded: newer notification", outcome: "expired"}
			type arrival struct {
				msg
				want bool
			}
			ms1 := []arrival{{replaced, false}, {msg{outcome: "failed", attempts: 3, class: "timeout"}, true}, {msg{outcome: "delivered", attempts: 2, class: "timeout"}, false}}
			for class, want := range map[string]bool{"timeout": true, "connection_reset": true, "canceled": true, "http_status": false, "dns": false,
				"connect_refused": false, "tls": false, "oauth2_token": false, "not_sent": false, "internal": false, "smtp_reply": false} {
				m := replaced
				m.attempts, m.class = 1, class
				ms1 = append(ms1, arrival{m, want})
			}
			for i, m := range ms1 {
				m.at, m.starts, m.as = start.Add(time.Duration(i+1)*time.Minute), start, "firing"
				e.send(t, id, cp, lh(1), m.msg)
			}
			items := get(t, e.h, rulesPath(uid)+"/notifications?instance="+e.instOf(t, uid)+"&event="+ms(start)).items()
			if len(items) != len(ms1) {
				t.Fatalf("%d messages, want %d", len(items), len(ms1))
			}
			slices.Reverse(items)
			for i, m := range ms1 {
				if got := items[i]["mayHaveArrived"] == true; got != m.want {
					t.Errorf("%s after a try with class %q: may have arrived %v, want %v", m.outcome, m.class, got, m.want)
				}
			}
		})
	}
}

// TestEventNotificationsSkipped (#792 §3.4, review 3 finding 3): why an expired message was never sent,
// from the worker's own decision at the job's end: a newer one, another receiver, or neither when it was
// only too old, also after a digest had dropped another member.
func TestEventNotificationsSkipped(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(base)
			cp := e.contactPoint(t, "pager", "Pager")
			id, uid := e.createRule(t, spec("skipped"))
			start := base.Add(-time.Hour)
			e.write(t, newHist(id, lh(1), map[string]string{"job": "a"}, base.Add(-2*time.Hour)).to(start, core.StateFiring))
			for i, m := range []msg{
				{reason: "superseded", text: "superseded: newer notification", outcome: "expired"},
				{reason: "superseded", text: "superseded: receiver changed", outcome: "expired"},
				{reason: "expired", text: "not sent before it expired", outcome: "expired"},
				{memberDrop: true, outcome: "expired", attempts: 4},
				{memberDrop: true},
				{reason: "rule paused", outcome: "expired"},
				{reason: "not sent within delivery lifetime", outcome: "expired", attempts: 1, unknown: true},
				{outcome: "failed", attempts: 2, unknown: true},
				{attempts: 2, unknown: true},
				{held: true},
			} {
				m.at, m.starts, m.as = start.Add(time.Duration(i+1)*time.Minute), start, "firing"
				e.send(t, id, cp, lh(1), m)
			}
			var got []string
			for _, m := range get(t, e.h, rulesPath(uid)+"/notifications?instance="+e.instOf(t, uid)+"&event="+ms(start)).items() {
				w := fmt.Sprintf("%v %v %v", m["outcome"], m["skipped"], m["attempts"])
				if m["mayHaveArrived"] == true {
					w += " may have arrived"
				}
				if m["waitsFor"] != nil {
					w += fmt.Sprintf(" waits for %v", m["waitsFor"])
				}
				got = append(got, w)
			}
			slices.Reverse(got)
			if s := strings.Join(got, ", "); s != "expired newer 0, expired receiverChanged 0, expired <nil> 0, expired <nil> 4, delivered <nil> 0, "+
				"expired rulePaused 0, expired <nil> 1 may have arrived, failed <nil> 2 may have arrived, delivered <nil> 2, retrying <nil> 0 waits for rulePaused" {
				t.Errorf("skipped: %s", s)
			}
		})
	}
}
