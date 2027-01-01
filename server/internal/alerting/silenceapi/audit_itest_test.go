//go:build itest

package silenceapi_test

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/auditlog"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// audited is the whole log as an administrator is answered: each entry by itself, by its action and its thing; text is all of it with the list.
func (e *env) audited() (out map[string]core.AuditView, text string) {
	e.t.Helper()
	log := auditlog.New(e.db, e.pol)
	list, more, err := log.AuditEntries(itestCtx(e.t), e.rc(), core.AuditFilter{}, 200)
	if err != nil || more {
		e.t.Fatal(err, more)
	}
	out = map[string]core.AuditView{}
	for _, v := range list {
		one, err := log.AuditEntry(itestCtx(e.t), e.rc(), v.At)
		if err != nil {
			e.t.Fatal(err)
		}
		text += strings.Join([]string{v.Action, v.Name, string(v.Values), one.Name, string(one.Values), string(one.Diff)}, " ") + "\n"
		diff := one.Diff
		if one.Diff = nil; !reflect.DeepEqual(one, v) {
			e.t.Errorf("the list has\n%+v\nthe entry\n%+v", v, one)
		}
		one.Diff = diff
		out[v.Action+" "+v.ResourceID] = one
	}
	return out, text
}

// itest:audit-silence-masked (ENT-018, T18-024): the log has the labels of a silence, and the names of rules and incidents, as their own API has them: masked by the redaction policy of now, also in
// entries from before it. With a policy that can't be used it says nothing of them, and everything else.
func TestAuditSilenceMasked(t *testing.T) {
	clusters(t, func(t *testing.T, e *env) {
		e.rule("login", nil)
		e.rule("cust", nil)
		e.alert("login", 0x7a7a7a7a7a7a7a7a, "firing", "zone", "berlin")
		e.add("named", `{"alerts":[{"rule":"login","instance":"`+e.instances("login", "zone")["berlin"]+`"}]}`, forHour)
		e.add("zone", `{"rules":["login"],"conditions":[{"label":"zone","op":"is","values":["berlin","paris"]},{"label":"of CUST-123456","op":"isNot","values":["x"]}]}`, forHour)
		e.do("POST", route+"/zone/extend", `{"minutes":30}`, 200)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at)
			VALUES ($1, $2, 1, 'CUST-123456', 'SEV1', 'open', now(), now(), now())`, uuid.UUID(e.org), uuid.New())
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, diff, hash)
			SELECT $1, 13, clock_timestamp(), gen_random_uuid(), 'local', 'incident.ack', 'incident', 'INC-1', '{"acked": true}', sha256('x')`, uuid.UUID(e.org))
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE audit_events SET resource_id = 'cust' WHERE id = (SELECT id FROM audit_events WHERE action = 'alert_rule.create' ORDER BY at DESC LIMIT 1)")
		storetest.Exec(t, e.tdb.SuperURL, "UPDATE alert_rules SET title = 'CUST-123456' WHERE uid = 'cust'")

		// Without a policy of its own nothing here is masked, but the hash over an alert's labels, which a guess could confirm.
		got, text := e.audited()
		if strings.Contains(text, "7a7a7a7a") || !strings.Contains(string(got["silence.create named"].Diff), `"instance":"[redacted-hash]"`) {
			t.Errorf("the hash of an alert's labels:\n%s", got["silence.create named"].Diff)
		}
		if got["incident.ack INC-1"].Name != "CUST-123456" || !strings.Contains(string(got["silence.extend zone"].Diff), "berlin") {
			t.Errorf("masked without a reason:\n%s", text)
		}

		const upsert = `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind) VALUES ($1, 1, 1, $2::text::jsonb, now(), 'local')
			ON CONFLICT (org_id) DO UPDATE SET version = redaction_policies.version + 1, doc = EXCLUDED.doc`
		storetest.Exec(t, e.tdb.SuperURL, upsert, uuid.UUID(e.org), `{"schemaVersion":1,"protectedKeys":["zone"],"rules":[{"name":"cust","match":"value","pattern":"CUST-[0-9]{6}"}]}`)
		got, text = e.audited()
		shown, _ := json.Marshal(e.get("zone").obj("scope")["conditions"])
		for _, entry := range []string{"silence.create zone", "silence.extend zone"} {
			var d struct{ Scope struct{ Conditions any } }
			v := got[entry]
			if err := json.Unmarshal(v.Diff, &d); err != nil {
				t.Fatal(err)
			}
			if c, _ := json.Marshal(d.Scope.Conditions); string(c) != string(shown) || !strings.Contains(string(c), "[redacted]") || !strings.Contains(string(c), "of [redacted-cust]") {
				t.Errorf("%s has\n%s\nthe silence\n%s", entry, c, shown)
			}
			if v.Withheld || !*v.Exists || !strings.Contains(string(v.Values), "until") {
				t.Errorf("%s: %+v", entry, v)
			}
		}
		if strings.Contains(text, "berlin") || strings.Contains(text, "paris") {
			t.Errorf("a value that is masked now:\n%s", text)
		}
		for _, entry := range []string{"alert_rule.create cust", "incident.ack INC-1"} {
			if got[entry].Name != "[redacted-cust]" {
				t.Errorf("%s has the name %q", entry, got[entry].Name)
			}
		}

		storetest.Exec(t, e.tdb.SuperURL, upsert, uuid.UUID(e.org), `{"schemaVersion":9}`)
		all := len(got)
		if got, text = e.audited(); len(got) != all || strings.Contains(text, "berlin") || strings.Contains(text, "paris") {
			t.Errorf("without a policy that can be used, %d entries of %d:\n%s", len(got), all, text)
		}
		for entry, v := range got {
			silence := v.ResourceKind == "silence"
			if v.Name != "" || v.Withheld != silence || v.HasDiff == silence || silence && (*v.Exists || v.Diff != nil || v.Values != nil) {
				t.Errorf("without a policy that can be used, %s: %+v", entry, v)
			}
		}
	})
}
