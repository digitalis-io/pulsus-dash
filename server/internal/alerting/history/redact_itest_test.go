//go:build itest

package history_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/history"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// setPolicy writes the organisation's redaction policy document (the next version).
func (e *henv) setPolicy(t *testing.T, dsn, doc string) {
	t.Helper()
	storetest.Exec(t, dsn, `INSERT INTO redaction_policies (org_id, version, schema_version, doc, updated_at, updated_by_kind)
		SELECT bootstrap_org_id, 1, 1, $1::jsonb, now(), 'local' FROM install_state
		ON CONFLICT (org_id) DO UPDATE SET version = redaction_policies.version + 1, doc = EXCLUDED.doc, updated_at = now()`, doc)
}

func protect(keys ...string) string {
	b, _ := json.Marshal(keys)
	return `{"schemaVersion":1,"detectors":{"phone":true,"ip":false},"protectedKeys":` + string(b) + `,"rules":[]}`
}

// notification writes one frozen notification job of rule's instances (a log row and its
// members) at at, through contact point cp (no delivery job row: a pruned job).
func (e *henv) notification(t *testing.T, rule, cp uuid.UUID, at time.Time, outcome string, hashes ...[8]byte) uuid.UUID {
	t.Helper()
	job := uuid.New()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO notification_job_log (org_id, rclass, at, job_id, contact_point_id, integration_uid, integration_kind,
		route_id, reason, alerts, truncated, outcome, attempts, frozen_at, finished_at)
		SELECT bootstrap_org_id, 13, $1, $2, $3, 'hook', 'webhook', 'default', 'first', $4, 0, $5, 1, $1, $1 FROM install_state`,
		at, job, cp, len(hashes), outcome)
	for _, h := range hashes {
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO alert_notifications (org_id, rclass, at, job_id, rule_id, labels_hash, starts_at, sent_as, alert_state)
			SELECT bootstrap_org_id, 13, $1, $2, $3, $4, $1, 'firing', 'firing' FROM install_state`, at, job, rule, h[:])
	}
	return job
}

// contactPoint inserts a contact point named name and returns its id.
func (e *henv) contactPoint(t *testing.T, uid, name string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO contact_points (org_id, id, uid, name, integrations, delivery, version, created_at, updated_at)
		SELECT bootstrap_org_id, $1, $2, $3, '[{"uid":"hook","kind":"webhook","settings":{}}]', '{"retries":2,"timeoutSeconds":5,"sendResolved":true}', 1, now(), now()
		FROM install_state`, id, uid, name)
	return id
}

// TestSnapshotRead (#576 review r4 #1): the policy, the rows and the summary are read in one
// snapshot. A stricter policy committed after the request read its policy, and a row with the
// newly protected label committed after it, do not meet in that request: the row is not in it;
// the next request returns it masked.
func TestSnapshotRead(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			id, uid := e.createRule(t, spec("snapshot"))
			e.insertTransitions(t, transitionRow{rule: id, hash: lh(1), at: base.Add(-time.Hour), from: "normal", to: "firing",
				labels: map[string]string{"env": "prod"}})
			fired := false
			history.SetAfterPolicy(e.svc, func() {
				if fired {
					return
				}
				fired = true
				e.setPolicy(t, e.tdb.SuperURL, protect("env"))
				e.insertTransitions(t, transitionRow{rule: id, hash: lh(2), at: base.Add(-30 * time.Minute), from: "normal", to: "firing",
					labels: map[string]string{"env": "staging-secret"}})
			})
			path := rulesRoute + "/" + uid + "/history?from=" + ms(base.Add(-2*time.Hour)) + "&to=" + ms(base)
			first := get(t, e.h, path)
			if first.status != http.StatusOK || !fired {
				t.Fatalf("first: %d %s (hook ran %v)", first.status, first.raw, fired)
			}
			if n := len(first.items()); n != 1 || strings.Contains(string(first.raw), "staging-secret") {
				t.Errorf("first request: %d items %s, want only the row before its snapshot", n, first.raw)
			}
			next := get(t, e.h, path)
			items := next.items()
			if len(items) != 2 || strings.Contains(string(next.raw), "staging-secret") || strings.Contains(string(next.raw), "prod") {
				t.Fatalf("next request: %s, want both rows with env masked", next.raw)
			}
			for _, it := range items {
				if l, _ := it["labels"].(map[string]any); l["env"] != "[redacted]" {
					t.Errorf("labels %v, want env masked", l)
				}
			}
		})
	}
}

// TestResponsesRedacted (T16-019, ENT-008): a protected label (tier, values a and b), a contact
// point named by an e-mail address and an e-mail address in the rule title are masked in every
// route that shows them; the = and != label filters act on the masked values; an unusable policy
// answers 503 redaction_policy_failed.
func TestResponsesRedacted(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newHEnv(t, c)
			e.clock.Set(time.Now().UTC().Add(time.Minute))
			now := e.clock.Now()
			e.setPolicy(t, e.tdb.SuperURL, protect("tier"))
			id, uid := e.createRule(t, spec("Checkout for ops-lead@example.com"))
			for i, tier := range []string{"a", "b"} {
				h := lh(uint64(i + 1))
				labels := map[string]string{"tier": tier, "job": "j" + tier}
				e.insertInstance(t, instanceRow{rule: id, hash: h, labels: labels, state: "firing"})
				e.insertTransitions(t, transitionRow{rule: id, hash: h, at: now.Add(-time.Hour), from: "normal", to: "firing", labels: labels})
			}
			cp := e.contactPoint(t, "ops", "ops@example.com")
			e.notification(t, id, cp, now.Add(-30*time.Minute), "delivered", lh(1), lh(2))
			list := get(t, e.h, instancesRoute)
			hist := get(t, e.h, rulesRoute+"/"+uid+"/history")
			notes := get(t, e.h, rulesRoute+"/"+uid+"/notifications")
			ruleList := get(t, e.h, rulesRoute)
			for name, r := range map[string]resp{"instances": list, "history": hist, "notifications": notes, "rules": ruleList} {
				if r.status != http.StatusOK {
					t.Fatalf("%s: %d %s", name, r.status, r.raw)
				}
				for _, leak := range []string{`"a"`, `"b"`, "ops@example.com", "ops-lead@example.com"} {
					if strings.Contains(string(r.raw), leak) {
						t.Errorf("%s shows %s: %s", name, leak, r.raw)
					}
				}
			}
			if n := len(list.items()); n != 2 {
				t.Fatalf("%d instances, want 2", n)
			}
			for _, it := range list.items() {
				if l, _ := it["labels"].(map[string]any); l["tier"] != "[redacted]" || l["job"] == nil {
					t.Errorf("instance labels %v, want tier masked and job kept", l)
				}
				// The alert names its rule (#883), in the list, alone and in an ack's answer.
				one := rulesRoute + "/" + uid + "/instances/" + fmt.Sprint(it["instance"])
				for name, got := range map[string]map[string]any{"the list": it, "the alert": get(t, e.h, one).body, "the ack": post(t, e.h, one+"/ack", nil).body} {
					if got["rule"] != uid || got["ruleTitle"] != "Checkout for [redacted-email]" {
						t.Errorf("%s has rule %v titled %v, want %s and its title with the e-mail masked", name, got["rule"], got["ruleTitle"], uid)
					}
				}
			}
			if ref, _ := hist.body["rule"].(map[string]any); !strings.Contains(ref["title"].(string), "[redacted-email]") {
				t.Errorf("rule title %v, want the e-mail masked", ref["title"])
			}
			if items := ruleList.items(); len(items) != 1 || !strings.Contains(fmt.Sprint(items[0]["title"]), "[redacted-email]") {
				t.Errorf("rule list %s, want the title's e-mail masked", ruleList.raw)
			}
			for _, it := range notes.items() {
				cpRef, _ := it["contactPoint"].(map[string]any)
				if cpRef["name"] != "[redacted-email]" || cpRef["uid"] != "ops" {
					t.Errorf("contact point %v, want the name masked and the uid kept", cpRef)
				}
			}
			if n := len(get(t, e.h, instancesRoute+"?labels=tier%3Da").items()); n != 0 {
				t.Errorf("tier=a matched %d instances, want 0 (the filter sees the mask)", n)
			}
			if n := len(get(t, e.h, instancesRoute+"?labels=tier%3D%5Bredacted%5D").items()); n != 2 {
				t.Errorf("tier=[redacted] matched %d, want 2", n)
			}
			if n := len(get(t, e.h, instancesRoute+"?labels=tier!%3D%5Bredacted%5D").items()); n != 0 {
				t.Errorf("tier!=[redacted] matched %d, want 0", n)
			}
			if n := len(get(t, e.h, instancesRoute+"?labels=tier!%3Da").items()); n != 2 {
				t.Errorf("tier!=a matched %d, want 2", n)
			}
			e.setPolicy(t, e.tdb.SuperURL, `{"schemaVersion":99}`)
			for _, p := range []string{instancesRoute, rulesRoute + "/" + uid + "/history", rulesRoute + "/" + uid + "/notifications", rulesRoute} {
				if r := get(t, e.h, p); r.status != http.StatusServiceUnavailable || r.reason() != "redaction_policy_failed" {
					t.Errorf("%s under an unusable policy: %d %s, want 503 redaction_policy_failed", p, r.status, r.raw)
				}
			}
		})
	}
}
