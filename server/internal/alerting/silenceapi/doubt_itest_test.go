//go:build itest

package silenceapi_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// What a silence covers that its author can't see: masked values, rules without an alert to compare, rules of others, messages on their way.

// mask makes doc the organisation's redaction policy.
func (e *env) mask(version int, doc string) {
	e.t.Helper()
	storetest.Exec(e.t, e.tdb.SuperURL, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind) VALUES ($1, $2, 1, $3::jsonb, now(), 'local')
		ON CONFLICT (org_id) DO UPDATE SET version = EXCLUDED.version, doc = EXCLUDED.doc`, uuid.UUID(e.org), version, doc)
}

func text(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// TestSilenceMaskIsNoValue: the text that stands for a hidden value is never stored as the value, whether or not an alert has the label.
// Otherwise "zone isNot prod" would become "zone isNot [redacted]", which covers prod.
func TestSilenceMaskIsNoValue(t *testing.T) {
	for _, op := range []string{"isNot", "is", "startsWith"} {
		t.Run(op, func(t *testing.T) {
			clusters(t, func(t *testing.T, e *env) {
				e.rule("login", nil)
				e.rule("disk", nil)
				e.rule("other", nil)
				stored := func(uid string) string {
					return storetest.QueryString(t, e.tdb.SuperURL, "SELECT scope->'conditions'->0->'values'->>0 FROM silences WHERE uid = $1", uid)
				}
				const plain, protected, byValue = `{"schemaVersion":1}`, `{"schemaVersion":1,"protectedKeys":["zone"]}`,
					`{"schemaVersion":1,"rules":[{"name":"project","match":"value","pattern":"PRJ-[0-9]+"}]}`
				version := 0
				for _, c := range []struct{ uid, label, value, policy, shown, at string }{
					{"key", "zone", "prod", protected, "[redacted]", "/label"},
					{"value", "project", "PRJ-12 east", byValue, "[redacted-project] east", "/values/0"},
				} {
					version++
					e.mask(version, plain)
					e.add(c.uid, `{"rules":["login"],"conditions":[{"label":"`+c.label+`","op":"`+op+`","values":["`+c.value+`"]}]}`, forHour, `"confirmRules":3`)
					version++
					e.mask(version, c.policy)
					s := e.get(c.uid)
					scope, sched := text(s["scope"]), text(s["schedule"])
					if got := s.obj("scope").list("conditions")[0].strs("values"); got != c.shown {
						t.Fatalf("%s is shown as %q, want %q", c.value, got, c.shown)
					}
					wider := strings.Replace(scope, `"login"`, `"login","disk"`, 1)
					refused := func(where, body string, kv ...string) {
						t.Helper()
						method, path := "POST", route
						if where != "" {
							path += where
						}
						if len(kv) > 0 {
							method = "PUT"
						}
						o := e.refused(method, path, body, 422, "silence.label.masked /scope/conditions/0"+c.at, kv...)
						if m := o.obj("error").str("message"); !strings.Contains(m, "as you read it") || !strings.Contains(m, "name the alerts") {
							t.Errorf("the refusal doesn't say what to do: %q", m)
						}
					}
					etag := []string{"If-Match", `"` + s.str("etag") + `"`}
					refused("/"+c.uid, silence(wider, sched, `"confirmRules":9`), etag...)
					refused("/preview", silence(wider, sched, `"uid":"`+c.uid+`"`))
					// A new silence of the scope that is shown.
					refused("", silence(scope, forHour, `"confirmRules":9`))
					refused("/preview", silence(scope, forHour))
					// The policy no longer hides it, since the silence was read.
					version++
					e.mask(version, plain)
					c.at = "/values/0"
					refused("/"+c.uid, silence(wider, sched, `"confirmRules":9`), etag...)
					refused("/"+c.uid, silence(scope, sched, `"confirmRules":9`), etag...)
					version++
					e.mask(version, c.policy)
					// As it was read it stays, with another reason and time.
					e.do("PUT", route+"/"+c.uid, strings.Replace(silence(scope, `{"minutes":90}`, `"confirmRules":9`), "disk swap", "another", 1), 200, etag...)
					if got := stored(c.uid); got != c.value {
						t.Errorf("%s is stored as %q", c.value, got)
					}
				}
				if n := e.n("SELECT count(*) FROM silences"); n != 2 {
					t.Errorf("%d silences, want 2", n)
				}
			})
		})
	}
}

// TestSilenceCountUnknown: a save stands though the messages on their way can't be counted in time, and the answer says that it doesn't know.
func TestSilenceCountUnknown(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		body := silence(`{"rules":["disk"]}`, forHour, `"uid":"work"`)
		unknown := func(what string, o obj) {
			t.Helper()
			if v, there := o["onTheirWay"]; !there || v != nil {
				t.Errorf("%s: onTheirWay is %v (%v), want null", what, v, there)
			}
		}
		e.preview(`{"rules":["disk"]}`) // the first request makes the key of the alerts' ids
		busy := storetest.OpenSession(t, e.tdb.SuperURL)
		for _, q := range []string{"BEGIN", "LOCK TABLE delivery_jobs IN ACCESS EXCLUSIVE MODE"} {
			if _, err := busy.Rows(q); err != nil {
				t.Fatal(err)
			}
		}
		began := time.Now()
		unknown("a preview", e.do("POST", route+"/preview", body, 200))
		if d := time.Since(began); d >= 2*time.Second {
			t.Errorf("a preview waited %v for the count, want about half a second", d)
		}
		unknown("a new silence", e.do("POST", route, body, 201))
		if got := e.muting(); got != "work" {
			t.Errorf("the dispatcher goes by %q", got)
		}
		unknown("a change", e.put("work", strings.Replace(body, "disk swap", "another", 1), 200))
		if d := time.Since(began); d > 20*time.Second {
			t.Errorf("three requests took %v", d)
		}
		if _, err := busy.Rows("ROLLBACK"); err != nil {
			t.Fatal(err)
		}
		if o := e.put("work", body, 200); o["onTheirWay"] != 0.0 {
			t.Errorf("onTheirWay is %v, want 0", o["onTheirWay"])
		}
		if n := e.n("SELECT count(*) FROM audit_events WHERE resource_id = 'work'"); n != 3 {
			t.Errorf("%d audit events, want 3", n)
		}
	})
}

// TestSilenceUnsureRules: of a rule without an alert of a series nobody can say now whether a condition on a label of its series covers it.
// Such rules are named, and count towards the rules to confirm when the scope says only what it doesn't cover.
func TestSilenceUnsureRules(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		var want []string
		for i := range 27 {
			uid := fmt.Sprintf("r-%02d", i)
			e.rule(uid, nil)
			want = append(want, uid)
		}
		// The evaluator keeps a placeholder for a rule without a series: it says nothing about the labels of a series.
		e.alert("r-00", 1, "nodata")
		e.alert("r-01", 1, "normal")
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_instances SET is_placeholder = true")
		e.rule("disk", nil)
		e.alert("disk", 1, "normal", "server", "db-2")
		e.rule("queue", nil) // its series have no server
		e.alert("queue", 1, "normal", "queue", "mail")
		e.rule("fixed", labelled("server", "none")) // the rule's own label wins
		for i := range 40 {
			e.rule(fmt.Sprintf("z-%02d", i), nil)
			e.alert(fmt.Sprintf("z-%02d", i), 1, "normal", "queue", "mail")
		}
		uids := func(o obj) string {
			var out []string
			for _, r := range o.obj("unsure").list("rules") {
				if r.str("kind") != "rule" || r.str("title") != r.str("uid") {
					t.Errorf("an unsure rule: %v", r)
				}
				out = append(out, r.str("uid"))
			}
			return strings.Join(out, " ")
		}
		cond := func(label, op, value string) string {
			return `{"label":"` + label + `","op":"` + op + `","values":["` + value + `"]}`
		}
		is, not := cond("server", "is", "db-2"), cond("server", "isNot", "none")
		// Named and warned of always; confirmed only when nothing but "isNot" is open: "is" and "startsWith" name what they cover.
		for _, c := range []struct {
			what, conditions string
			covers, confirm  int64
		}{
			{"is", is, 1, 1},
			{"startsWith", cond("server", "startsWith", "db-"), 1, 1},
			{"isNot", cond("server", "isNot", "db-1"), 0, 0},
			{"isNot twice", cond("server", "isNot", "db-1") + "," + not, 1, 28},
			{"is and isNot", is + "," + not, 1, 1},
			{"is and isNot, of two labels", is + "," + cond("site", "isNot", "ams"), 0, 0},
			{"isNot, with an is that the rule itself answers", not + "," + cond("severity", "is", "SEV2"), 1, 28},
		} {
			if c.what == "isNot" { // it covers the rule with the label of its own too
				c.covers, c.confirm = 2, 29
			}
			scope := `{"conditions":[` + c.conditions + `]}`
			p := e.preview(scope)
			ask := c.confirm > c.covers
			if p.obj("covers").num("rules") != c.covers || p.obj("unsure").num("count") != 27 || uids(p) != strings.Join(want, " ") || p.num("confirmRules") != c.confirm ||
				!strings.Contains(p.strs("warnings"), "unsureRules") || strings.Contains(p.strs("warnings"), "broad") != ask {
				t.Errorf("%s: %s", c.what, text(p))
			}
			sent := fmt.Sprintf(`"confirmRules":%d`, c.confirm)
			if ask {
				o := e.refused("POST", route, silence(scope, forHour), 409, "silence.confirm")
				if h := o.obj("error").obj("hint"); h.num("confirmRules") != c.confirm || h.num("unsure") != 27 {
					t.Errorf("%s: the refusal says %v", c.what, h)
				}
				e.refused("POST", route, silence(scope, forHour, fmt.Sprintf(`"confirmRules":%d`, c.confirm-1)), 409, "silence.confirm")
			} else {
				e.do("POST", route, silence(scope, forHour), 201)
			}
			o := e.do("POST", route, silence(scope, forHour, sent), 201)
			if o.obj("unsure").num("count") != 27 || uids(o) != strings.Join(want, " ") {
				t.Errorf("%s: the save says %v", c.what, o["unsure"])
			}
		}
		// Where nothing is in doubt: a rule by its name, a label that the rules set themselves, no rule in place.
		for _, scope := range []string{`{"rules":["r-02"]}`, `{"conditions":[{"label":"severity","op":"is","values":["SEV1"]},{"label":"server","op":"is","values":["x"]}]}`,
			`{"rules":["disk"],"conditions":[{"label":"server","op":"isNot","values":["db-1"]}]}`} {
			p := e.preview(scope)
			if p.obj("unsure").num("count") != 0 || !p.has("unsure") || strings.Contains(p.strs("warnings"), "unsureRules") || strings.Contains(p.strs("warnings"), "broad") {
				t.Errorf("%s: %s", scope, text(p))
			}
			if c := p.obj("covers").num("rules"); p.num("confirmRules") != c {
				t.Errorf("%s: %d to confirm, want %d", scope, p.num("confirmRules"), c)
			}
		}
		// Rules that lose their series between the preview and the save don't refuse a narrow silence, nor one of a script with a count of its own.
		seen := e.preview(`{"conditions":[` + is + `]}`)
		storetest.Exec(t, e.tdb.SuperURL, "DELETE FROM alert_instances WHERE rule_id IN (SELECT id FROM alert_rules WHERE uid LIKE 'z-%')")
		for _, n := range []int64{seen.num("confirmRules"), 5} {
			o := e.do("POST", route, silence(`{"conditions":[`+is+`]}`, forHour, fmt.Sprintf(`"confirmRules":%d`, n)), 201)
			if o.obj("unsure").num("count") != 67 {
				t.Errorf("after the loss: %v", o["unsure"])
			}
		}
	})
}

// TestSilenceOthersRules: for a caller who may not read every rule no answer depends on a rule of others. It says only that there may be more.
func TestSilenceOthersRules(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		shop(e)
		e.rule("payroll", func(r *rulespec.Rule) { r.OwnerTeam = "hr" })
		e.alert("payroll", 1, "firing", "server", "db-1", "person", "kim")
		e.rule("bonus", func(r *rulespec.Rule) { r.OwnerTeam = "hr" }) // without an alert
		e.add("by-rule", `{"rules":["payroll"]}`, forHour)
		simulate := func() string {
			return text(e.do("POST", "/api/dash/v1/alerting/routing/simulate", `{"labels":{"pulsus_rule_uid":"payroll","server":"db-1"}}`, 200)["silencedBy"])
		}
		if got := simulate(); !strings.Contains(got, "by-rule") {
			t.Errorf("for all rules the simulator says %s", got)
		}
		if p := e.preview(`{"conditions":[{"label":"person","op":"is","values":["kim"]}]}`); strings.Contains(p.strs("warnings"), "otherRules") || p.obj("covers").num("alerts") != 1 {
			t.Errorf("for all rules: %s", text(p))
		}
		e.h = e.gateway(scoped{e, "shop"}, secrets.New(e.db, e.ring, slog.New(slog.DiscardHandler)))
		if got := simulate(); got != "[]" {
			t.Errorf("the simulator names a silence by a rule of others: %s", got)
		}
		// A right and a wrong guess get the same answer, in the preview, in the save and when the silence is read.
		var answers []string
		for i, guess := range []string{"k", "x"} {
			scope := `{"conditions":[{"label":"person","op":"startsWith","values":["` + guess + `"]}]}`
			p := e.do("POST", route+"/preview", `{"scope":`+scope+`}`, 200)
			if p.obj("covers").num("alerts") != 0 || !strings.Contains(p.strs("warnings"), "otherRules") || p.obj("unsure").num("count") != 0 {
				t.Errorf("the preview: %s", text(p))
			}
			uid := fmt.Sprint("guess-", i)
			made := e.do("POST", route, silence(scope, forHour, `"uid":"`+uid+`"`), 201)
			answers = append(answers, text([]any{p, made["onTheirWay"], made["unsure"], made.obj("silence")["muting"], e.get(uid)["muting"]}))
			// Whoever reads the audit log reads every rule.
			got := storetest.QueryString(t, e.tdb.SuperURL, "SELECT diff->'covered'->>'alerts' FROM audit_events WHERE resource_id = $1", uid)
			if want := fmt.Sprint(1 - i); got != want {
				t.Errorf("the audit log counts %s alerts, want %s", got, want)
			}
		}
		if answers[0] != answers[1] {
			t.Errorf("the answers differ:\n%s\n%s", answers[0], answers[1])
		}
		if got := e.muting(); got != "by-rule guess-0 guess-1" {
			t.Errorf("the dispatcher goes by %q", got)
		}
		// One that names the caller's own rules can't cover others.
		if p := e.preview(`{"rules":["disk"]}`); strings.Contains(p.strs("warnings"), "otherRules") {
			t.Errorf("by name: %s", p.strs("warnings"))
		}
		for _, scope := range []string{`{"everything":true}`, `{"folders":["root"]}`} {
			if p := e.preview(scope); !strings.Contains(p.strs("warnings"), "otherRules") || p.obj("covers").num("rules") != 2 {
				t.Errorf("%s: %s", scope, text(p))
			}
		}
	})
}
