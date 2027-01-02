//go:build itest

package silenceapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// shop is an organisation with two rules: disk with two alerts that fire, one that is pending and one that is over, and checkout with one
// alert without data.
func shop(e *env) {
	e.rule("disk", nil)
	e.rule("checkout", labelled("team", "shop"))
	e.alert("disk", 1, "firing", "server", "db-1", "site", "ams")
	e.alert("disk", 2, "firing", "server", "db-2", "site", "lon")
	e.alert("disk", 3, "pending", "server", "web-1", "site", "ams")
	e.alert("disk", 4, "normal", "server", "web-2", "site", "ams")
	e.alert("checkout", 1, "nodata", "team", "shop")
}

// TestSilenceCRUD: make, read, list, change, end; what the answers say, and what the dispatcher then goes by.
func TestSilenceCRUD(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		alert := e.instances("disk", "server")["db-1"]
		scope := `{"alerts":[{"rule":"disk","instance":"` + alert + `"}]}`
		status, head, made := e.send(e.h, "POST", route, silence(scope, forHour))
		s := made.obj("silence")
		uid := s.str("uid")
		if status != 201 || len(uid) != 14 || head.Get("Location") != route+"/"+uid || head.Get("ETag") != `"1"` || s.str("etag") != "1" {
			t.Fatalf("made: %d %v %v", status, head, made)
		}
		w := s.obj("window")
		if s.str("state") != "active" || s.num("muting") != 1 || s.str("reason") != "disk swap" || !near(w.num("start"), 0) || !near(w.num("end"), time.Hour) ||
			s.num("last") != w.num("end") || s.obj("schedule").num("until") != w.num("end") || s.obj("schedule").num("from") != w.num("start") {
			t.Errorf("made: %v", s)
		}
		if b, _ := json.Marshal(s["scope"]); !strings.Contains(string(b), alert) {
			t.Errorf("the scope is %s, want the alert as it was sent, %s", b, alert)
		}
		ref := s.list("refs")
		if len(ref) != 1 || ref[0].str("kind") != "alert" || ref[0].str("title") != "disk" || ref[0].obj("labels").str("server") != "db-1" || ref[0].has("missing") {
			t.Errorf("refs: %v", ref)
		}
		if by := s.obj("createdBy"); by.str("kind") != "local" || by.str("name") != "Local user" || s.has("endedBy") {
			t.Errorf("made by %v", by)
		}
		if got := e.muting(); got != uid {
			t.Errorf("the dispatcher goes by %q", got)
		}
		if got := e.get(uid); got.str("uid") != uid || got.num("muting") != 1 {
			t.Errorf("read: %v", got)
		}
		e.refused("GET", route+"/nothing", "", 404, "not_found")
		e.refused("GET", route+"/No_Such", "", 404, "not_found")

		// The reason alone: no window is touched, and nobody is woken.
		body := `{"scope":` + scope + `,"schedule":{"from":` + fmt.Sprint(w.num("start")) + `,"until":` + fmt.Sprint(w.num("end")) + `},"reason":"disk swap, part 2"}`
		ch := e.put(uid, body, 200)
		if s := ch.obj("silence"); ch["changed"] != true || s.str("reason") != "disk swap, part 2" || s.str("etag") != "2" || s.obj("window").num("end") != w.num("end") || e.waking(uid) {
			t.Errorf("a new reason: %v, waking %v", ch, e.waking(uid))
		}
		if ch := e.put(uid, body, 200); ch["changed"] != false || ch.obj("silence").str("etag") != "2" {
			t.Errorf("the same again: %v", ch)
		}
		// Another scope, then another end: what was held back is looked at.
		body = strings.Replace(body, scope, `{"rules":["disk"]}`, 1)
		if ch := e.put(uid, body, 200); ch.obj("silence").num("muting") != 2 || !e.waking(uid) {
			t.Errorf("another scope: %v, waking %v", ch, e.waking(uid))
		}
		e.slept()
		end := w.num("end") - hour/2
		ch = e.put(uid, strings.Replace(body, fmt.Sprint(w.num("end")), fmt.Sprint(end), 1), 200)
		if got := ch.obj("silence").obj("window"); got.num("end") != end || got.num("start") != w.num("start") || !e.waking(uid) {
			t.Errorf("a shorter one: %v, waking %v", ch, e.waking(uid))
		}
		e.slept()
		// Ended.
		o := e.do("POST", route+"/"+uid+"/end", `{"which":"all"}`, 200)
		if o.str("state") != "ended" || o["changed"] != true || !near(o.num("last"), 0) || !e.waking(uid) || e.muting() != "" {
			t.Errorf("ended: %v, waking %v, muting %q", o, e.waking(uid), e.muting())
		}
		s = e.get(uid)
		if s.str("state") != "ended" || s.has("window") || s.num("muting") != 0 || !near(s.num("endedAt"), 0) || s.obj("endedBy").str("kind") != "local" {
			t.Errorf("after the end: %v", s)
		}
		// Made again from what is shown of it, though the alert is over and forgotten.
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM alert_instances WHERE rule_id = $1", e.ids["disk"])
		if s := e.add("again", scope, forHour); s.num("muting") != 0 || s.list("refs")[0].has("labels") || s.list("refs")[0].str("title") != "disk" {
			t.Errorf("made again: %v", s)
		}
		if o := e.do("POST", route+"/"+uid+"/end", `{"which":"all"}`, 200); o["changed"] != false || o.str("etag") != s.str("etag") {
			t.Errorf("ended twice: %v", o)
		}
		e.refused("PUT", route+"/"+uid, body, 409, "silence.ended", "If-Match", `"`+s.str("etag")+`"`)
		e.refused("POST", route+"/"+uid+"/extend", `{"minutes":5}`, 409, "silence.ended")
		e.refused("POST", route+"/nothing/end", `{"which":"all"}`, 404, "not_found")
	})
}

// TestSilenceList: the order, the states, the pages and the rule.
func TestSilenceList(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		now := time.Now().UnixMilli()
		once := func(from, until int64) string {
			return fmt.Sprintf(`{"from":%d,"until":%d}`, now+from*hour, now+until*hour)
		}
		e.add("active-4h", `{"rules":["disk"]}`, `{"minutes":240}`)
		e.add("active-1h", `{"conditions":[{"label":"team","op":"is","values":["shop"]}]}`, forHour)
		e.add("planned", `{"rules":["checkout"]}`, once(2, 3))
		for i := range 5 {
			uid := fmt.Sprintf("old-%d", i)
			e.add(uid, `{"rules":["disk"]}`, forHour)
			e.shift(uid, -time.Duration(i+2)*time.Hour)
		}
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO silences (org_id, id, uid, scope, schedule, reason, last_end, created_at, created_by_kind, updated_at, updated_by_kind)
			VALUES ($1, gen_random_uuid(), 'later-release', '{"galaxies":["m31"]}', '{"minutes":1}', 'unknown', now() + interval '9 hours', now(), 'local', now(), 'local')`, uuid.UUID(e.org))
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO silence_windows (org_id, silence_id, starts_at, ends_at) SELECT org_id, id, now() - interval '1 hour', last_end FROM silences WHERE uid = 'later-release'`)
		uids := func(o obj) string {
			var out []string
			for _, s := range o.list("items") {
				out = append(out, s.str("uid"))
			}
			return strings.Join(out, " ")
		}
		list := func(kv ...string) obj { t.Helper(); return e.do("GET", route+query(kv...), "", 200) }
		for _, c := range []struct{ kv, want string }{
			{"", "active-1h planned active-4h later-release"},
			{"state=active", "active-1h active-4h"},
			{"state=planned", "planned"},
			{"state=unreadable", "later-release"},
			{"state=ended", "old-0 old-1 old-2 old-3 old-4"},
			{"state=active,ended", "active-1h active-4h old-0 old-1 old-2 old-3 old-4"},
			{"rule=checkout", "active-1h planned"},
			{"rule=disk state=active,planned,ended", "active-4h old-0 old-1 old-2 old-3 old-4"},
		} {
			var kv []string
			for _, p := range strings.Fields(c.kv) {
				kv = append(kv, strings.SplitN(p, "=", 2)...)
			}
			if got := uids(list(kv...)); got != c.want {
				t.Errorf("%q: %q, want %q", c.kv, got, c.want)
			}
		}
		for _, s := range list("state", "active").list("items") {
			if want := map[string]int64{"active-1h": 1, "active-4h": 2}[s.str("uid")]; s.num("muting") != want {
				t.Errorf("%s mutes %d, want %d", s.str("uid"), s.num("muting"), want)
			}
		}
		if s := e.get("later-release"); s.str("state") != "unreadable" || s.num("muting") != 0 || s.has("scope") || s.str("reason") != "unknown" {
			t.Errorf("one that can't be read: %v", s)
		}
		// Page by page.
		var got []string
		kv := []string{"state", "active,planned,ended,unreadable", "limit", "3"}
		for range 9 {
			p := list(kv...)
			got = append(got, uids(p))
			if !p.has("nextCursor") {
				break
			}
			kv = append(kv[:4:4], "cursor", p.str("nextCursor"))
		}
		if s := strings.Join(got, " | "); s != "active-1h planned active-4h | later-release old-0 old-1 | old-2 old-3 old-4" {
			t.Errorf("the pages: %s", s)
		}
		for _, q := range []string{"?state=maintenance", "?limit=0", "?limit=201", "?cursor=x", "?rule=No_Such", "?state="} {
			if status, _, o := e.send(e.h, "GET", route+q, ""); status != 400 {
				t.Errorf("%s: %d %v", q, status, o)
			}
		}
		// Nobody can have seen what a change would replace; it can be ended all the same.
		e.refused("PUT", route+"/later-release", silence(`{"rules":["disk"]}`, forHour), 409, "silence.unreadable", "If-Match", `"1"`)
		e.refused("POST", route+"/later-release/extend", `{"minutes":5}`, 409, "silence.unreadable")
		if o := e.do("POST", route+"/later-release/end", `{"which":"all"}`, 200); o.str("state") != "ended" {
			t.Errorf("the end of one that can't be read: %v", o)
		}
		e.add("next", `{"rules":["disk"]}`, forHour)
	})
}

// TestSilenceValidation: each code of the API, with the place of the fault.
func TestSilenceValidation(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		ms := func(d time.Duration) string { return fmt.Sprint(time.Now().Add(d).UnixMilli()) }
		const day = 24 * time.Hour
		repeat := func(more string) string {
			m := map[string]any{"zone": "Europe/London", "unit": "day", "every": 1, "start": "01:00", "end": "03:00", "endDay": 0,
				"firstDay": time.Now().Format(time.DateOnly), "lastDay": time.Now().Add(20 * day).Format(time.DateOnly)}
			if err := json.Unmarshal([]byte(more), &m); err != nil {
				t.Fatal(err)
			}
			b, _ := json.Marshal(m)
			return `{"repeat":` + string(b) + `}`
		}
		const disk = `{"rules":["disk"]}`
		e.do("POST", route, silence(disk, repeat(`{}`), `"uid":"nightly"`), 201)
		for _, c := range []struct {
			name, body string
			status     int
			want       string
		}{
			{"not JSON", `[`, 400, "silence.schema.invalid"},
			{"an unknown member", silence(disk, forHour, `"who":"me"`), 400, "silence.schema.invalid /who"},
			{"a member twice", silence(disk, forHour, `"reason":"again"`), 400, "silence.schema.invalid /reason"},
			{"an unknown part", silence(`{"rule":["disk"]}`, forHour), 400, "silence.schema.invalid /scope/rule"},
			{"a null part", silence(`{"rules":["disk"],"folders":null}`, forHour), 400, "silence.schema.invalid"},
			{"two schedules", silence(disk, `{"minutes":5,"until":1}`), 400, "silence.schema.invalid /schedule"},
			{"everything and more", silence(`{"everything":true,"rules":["disk"]}`, forHour), 400, "silence.schema.invalid /scope/rules"},
			{"a bad uid", silence(disk, forHour, `"uid":"No Such"`), 400, "silence.schema.invalid /uid"},
			{"a uid that is a route", silence(disk, forHour, `"uid":"labels"`), 400, "silence.schema.invalid /uid"},
			{"no scope", `{"schedule":{"minutes":5},"reason":"disk swap"}`, 422, "silence.scope.empty /scope"},
			{"an empty scope", silence(`{}`, forHour), 422, "silence.scope.empty /scope"},
			{"an empty part", silence(`{"rules":[]}`, forHour), 422, "silence.scope.empty /scope/rules"},
			{"everything: false", silence(`{"everything":false}`, forHour), 422, "silence.scope.empty /scope"},
			{"no reason", `{"scope":{"rules":["disk"]},"schedule":{"minutes":5}}`, 422, "silence.reason /reason"},
			{"a short reason", `{"scope":{"rules":["disk"]},"schedule":{"minutes":5},"reason":" x  "}`, 422, "silence.reason /reason"},
			{"a long reason", `{"scope":{"rules":["disk"]},"schedule":{"minutes":5},"reason":"` + strings.Repeat("é", 501) + `"}`, 422, "silence.reason /reason"},
			{"no schedule", `{"scope":{"rules":["disk"]},"reason":"disk swap"}`, 422, "silence.end.missing /schedule"},
			{"no end", silence(disk, `{"from":1}`), 422, "silence.end.missing /schedule"},
			{"31 days", silence(disk, `{"minutes":44640}`), 422, "silence.too_long /schedule/minutes"},
			{"31 days, from and until", silence(disk, `{"until":`+ms(31*day)+`}`), 422, "silence.too_long /schedule"},
			{"in two years", silence(disk, `{"from":`+ms(700*day)+`,"until":`+ms(701*day)+`}`), 422, "silence.too_far /schedule/from"},
			{"repeats for two years", silence(disk, repeat(`{"lastDay":"`+time.Now().Add(700*day).Format(time.DateOnly)+`"}`)), 422, "silence.too_far /schedule/repeat/lastDay"},
			{"equal times", silence(disk, repeat(`{"end":"01:00"}`)), 422, "silence.times_equal /schedule/repeat/end"},
			{"no such zone", silence(disk, repeat(`{"zone":"Europe/Atlantis"}`)), 422, "silence.zone /schedule/repeat/zone"},
			{"over already", silence(disk, `{"from":1,"until":2}`), 422, "silence.no_window /schedule"},
			{"no such rule", silence(`{"rules":["disk","dusk"]}`, forHour), 422, "silence.unknown /scope/rules/1"},
			{"no such folder", silence(`{"folders":["f"]}`, forHour), 422, "silence.unknown /scope/folders/0"},
			{"no such board", silence(`{"boards":["b"]}`, forHour), 422, "silence.unknown /scope/boards/0"},
			{"no such alert", silence(`{"alerts":[{"rule":"disk","instance":"`+strings.Repeat("0", 32)+`"}]}`, forHour), 422, "silence.unknown /scope/alerts/0/instance"},
			{"an alert by its hash", silence(`{"alerts":[{"rule":"disk","instance":"0000000000000001"}]}`, forHour), 422, "silence.unknown /scope/alerts/0/instance"},
			{"an alert of no rule", silence(`{"alerts":[{"rule":"dusk","instance":"`+strings.Repeat("0", 32)+`"}]}`, forHour), 422, "silence.unknown /scope/alerts/0/rule"},
			{"a masked label", silence(`{"conditions":[{"label":"password","op":"is","values":["x"]}]}`, forHour), 422, "silence.label.masked /scope/conditions/0/label"},
			{"a uid that is taken", silence(disk, forHour, `"uid":"nightly"`), 409, "silence.uid.taken"},
			{"everything, unconfirmed", silence(`{"everything":true}`, forHour), 409, "silence.confirm"},
		} {
			before := e.n("SELECT count(*) FROM silences") + e.n("SELECT count(*) FROM audit_events")
			e.refused("POST", route, c.body, c.status, c.want)
			if n := e.n("SELECT count(*) FROM silences") + e.n("SELECT count(*) FROM audit_events"); n != before {
				t.Errorf("%s: something was written", c.name)
			}
			if c.status == 409 || c.want == "silence.reason /reason" || c.name == "no schedule" {
				continue // a preview needs no reason, no schedule and no confirmation, and may name a silence that is there
			}
			e.refused("POST", route+"/preview", c.body, c.status, c.want)
		}
		e.refused("POST", route+"/nightly/extend", `{"minutes":5}`, 409, "silence.repeats")
		e.refused("POST", route+"/nightly/extend", `{"minutes":0}`, 400, "silence.schema.invalid /minutes")
		e.refused("POST", route+"/nightly/extend", `{}`, 400, "silence.schema.invalid /minutes")
		e.refused("POST", route+"/nightly/end", `{"which":"now"}`, 400, "silence.schema.invalid /which")
		e.refused("POST", route+"/nightly/end", ``, 400, "silence.schema.invalid")
		e.refused("PUT", route+"/nightly", silence(disk, forHour, `"uid":"another"`), 400, "silence.schema.invalid /uid", "If-Match", `"1"`)

		// 500 are the most that aren't over; one that is over makes room.
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO silences (org_id, id, uid, scope, schedule, reason, last_end, created_at, created_by_kind, updated_at, updated_by_kind)
			SELECT $1, gen_random_uuid(), 'n-' || n, '{"rules":["disk"]}', '{"minutes":1}', 'many', now() + interval '1 day', now(), 'local', now(), 'local' FROM generate_series(1, 499) n`, uuid.UUID(e.org))
		e.refused("POST", route, silence(disk, forHour), 422, "silence.limit")
		e.do("POST", route+"/n-7/end", `{"which":"all"}`, 200)
		e.do("POST", route, silence(disk, forHour), 201)
	})
}

// TestSilenceRoles: who may read, make, change and end, with sign-in's roles; anybody who may may end what another made.
func TestSilenceRoles(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		body := silence(`{"rules":["disk"]}`, forHour, `"uid":"work"`)
		e.as("Vic Marsh", core.RoleViewer)
		for _, r := range [][3]string{{"POST", route, body}, {"POST", route + "/preview", body}, {"PUT", route + "/work", body}, {"POST", route + "/work/end", `{"which":"all"}`},
			{"POST", route + "/work/extend", `{"minutes":5}`}} {
			o := e.refused(r[0], r[1], r[2], 403, "alert.silence")
			if got := o.obj("error").obj("hint").obj("request_access").str("role"); got != "responder" {
				t.Errorf("%s %s names %q, want the role responder", r[0], r[1], got)
			}
		}
		rae := e.as("Rae Stone", core.RoleResponder)
		s := e.do("POST", route, body, 201).obj("silence")
		if by := s.obj("createdBy"); by.str("kind") != "user" || by.str("id") != rae.String() || by.str("name") != "Rae Stone" {
			t.Errorf("made by %v", by)
		}
		e.refused("POST", route, silence(`{"everything":true}`, forHour), 409, "silence.confirm")
		e.do("POST", route, silence(`{"everything":true}`, forHour, `"uid":"all"`, `"confirmRules":2`), 201)
		e.as("Vic Marsh", core.RoleViewer)
		if got := len(e.do("GET", route, "", 200).list("items")); got != 2 {
			t.Errorf("a viewer sees %d silences, want 2", got)
		}
		e.do("GET", route+"/labels", "", 200)
		sam := e.as("Sam Reed", core.RoleResponder)
		e.do("POST", route+"/work/extend", `{"minutes":5}`, 200)
		e.do("POST", route+"/work/end", `{"which":"all"}`, 200)
		s = e.get("work")
		if s.obj("createdBy").str("name") != "Rae Stone" || s.obj("endedBy").str("id") != sam.String() || s.obj("endedBy").str("name") != "Sam Reed" {
			t.Errorf("ended by another: %v", s)
		}
	})
}

// TestSilenceAudit: one event for each change, with who, the scope, the times and the count; none for a refusal or for nothing changed.
func TestSilenceAudit(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		who := e.as("Rae Stone", core.RoleResponder)
		body := silence(`{"rules":["disk"]}`, `{"until":`+fmt.Sprint(time.Now().UnixMilli()+2*hour)+`}`)
		s := e.do("POST", route, strings.Replace(body, "{", `{"uid":"work",`, 1), 201).obj("silence")
		e.put("work", body, 200)
		e.put("work", strings.Replace(body, "disk swap", "a new disk", 1), 200)
		e.do("POST", route+"/work/extend", `{"minutes":30}`, 200)
		e.do("POST", route+"/work/end", `{"which":"all"}`, 200)
		e.do("POST", route+"/work/end", `{"which":"all"}`, 200)
		rows := storetest.QueryRows(t, e.tdb.SuperURL, `SELECT action, actor_id::text, diff::text FROM audit_events WHERE resource_kind = 'silence' AND resource_id = 'work' ORDER BY at, id`)
		var got []string
		for _, r := range rows {
			var d obj
			if err := json.Unmarshal([]byte(r[2]), &d); err != nil || r[1] != who.String() {
				t.Fatalf("%v: %v", r, err)
			}
			got = append(got, r[0])
			if d.obj("scope").strs("rules") != "disk" || d.obj("covered").num("alerts") != 2 || d.obj("covered").num("rules") != 1 || d.num("until") == 0 {
				t.Errorf("%s says %s", r[0], r[2])
			}
			if want := s.obj("window").num("end") + hour/2; r[0] == "silence.extend" && d.num("until") != want {
				t.Errorf("extended until %d, want %d", d.num("until"), want)
			}
			if r[0] == "silence.update" && d.str("reason") != "a new disk" {
				t.Errorf("changed to %s", r[2])
			}
		}
		if s := strings.Join(got, " "); s != "silence.create silence.update silence.extend silence.end" {
			t.Errorf("the audit has %s", s)
		}
	})
}

// TestSilenceETag: a change needs the version that it is based on; an extension and an end only when it is given.
func TestSilenceETag(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		body := silence(`{"rules":["disk"]}`, forHour)
		e.add("work", `{"rules":["disk"]}`, forHour)
		if status, _, _ := e.send(e.h, "PUT", route+"/work", body); status != 428 {
			t.Errorf("without If-Match: %d, want 428", status)
		}
		for _, tag := range []string{"1", `W/"1"`, "*"} {
			if status, _, _ := e.send(e.h, "PUT", route+"/work", body, "If-Match", tag); status != 400 {
				t.Errorf("If-Match %s: %d, want 400", tag, status)
			}
		}
		e.put("work", body, 200)
		o := e.refused("PUT", route+"/work", body, 409, "stale", "If-Match", `"1"`)
		if cur := o.obj("current"); cur.str("etag") != "2" || cur.str("uid") != "work" {
			t.Errorf("the present one is %v", cur)
		}
		e.refused("POST", route+"/work/extend", `{"minutes":5}`, 409, "stale", "If-Match", `"1"`)
		e.refused("POST", route+"/work/end", `{"which":"all"}`, 409, "stale", "If-Match", `"1"`)
		e.do("POST", route+"/work/extend", `{"minutes":5}`, 200, "If-Match", `"2"`)
		e.do("POST", route+"/work/end", `{"which":"all"}`, 200, "If-Match", `"3"`)
	})
}

// TestSilenceUIDRetry: the same request again makes no second silence, also while the first is under way.
func TestSilenceUIDRetry(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		body := silence(`{"rules":["disk"]}`, forHour, `"uid":"deploy-42"`)
		type answer struct {
			status int
			reason string
		}
		got := make(chan answer, 4)
		for range 4 {
			go func() {
				status, _, o := e.send(e.h, "POST", route, body)
				got <- answer{status, o.reason()}
			}()
		}
		made := 0
		for range 4 {
			switch a := <-got; {
			case a.status == 201:
				made++
			case a.status != 409 || a.reason != "silence.uid.taken":
				t.Errorf("%d %s", a.status, a.reason)
			}
		}
		if n := e.n("SELECT count(*) FROM silences"); made != 1 || n != 1 {
			t.Errorf("%d were made, %d are there, want 1", made, n)
		}
	})
}

// TestSilenceBroad: what is broad needs the count, the one of now.
func TestSilenceBroad(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		uids := func(n int) string {
			var out []string
			for i := range n {
				out = append(out, fmt.Sprintf(`"r-%02d"`, i))
			}
			return `{"rules":[` + strings.Join(out, ",") + `]}`
		}
		rules := 0
		grow := func(n int, mod func(*rulespec.Rule)) {
			for ; rules < n; rules++ {
				e.rule(fmt.Sprintf("r-%02d", rules), mod)
			}
		}
		broad := func(what, scope string, want int64) {
			t.Helper()
			p := e.preview(scope)
			if strings.Contains(p.strs("warnings"), "broad") != (want > 0) || p.num("confirmRules") != p.obj("covers").num("rules") || (want > 0 && p.num("confirmRules") != want) {
				t.Errorf("%s: %v, want %d rules to confirm", what, p, want)
			}
			if want == 0 {
				e.do("POST", route, silence(scope, forHour), 201)
				return
			}
			o := e.refused("POST", route, silence(scope, forHour), 409, "silence.confirm")
			if h := o.obj("error").obj("hint"); h.num("confirmRules") != want || !h.has("alerts") {
				t.Errorf("%s: the refusal says %v", what, h)
			}
			e.refused("POST", route, silence(scope, forHour, fmt.Sprintf(`"confirmRules":%d`, want-1)), 409, "silence.confirm")
			e.do("POST", route, silence(scope, forHour, fmt.Sprintf(`"confirmRules":%d`, want)), 201)
		}
		// Each sets the label team, so that a condition on it can be judged of a rule without an alert.
		grow(2, labelled("team", "ops"))
		broad("2 of 2", uids(2), 0)
		grow(20, labelled("team", "ops"))
		broad("9 of 20", uids(9), 0)
		broad("10 of 20", uids(10), 10)
		broad("everything", `{"everything":true}`, 20)
		grow(60, labelled("team", "shop"))
		broad("24 of 60", uids(24), 0)
		broad("25 of 60", uids(25), 25)
		broad("the root folder", `{"folders":["root"]}`, 60)
		// By a label that the rules set themselves, though nothing fires.
		broad("a team's rules", `{"conditions":[{"label":"team","op":"is","values":["shop"]}]}`, 40)
		// Paused rules aren't enabled, but they are covered.
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = true WHERE uid >= 'r-20'")
		broad("9 of 20 that aren't paused", uids(9), 0)
		broad("10 of 20 that aren't paused", uids(10), 10)
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET paused = false")
		// By what fires now.
		for i := range int64(49) {
			e.alert("r-00", i, []string{"firing", "nodata", "error"}[i%3], "host", fmt.Sprint("h", i))
		}
		e.alert("r-00", 100, "pending", "host", "p")
		broad("49 alerts", uids(1), 0)
		e.alert("r-00", 101, "firing", "host", "q")
		broad("50 alerts", uids(1), 1)
		// More than the preview showed, in between.
		e.rule("r-late", labelled("team", "shop"))
		team := `{"conditions":[{"label":"team","op":"is","values":["shop"]}]}`
		e.refused("POST", route, silence(team, forHour, `"confirmRules":40`), 409, "silence.confirm")
		// A count that is sent holds for a small one too.
		e.refused("POST", route, silence(uids(5), forHour, `"confirmRules":4`), 409, "silence.confirm")
		// A change asks again, but not one of the reason alone.
		e.add("wide", team, forHour, `"confirmRules":41`)
		s := e.get("wide")
		sched, _ := json.Marshal(s["schedule"])
		e.put("wide", strings.Replace(silence(team, string(sched)), "disk swap", "another reason", 1), 200)
		e.refused("PUT", route+"/wide", silence(`{"folders":["root"]}`, string(sched)), 409, "silence.confirm", "If-Match", `"2"`)
		e.do("PUT", route+"/wide", silence(`{"folders":["root"]}`, string(sched), `"confirmRules":61`), 200, "If-Match", `"2"`)
	})
}

// TestSilencePreview: the counts, the alerts, the windows and the warnings; nothing is written.
func TestSilencePreview(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		e.rule("quiet", func(r *rulespec.Rule) { no := false; r.Notify = &no })
		e.alert("quiet", 1, "firing", "server", "db-1")
		e.preview(`{"rules":["disk"]}`) // the first request makes the key of the alerts' ids
		before := e.n("SELECT count(*) FROM audit_events")
		for _, c := range []struct{ scope, want, warn string }{
			{`{"rules":["disk"]}`, "2 alerts of 1 rules: 2 firing, 1 pending, 0 nodata, 0 error", ""},
			{`{"rules":["disk","checkout"]}`, "3 alerts of 2 rules: 2 firing, 1 pending, 1 nodata, 0 error", "broad"},
			{`{"conditions":[{"label":"server","op":"startsWith","values":["db-"]}]}`, "2 alerts of 2 rules: 2 firing, 0 pending, 0 nodata, 0 error", "ruleLevelNotCovered broad"},
			{`{"conditions":[{"label":"server","op":"isNot","values":["db-1"]}]}`, "1 alerts of 1 rules: 1 firing, 1 pending, 0 nodata, 0 error", "ruleLevelNotCovered"},
			{`{"conditions":[{"label":"server","op":"is","values":["web-2"]}]}`, "0 alerts of 1 rules: 0 firing, 0 pending, 0 nodata, 0 error", "nothingNow ruleLevelNotCovered"},
			{`{"conditions":[{"label":"team","op":"is","values":["shop"]}]}`, "1 alerts of 1 rules: 0 firing, 0 pending, 1 nodata, 0 error", ""},
			{`{"conditions":[{"label":"pulsus_state","op":"is","values":["nodata"]}],"rules":["disk","checkout"]}`, "1 alerts of 2 rules: 0 firing, 0 pending, 1 nodata, 0 error", "broad"},
			{`{"conditions":[{"label":"severity","op":"is","values":["SEV1"]}]}`, "0 alerts of 0 rules: 0 firing, 0 pending, 0 nodata, 0 error", "nothingNow"},
		} {
			p := e.preview(c.scope)
			if got := covers(p); got != c.want || p.strs("warnings") != c.warn {
				t.Errorf("%s: %s, warnings %q; want %s, %q", c.scope, got, p.strs("warnings"), c.want, c.warn)
			}
			if n := p.obj("covers"); int64(len(p.list("items"))) != n.num("alerts")+n.num("pending") {
				t.Errorf("%s: %d alerts are shown", c.scope, len(p.list("items")))
			}
		}
		// Firing first, each as the list of alerts has it.
		it := e.preview(`{"rules":["disk","checkout"]}`).list("items")
		var states []string
		for _, i := range it {
			states = append(states, i.str("state"))
		}
		if strings.Join(states, " ") != "firing firing nodata pending" || it[0].str("ruleTitle") != "disk" || len(it[0].str("instance")) != 32 || it[0].obj("labels").str("site") == "" {
			t.Errorf("the alerts: %v", it)
		}
		// No more than 100 are shown; the counts are exact.
		for i := range int64(150) {
			e.alert("disk", 100+i, "firing", "server", fmt.Sprint("n-", i))
		}
		if p := e.preview(`{"rules":["disk"]}`); p.obj("covers").num("alerts") != 152 || len(p.list("items")) != 100 {
			t.Errorf("of many: %s, %d shown", covers(p), len(p.list("items")))
		}
		// Five windows of a repeat; none without a schedule.
		tomorrow := time.Now().UTC().Add(24 * time.Hour)
		p := e.do("POST", route+"/preview", silence(`{"rules":["disk"]}`, fmt.Sprintf(`{"repeat":{"zone":"UTC","unit":"day","every":1,"start":"01:00","end":"03:00","endDay":0,"firstDay":"%s","lastDay":"%s"}}`,
			tomorrow.Format(time.DateOnly), tomorrow.AddDate(0, 0, 9).Format(time.DateOnly))), 200)
		w := p.list("windows")
		first := time.Date(tomorrow.Year(), tomorrow.Month(), tomorrow.Day(), 1, 0, 0, 0, time.UTC).UnixMilli()
		if len(w) != 5 || w[0].num("start") != first || w[4].num("end") != first+4*24*hour+2*hour {
			t.Errorf("windows: %v, want five from %d", w, first)
		}
		if p := e.do("POST", route+"/preview", `{"scope":{"rules":["disk"]}}`, 200); len(p.list("windows")) != 0 || p.obj("covers").num("alerts") != 152 {
			t.Errorf("without a schedule: %v", p.list("windows"))
		}
		if n := e.n("SELECT count(*) FROM silences") + e.n("SELECT count(*) FROM audit_events") - before; n != 0 {
			t.Errorf("a preview wrote %d rows", n)
		}
		// Another silence covers some of them already; the one that is being changed isn't another.
		e.add("other", `{"rules":["disk"]}`, forHour, `"confirmRules":1`)
		if p := e.preview(`{"rules":["disk"]}`); !strings.Contains(p.strs("warnings"), "overlaps") {
			t.Errorf("warnings: %s, want overlaps", p.strs("warnings"))
		}
		p = e.do("POST", route+"/preview", silence(`{"rules":["disk"]}`, `{"minutes":30}`, `"uid":"other"`), 200)
		if strings.Contains(p.strs("warnings"), "overlaps") || p.list("windows")[0].num("start") != e.get("other").obj("window").num("start") {
			t.Errorf("a preview of a change: %v", p)
		}
	})
}

// TestSilencePreviewOnTheirWay: messages that are decided still arrive, so the preview and the save count them, those in a digest too.
func TestSilencePreviewOnTheirWay(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		key := func(rule string, n int64) string {
			return strings.ReplaceAll(e.ids[rule].String(), "-", "") + fmt.Sprintf("%016x", n)
		}
		job := func(payload string, done bool) uuid.UUID {
			id := uuid.New()
			state, at := "pending", "NULL"
			if done {
				state, at = "delivered", "now()"
			}
			storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO delivery_jobs (org_id, id, idem_key, contact_point_id, integration_uid, integration_idx, kind, due_at, max_attempts, timeout_ms, expires_at,
				status, done_at, fencing, payload) VALUES ($1, $2, sha256($3::text::bytea), gen_random_uuid(), 'hook', 0, 'notification', now(), 5, 1000, now() + interval '1 day', $4, `+at+`, 1, $5::jsonb)`,
				uuid.UUID(e.org), id, id.String(), state, payload)
			return id
		}
		one := func(keys ...string) string {
			var as []string
			for _, k := range keys {
				as = append(as, `{"status":"firing","key":"`+k+`"}`)
			}
			return `{"v":1,"alerts":[` + strings.Join(as, ",") + `]}`
		}
		job(one(key("disk", 1), key("disk", 2)), false)
		job(one(key("disk", 1)), true)
		job(one(key("checkout", 1)), false)
		job(`{"v":1,"alerts":null,"digest":{"members":[`+one(key("disk", 1))+`,`+one(key("disk", 2))+`]}}`, false)
		open, digest := job(`{"v":1,"alerts":null}`, false), uuid.New()
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notify_digests (org_id, id, job_id, contact_point_id, integration_uid, integration_idx, integration_kind, cause, opened_at, due_at, members, fencing)
			VALUES ($1, $2, $3, gen_random_uuid(), 'hook', 0, 'webhook', 'rate_limit', now(), now(), 1, 1)`, uuid.UUID(e.org), digest, open)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notify_digest_members (org_id, digest_id, seq, idem_key, payload, coalesced_at) VALUES ($1, $2, 1, sha256('m'), $3::jsonb, now())`,
			uuid.UUID(e.org), digest, one(key("disk", 2)))
		for scope, want := range map[string]int64{`{"rules":["disk"]}`: 3, `{"rules":["checkout"]}`: 1, `{"conditions":[{"label":"server","op":"is","values":["db-1"]}]}`: 2} {
			if got := e.preview(scope).num("onTheirWay"); got != want {
				t.Errorf("%s: %d messages on their way, want %d", scope, got, want)
			}
			if got := e.do("POST", route, silence(scope, forHour), 201).num("onTheirWay"); got != want {
				t.Errorf("%s: the save says %d, want %d", scope, got, want)
			}
		}
		later := fmt.Sprintf(`{"from":%d,"until":%d}`, time.Now().UnixMilli()+hour, time.Now().UnixMilli()+2*hour)
		if got := e.do("POST", route, silence(`{"rules":["disk"]}`, later), 201).num("onTheirWay"); got != 0 {
			t.Errorf("a planned one: %d, want 0", got)
		}
	})
}

// TestSilenceMasked: a label with a value that masking changes can't be used in a condition and isn't offered; such an alert is silenced
// by naming it, and its labels are shown masked.
func TestSilenceMasked(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		e.rule("login", nil)
		e.rule("other", nil)
		e.alert("login", 1, "firing", "owner", "sam@example.org", "zone", "a", "token", "abc")
		e.alert("login", 2, "firing", "owner", "nobody", "zone", "b")
		// Of an alert that is over now, too: the rules that a silence covers are counted by it.
		e.alert("other", 1, "normal", "mail", "kim@example.org")
		e.alert("other", 2, "firing", "mail", "none")
		for _, l := range []string{"owner", "token", "mail"} {
			e.refused("POST", route+"/preview", silence(`{"conditions":[{"label":"`+l+`","op":"is","values":["none"]}]}`, forHour), 422, "silence.label.masked /scope/conditions/0/label")
			e.refused("GET", route+"/labels"+query("name", l), "", 422, "silence.label.masked /name")
		}
		var names []string
		for _, l := range e.do("GET", route+"/labels", "", 200).list("items") {
			names = append(names, l.str("value"))
		}
		if got := strings.Join(names, " "); strings.Contains(got, "owner") || strings.Contains(got, "token") || strings.Contains(got, "mail") || !strings.Contains(got, "zone") {
			t.Errorf("the names offered are %s", got)
		}
		id := e.instances("login", "zone")["a"]
		s := e.add("one", `{"alerts":[{"rule":"login","instance":"`+id+`"}]}`, forHour)
		if l := s.list("refs")[0].obj("labels"); l.str("owner") != "[redacted-email]" || l.str("token") != "[redacted]" {
			t.Errorf("the alert is shown with %v", l)
		}
		// The policy masks a value of a stored condition later: it is shown masked, and what is sent back keeps it.
		e.add("zone", `{"conditions":[{"label":"zone","op":"is","values":["b"]}]}`, forHour)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind) VALUES ($1, 1, 1, '{"schemaVersion":1,"protectedKeys":["zone"]}', now(), 'local')`, uuid.UUID(e.org))
		s = e.get("zone")
		if got := s.obj("scope").list("conditions")[0].strs("values"); got != "[redacted]" || s.num("muting") != 1 {
			t.Errorf("a condition that is masked now: %v", s)
		}
		scope, _ := json.Marshal(s["scope"])
		sched, _ := json.Marshal(s["schedule"])
		if s := e.put("zone", strings.Replace(silence(string(scope), string(sched)), "disk swap", "still the disk", 1), 200).obj("silence"); s.num("muting") != 1 {
			t.Errorf("a new reason changed what it matches: %v", s)
		}
	})
}

// TestSilenceMaskedPrefix: no question tells, letter by letter, what a mask hides.
func TestSilenceMaskedPrefix(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		e.rule("login", nil)
		e.alert("login", 1, "firing", "owner", "sam@example.org")
		var answers []string
		for _, v := range []string{"s", "sa", "x", "sam@example.org"} {
			for _, op := range []string{"startsWith", "is", "isNot"} {
				_, _, o := e.send(e.h, "POST", route+"/preview", silence(`{"conditions":[{"label":"owner","op":"`+op+`","values":["`+v+`"]}]}`, forHour))
				b, _ := json.Marshal(o)
				answers = append(answers, string(b))
			}
			_, _, o := e.send(e.h, "GET", route+"/labels"+query("name", "owner", "q", v), "")
			if o.has("items") {
				t.Errorf("values of a masked label: %v", o)
			}
		}
		for _, a := range answers {
			if a != answers[0] || !strings.Contains(a, "silence.label.masked") {
				t.Errorf("the answers differ: %s and %s", a, answers[0])
			}
		}
	})
}

// TestSilenceLabels: the names and the values of the alerts of now, with how many alerts have them.
func TestSilenceLabels(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		show := func(o obj) string {
			var out []string
			for _, i := range o.list("items") {
				out = append(out, fmt.Sprintf("%s:%d", i.str("value"), i.num("alerts")))
			}
			return strings.Join(out, " ")
		}
		if got := show(e.do("GET", route+"/labels", "", 200)); got != "alertname:4 pulsus_state:4 severity:4 server:3 site:3 team:1" {
			t.Errorf("names: %s", got)
		}
		if got := show(e.do("GET", route+"/labels"+query("q", "S"), "", 200)); got != "pulsus_state:4 severity:4 server:3 site:3" {
			t.Errorf("names with an s: %s", got)
		}
		if got := show(e.do("GET", route+"/labels"+query("name", "site"), "", 200)); got != "ams:2 lon:1" {
			t.Errorf("values: %s", got)
		}
		if got := show(e.do("GET", route+"/labels"+query("name", "server", "q", "DB"), "", 200)); got != "db-1:1 db-2:1" {
			t.Errorf("values with db: %s", got)
		}
		if got := show(e.do("GET", route+"/labels"+query("name", "nothing"), "", 200)); got != "" {
			t.Errorf("values of no label: %s", got)
		}
		for i := range int64(250) {
			e.alert("disk", 100+i, "firing", "server", fmt.Sprintf("n-%03d", i))
		}
		if o := e.do("GET", route+"/labels"+query("name", "server"), "", 200); len(o.list("items")) != 200 || o["truncated"] != true {
			t.Errorf("of many: %d, %v", len(o.list("items")), o["truncated"])
		}
	})
}

// TestSilenceEndWindowOrAll: the window in progress or all of it. What a person ended stays ended, whatever is changed later.
func TestSilenceEndWindowOrAll(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		now := time.Now().UTC()
		// A day long but for an hour, from an hour ago: it ends on the next day, unless it began in the first hour of this one.
		start, end, endDay := now.Add(-time.Hour).Format("15:04"), now.Add(-2*time.Hour).Format("15:04"), 1
		if end > start {
			endDay = 0
		}
		daily := fmt.Sprintf(`{"repeat":{"zone":"UTC","unit":"day","every":1,"start":"%s","end":"%s","endDay":%d,"firstDay":"%s","lastDay":"%s"}}`,
			start, end, endDay, now.Add(-time.Hour).Format(time.DateOnly), now.AddDate(0, 0, 9).Format(time.DateOnly))
		s := e.add("nightly", `{"rules":["disk"]}`, daily)
		if s.str("state") != "active" {
			t.Fatalf("it is %v", s)
		}
		planned := s.obj("window").num("end")
		o := e.do("POST", route+"/nightly/end", `{"which":"window"}`, 200)
		if o.str("state") != "planned" || o.obj("window").num("start") <= planned || o["changed"] != true || !e.waking("nightly") || e.muting() != "" {
			t.Errorf("the window ended: %v, waking %v, muting %q", o, e.waking("nightly"), e.muting())
		}
		e.refused("POST", route+"/nightly/end", `{"which":"window"}`, 422, "silence.no_window")
		// No later change of any kind starts it again before the end that it would have had.
		other := strings.Replace(daily, now.AddDate(0, 0, 9).Format(time.DateOnly), now.AddDate(0, 0, 8).Format(time.DateOnly), 1)
		for what, body := range map[string]string{
			"the reason":   strings.Replace(silence(`{"rules":["disk"]}`, daily), "disk swap", "again", 1),
			"the scope":    silence(`{"rules":["checkout"]}`, daily),
			"the last day": silence(`{"rules":["checkout"]}`, other),
			"the zone":     silence(`{"rules":["checkout"]}`, strings.Replace(other, "UTC", "Europe/Paris", 1)),
			"from now on":  silence(`{"rules":["checkout"]}`, `{"minutes":4320}`),
		} {
			s := e.put("nightly", body, 200).obj("silence")
			if s.str("state") != "planned" || s.obj("window").num("start") < planned || e.muting() != "" {
				t.Errorf("after a change of %s: %v, muting %q", what, s, e.muting())
			}
		}
		e.slept()
		if o := e.do("POST", route+"/nightly/end", `{"which":"all"}`, 200); o.str("state") != "ended" || !e.waking("nightly") {
			t.Errorf("all of it ended: %v", o)
		}
		if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT string_agg(diff->>'which', ', ' ORDER BY at) FROM audit_events WHERE action = 'silence.end'"); got != "window, all" {
			t.Errorf("the audit log says that these ended: %s", got)
		}
		// The only window of a one-off is all of it.
		e.add("once", `{"rules":["disk"]}`, forHour)
		if o := e.do("POST", route+"/once/end", `{"which":"window"}`, 200); o.str("state") != "ended" {
			t.Errorf("the only window ended: %v", o)
		}
		if s := e.get("once"); !s.has("endedAt") || s.obj("endedBy").str("kind") != "local" {
			t.Errorf("it says %v", s)
		}
		e.refused("POST", route+"/once/end", `{"which":"window"}`, 409, "silence.ended")
		// One that hasn't begun.
		later := fmt.Sprintf(`{"from":%d,"until":%d}`, now.UnixMilli()+hour, now.UnixMilli()+2*hour)
		e.add("later", `{"rules":["disk"]}`, later)
		if o := e.do("POST", route+"/later/end", `{"which":"all"}`, 200); o.str("state") != "ended" || !near(o.num("last"), 0) {
			t.Errorf("one that hadn't begun: %v", o)
		}
		// One whose time has run out.
		e.add("over", `{"rules":["disk"]}`, forHour)
		e.shift("over", -2*time.Hour)
		if o := e.do("POST", route+"/over/end", `{"which":"all"}`, 200); o.str("state") != "ended" || o["changed"] != false {
			t.Errorf("one that was over: %v", o)
		}
		e.refused("POST", route+"/over/extend", `{"minutes":5}`, 409, "silence.ended")
	})
}

// TestSilenceEndWithoutKey: to end or extend a silence nothing is needed but the database, neither the secrets nor the redaction policy.
func TestSilenceEndWithoutKey(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		e.add("work", `{"rules":["disk"]}`, forHour)
		h := e.gateway(nil, secrets.New(e.db, nil, slog.New(slog.DiscardHandler)))
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind) VALUES ($1, 1, 1, '{"schemaVersion":9}', now(), 'local')`, uuid.UUID(e.org))
		if status, _, o := e.send(h, "GET", route+"/work", ""); status != 503 {
			t.Fatalf("a read: %d %v, want 503", status, o)
		}
		if status, _, o := e.send(h, "POST", route+"/work/extend", `{"minutes":5}`); status != 200 {
			t.Errorf("an extension: %d %v", status, o)
		}
		if status, _, o := e.send(h, "POST", route+"/work/end", `{"which":"all"}`); status != 200 || e.muting() != "" {
			t.Errorf("the end: %d %v, muting %q", status, o, e.muting())
		}
	})
}

// TestSilenceExtend: the end moves, again and again, up to 30 days from the start.
func TestSilenceExtend(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		s := e.add("work", `{"rules":["disk"]}`, forHour)
		end := s.obj("window").num("end")
		for i := range int64(3) {
			o := e.do("POST", route+"/work/extend", `{"minutes":30}`, 200)
			if want := end + (i+1)*hour/2; o.obj("window").num("end") != want || o.num("last") != want || o.str("etag") != fmt.Sprint(i+2) {
				t.Errorf("extended: %v, want %d", o, want)
			}
		}
		s = e.get("work")
		if s.obj("schedule").num("until") != end+3*hour/2 || e.waking("work") {
			t.Errorf("the schedule is %v, waking %v", s["schedule"], e.waking("work"))
		}
		e.do("POST", route+"/work/extend", `{"minutes":41760}`, 200) // 29 days
		e.refused("POST", route+"/work/extend", `{"minutes":1440}`, 422, "silence.too_long")
		e.shift("work", -20*24*time.Hour)
		e.refused("POST", route+"/work/extend", `{"minutes":1440}`, 422, "silence.too_long")
		// One that is planned.
		from := time.Now().UnixMilli() + hour
		e.add("later", `{"rules":["disk"]}`, fmt.Sprintf(`{"from":%d,"until":%d}`, from, from+hour))
		if o := e.do("POST", route+"/later/extend", `{"minutes":60}`, 200); o.obj("window").num("start") != from || o.obj("window").num("end") != from+2*hour || o.str("state") != "planned" {
			t.Errorf("a planned one: %v", o)
		}
	})
}

// TestSilencePersonal: a board or folder in a Personal area is unknown, to its owner too; one that moves there later stops matching,
// and nothing says more of it than that.
func TestSilencePersonal(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		ctx := itestCtx(t)
		who := e.as("Edie Falk", core.RoleEditor)
		rc := &core.RequestCtx{Org: e.org, Actor: e.actor, Principal: e.who, Scope: core.FullTenantScope()}
		b, err := e.boards.CreateBoard(ctx, e.rc(), []byte(`{"title":"Payroll of Kim","sections":[],"panels":[{"id":"p","title":"Rate","grid":{"x":0,"y":0,"w":6,"h":8},"query":{"lang":"promql","text":"up"},"vis":{"kind":"line"}}]}`))
		if err != nil {
			t.Fatal(err)
		}
		f, err := e.boards.CreateFolder(ctx, rc, "Shop", core.RootFolder)
		if err != nil {
			t.Fatal(err)
		}
		mine, err := e.boards.CreateFolder(ctx, rc, "Mine", core.PersonalFolder)
		if err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET folder_id = (SELECT id FROM folders WHERE uid = $1) WHERE uid = 'checkout'", f.UID)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash)
			SELECT r.org_id, r.id, $1, 'p', '{A}', true, 1, sha256('x'), sha256('x') FROM alert_rules r WHERE r.uid = 'disk'`, b.UID)
		e.refused("POST", route+"/preview", silence(`{"folders":["`+mine.UID+`"]}`, forHour), 422, "silence.unknown /scope/folders/0")
		s := e.add("board", `{"boards":["`+b.UID+`"]}`, forHour)
		if r := s.list("refs")[0]; r.str("title") != "Payroll of Kim" || r.str("kind") != "board" || s.num("muting") != 2 {
			t.Errorf("a shared board: %v", s)
		}
		if s := e.add("folder", `{"folders":["`+f.UID+`"]}`, forHour); s.list("refs")[0].str("title") != "Shop" || s.num("muting") != 1 {
			t.Errorf("a shared folder: %v", s)
		}
		// It moves to her Personal area.
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE boards SET folder_id = (SELECT id FROM folders WHERE owner_id = $2 AND parent_id IS NULL) WHERE uid = $1", b.UID, who)
		s = e.get("board")
		raw, _ := json.Marshal(s)
		if r := s.list("refs")[0]; r["missing"] != true || r.has("title") || s.num("muting") != 0 || strings.Contains(string(raw), "Payroll") {
			t.Errorf("a board that moved to Personal: %s", raw)
		}
		e.refused("POST", route+"/preview", silence(`{"boards":["`+b.UID+`"]}`, forHour), 422, "silence.unknown /scope/boards/0")
		// Such a silence can still be changed and ended.
		sched, _ := json.Marshal(s["schedule"])
		e.put("board", strings.Replace(silence(`{"boards":["`+b.UID+`"]}`, string(sched)), "disk swap", "still", 1), 200)
	})
}

// scoped reads the rules of one team only, and no board.
type scoped struct {
	e    *env
	team string
}

func (scoped) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}
func (s scoped) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	out := core.RuleSet{IDs: []uuid.UUID{}, OwnerTeams: []string{}}
	for _, r := range storetest.QueryRows(s.e.t, s.e.tdb.SuperURL, "SELECT rule_id::text FROM alert_rule_versions WHERE spec->>'ownerTeam' = $1", s.team) {
		out.IDs, out.OwnerTeams = append(out.IDs, uuid.MustParse(r[0])), append(out.OwnerTeams, s.team)
	}
	return out, nil
}
func (s scoped) RuleAllowed(_ context.Context, _ *core.RequestCtx, _ core.Permission, r core.RuleAuthzRef) (bool, error) {
	return r.OwnerTeam == s.team, nil
}
func (scoped) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return false, nil
}
func (scoped) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return false, nil
}

// TestSilenceScopedReader: a rule that the caller can't read is unknown, its alerts are neither shown nor counted.
func TestSilenceScopedReader(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		e.rule("payroll", func(r *rulespec.Rule) { r.OwnerTeam = "hr" })
		e.alert("payroll", 1, "firing", "server", "db-1", "person", "kim")
		id := e.instances("payroll", "server")["db-1"]
		e.add("theirs", `{"alerts":[{"rule":"payroll","instance":"`+id+`"}]}`, forHour)
		e.h = e.gateway(scoped{e, "shop"}, secrets.New(e.db, e.ring, slog.New(slog.DiscardHandler)))
		e.refused("POST", route+"/preview", silence(`{"rules":["payroll"]}`, forHour), 422, "silence.unknown /scope/rules/0")
		e.refused("POST", route+"/preview", silence(`{"alerts":[{"rule":"payroll","instance":"`+id+`"}]}`, forHour), 422, "silence.unknown /scope/alerts/0/rule")
		p := e.preview(`{"conditions":[{"label":"server","op":"is","values":["db-1"]}]}`)
		raw, _ := json.Marshal(p)
		if covers(p) != "1 alerts of 1 rules: 1 firing, 0 pending, 0 nodata, 0 error" || len(p.list("items")) != 1 || strings.Contains(string(raw), "kim") {
			t.Errorf("the preview: %s", raw)
		}
		if raw, _ := json.Marshal(e.do("GET", route+"/labels", "", 200)); strings.Contains(string(raw), "person") {
			t.Errorf("the labels: %s", raw)
		}
		s := e.get("theirs")
		if raw, _ := json.Marshal(s); s.list("refs")[0]["missing"] != true || strings.Contains(string(raw), "kim") {
			t.Errorf("another's silence: %s", raw)
		}
	})
}

// TestSilenceHeldBack: a silenced alert still inhibits, so what it holds back is counted.
func TestSilenceHeldBack(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		e.rule("node-down", nil)
		e.rule("pod-down", nil)
		e.rule("far", nil)
		e.alert("node-down", 1, "firing", "node", "n1")
		e.alert("node-down", 2, "firing", "node", "n2")
		for i := range int64(4) {
			e.alert("pod-down", i, "firing", "node", fmt.Sprint("n", 1+i%2), "pod", fmt.Sprint(i))
		}
		e.alert("far", 1, "firing", "node", "n1")
		tree := `{"receiver":"@default","groupBy":["alertname"],"groupWait":"30s","groupInterval":"5m","repeatInterval":"4h","routes":[],"inhibitRules":[{"name":"node","sourceMatchers":[{"name":"alertname","op":"=","value":"node-down"}],` +
			`"targetMatchers":[{"name":"alertname","op":"=","value":"pod-down"}],"equal":["node"]}]}`
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_policies (org_id, version, tree, created_at, created_by_kind) VALUES ($1, 1, $2::jsonb, now(), 'local')`, uuid.UUID(e.org), tree)
		dispatcher := storetest.OpenSession(t, e.tdb.SuperURL)
		dispatcher.String("SELECT set_config('pulsus.dispatcher', '3', false)")
		dispatcher.String("INSERT INTO dispatch_state (org_id, enabled_at, policy_version) VALUES ($1, now(), 1) RETURNING 'ok'", uuid.UUID(e.org))
		for scope, want := range map[string]int64{
			`{"rules":["node-down"]}`:                                                           4,
			`{"conditions":[{"label":"node","op":"is","values":["n1"]}]}`:                       0, // its pods are silenced themselves
			`{"rules":["node-down"],"conditions":[{"label":"node","op":"is","values":["n1"]}]}`: 2,
			`{"rules":["pod-down"]}`:                                                            0,
		} {
			if got := e.preview(scope).num("heldBack"); got != want {
				t.Errorf("%s: %d held back, want %d", scope, got, want)
			}
		}
	})
}

// TestSilenceTenancy: nothing of another organisation is seen, changed or counted.
func TestSilenceTenancy(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		e.add("ours", `{"rules":["disk"]}`, forHour)
		other := uuid.New()
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'other', 'Other')", other)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO silences (org_id, id, uid, scope, schedule, reason, last_end, created_at, created_by_kind, updated_at, updated_by_kind)
			VALUES ($1, gen_random_uuid(), 'theirs', '{"everything":true}', '{"minutes":60}', 'theirs alone', now() + interval '1 hour', now(), 'local', now(), 'local')`, other)
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO silence_windows (org_id, silence_id, starts_at, ends_at) SELECT org_id, id, now(), last_end FROM silences WHERE uid = 'theirs'")
		if raw, _ := json.Marshal(e.do("GET", route, "", 200)); strings.Contains(string(raw), "theirs") || !strings.Contains(string(raw), "ours") {
			t.Errorf("the list: %s", raw)
		}
		e.refused("GET", route+"/theirs", "", 404, "not_found")
		e.refused("PUT", route+"/theirs", silence(`{"rules":["disk"]}`, forHour), 404, "not_found", "If-Match", `"1"`)
		e.refused("POST", route+"/theirs/end", `{"which":"all"}`, 404, "not_found")
		e.refused("POST", route+"/theirs/extend", `{"minutes":5}`, 404, "not_found")
		e.add("theirs", `{"rules":["disk"]}`, forHour)
		if n := e.n("SELECT count(*) FROM silences WHERE uid = 'theirs' AND ended_at IS NULL"); n != 2 {
			t.Errorf("%d silences theirs, want one in each organisation", n)
		}
	})
}

// TestSilenceLockBusy: while a decision holds the lock for longer than 2 s, a save is refused with 503 and nothing is written.
func TestSilenceLockBusy(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		e.add("work", `{"rules":["disk"]}`, forHour)
		held, free := make(chan struct{}), make(chan struct{})
		done := make(chan error, 1)
		go func() {
			done <- e.db.Tx(itestCtx(t), e.org, func(ctx context.Context, tx *store.OrgTx) error {
				_, err := tx.LockSilencesShared(ctx)
				close(held)
				<-free
				return err
			})
		}()
		<-held
		began := time.Now()
		e.refused("POST", route, silence(`{"rules":["disk"]}`, forHour), 503, "store_unavailable")
		if d := time.Since(began); d < 2*time.Second || d > 8*time.Second {
			t.Errorf("it waited %v, want 2 s", d)
		}
		e.do("GET", route, "", 200) // a read doesn't wait
		close(free)
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if n := e.n("SELECT count(*) FROM silences"); n != 1 {
			t.Errorf("%d silences, want 1", n)
		}
	})
}

// TestSimulatorSilences: where would this alert go, and does a silence hold it back?
func TestSimulatorSilences(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		simulate := func(kv ...string) string {
			t.Helper()
			b, _ := json.Marshal(map[string]any{"labels": labels(kv...)})
			o := e.do("POST", "/api/dash/v1/alerting/routing/simulate", string(b), 200)
			if !o.has("silencedBy") {
				t.Fatalf("no silencedBy in %v", o)
			}
			var out []string
			for _, s := range o.list("silencedBy") {
				if s.str("reason") != "disk swap" || s.num("until") == 0 {
					t.Errorf("%v", s)
				}
				out = append(out, s.str("uid"))
			}
			return strings.Join(out, " ")
		}
		if got := simulate("server", "db-1"); got != "" {
			t.Errorf("without a silence: %s", got)
		}
		e.add("by-rule", `{"rules":["disk"]}`, `{"minutes":120}`)
		e.add("by-label", `{"conditions":[{"label":"server","op":"is","values":["db-1"]}]}`, forHour)
		e.add("by-alert", `{"alerts":[{"rule":"disk","instance":"`+e.instances("disk", "server")["db-1"]+`"}]}`, `{"minutes":30}`)
		e.add("by-folder", `{"folders":["root"],"conditions":[{"label":"site","op":"is","values":["lon"]}]}`, forHour)
		e.add("planned", `{"rules":["disk"]}`, fmt.Sprintf(`{"from":%d,"until":%d}`, time.Now().UnixMilli()+hour, time.Now().UnixMilli()+2*hour))
		for _, c := range []struct {
			labels []string
			want   string
		}{
			{[]string{"server", "db-1"}, "by-label"},
			{[]string{"server", "db-3"}, ""},
			{[]string{"pulsus_rule_uid", "disk", "server", "db-3"}, "by-rule"},
			{[]string{"pulsus_rule_uid", "disk", "server", "db-1", "site", "ams"}, "by-rule by-label by-alert"}, // the longest first
			{[]string{"pulsus_rule_uid", "disk", "server", "db-2", "site", "lon"}, "by-rule by-folder"},
			{[]string{"pulsus_rule_uid", "no such rule", "server", "db-1"}, "by-label"},
			{[]string{"team", "shop"}, ""},
		} {
			if got := simulate(c.labels...); got != c.want {
				t.Errorf("%v: %q, want %q", c.labels, got, c.want)
			}
		}
	})
}

// TestSilenceDispatcherReads: what the API stores is what the dispatcher reads, for each part of a scope.
func TestSilenceDispatcherReads(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		id := e.instances("disk", "server")["db-2"]
		e.add("a", `{"alerts":[{"rule":"disk","instance":"`+id+`"}]}`, forHour)
		e.add("b", `{"everything":true}`, forHour, `"confirmRules":2`)
		e.add("c", `{"rules":["disk"],"conditions":[{"label":"server","op":"startsWith","values":["db-"]}]}`, forHour)
		if got := e.muting(); got != "a b c" {
			t.Errorf("the dispatcher goes by %q", got)
		}
		want := strings.ReplaceAll(e.ids["disk"].String(), "-", "") + fmt.Sprintf("%016x", 2)
		if got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT encode(alert_keys[1], 'hex') FROM silences WHERE uid = 'a'"); got != want {
			t.Errorf("the alert is stored as %s, want %s", got, want)
		}
	})
}

// TestSilencePreviewManyAlerts: a preview over 50,000 instances of 2,000 rules answers within a time that somebody waits for. The plan's aim is
// 500 ms; the test allows for the race detector on a loaded machine.
func TestSilencePreviewManyAlerts(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard)
			SELECT f.org_id, gen_random_uuid(), 'r-' || n, f.id, gen_random_uuid(), 'Rule ' || n, 'threshold', 1, 1, 0 FROM folders f, generate_series(1, 2000) n WHERE f.uid = 'root'`)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
			SELECT org_id, id, 1, jsonb_build_object('title', title, 'severity', 'SEV2', 'labels', jsonb_build_object('team', 'shop')), 1, sha256('x'), 'local', 'ui' FROM alert_rules`)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_instances (org_id, rule_id, labels_hash, labels, series_labels, state, state_since, last_eval_at, flags, fencing, eval_state, history_since)
			SELECT r.org_id, r.id, int8send(n), l, l, CASE WHEN n % 10 = 0 THEN 'firing' ELSE 'normal' END, now(), now(), 0, 1, '{}', now() FROM alert_rules r, generate_series(1, 25) n,
			  LATERAL (SELECT jsonb_build_object('team', 'shop', 'server', r.uid || '-' || n, 'site', 'ams', 'cluster', 'c-' || n, 'job', 'node', 'env', 'prod') AS l) x`)
		storetest.Exec(t, e.tdb.SuperURL, "ANALYZE")
		e.preview(`{"rules":["r-1"]}`)
		for _, scope := range []string{`{"everything":true}`, `{"conditions":[{"label":"server","op":"startsWith","values":["r-1"]},{"label":"site","op":"is","values":["ams"]}]}`} {
			began := time.Now()
			p := e.preview(scope)
			d := time.Since(began)
			t.Logf("%s: %v, %s", scope, d, covers(p))
			if d > 10*time.Second || p.obj("covers").num("alerts") == 0 {
				t.Errorf("%s took %v: %s", scope, d, covers(p))
			}
		}
		began := time.Now()
		e.do("GET", route+"/labels", "", 200)
		t.Logf("labels: %v", time.Since(began))
	})
}
