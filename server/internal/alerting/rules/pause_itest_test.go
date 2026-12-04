//go:build itest

package rules

import (
	"net/http"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestRulePauseResume (#616): POST …/pause and …/resume set alert_rules.paused under If-Match
// with no new version; each change moves the ETag, appends alert_rule.pause or
// alert_rule.resume and notifies at commit; a repeat is unchanged (nothing written or notified);
// a stale ETag is 409 with the current rule; the rule and the list read paused.
func TestRulePauseResume(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			l := e.listen(t)
			uid := uidOf(create(t, h, specMap(t, nil)))
			want := e.org.String() + ":" + e.ruleID(t, uid)
			if p := l.Next(t, 5*time.Second); p != want {
				t.Fatalf("create NOTIFY %q", p)
			}
			if r := do(t, h, http.MethodPost, rulesPath+"/"+uid+"/pause", nil, ""); r.status != http.StatusPreconditionRequired {
				t.Fatalf("pause without If-Match: %d, want 428", r.status)
			}
			r := do(t, h, http.MethodPost, rulesPath+"/"+uid+"/pause", nil, `"1"`)
			rule, _ := r.body["rule"].(map[string]any)
			if r.status != http.StatusOK || r.body["changed"] != true || rule["paused"] != true || rule["etag"] != "2" || rule["version"] != float64(1) ||
				r.header.Get("ETag") != `"2"` {
				t.Fatalf("pause: %d %s", r.status, r.raw)
			}
			if p := l.Next(t, 5*time.Second); p != want {
				t.Fatalf("pause NOTIFY %q, want %q", p, want)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, "SELECT paused::text || '/' || etag || '/' || head_version FROM alert_rules WHERE uid = $1", uid); s != "true/2/1" {
				t.Fatalf("row paused/etag/version %s, want true/2/1", s)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, `SELECT count(*)::text || '/' || count(*) FILTER (WHERE resumed_at IS NULL)::text
				FROM rule_pause_spans s JOIN alert_rules a ON a.id = s.rule_id WHERE a.uid = $1`, uid); s != "1/1" {
				t.Fatalf("pause spans total/open %s, want 1/1", s)
			}
			r = do(t, h, http.MethodPost, rulesPath+"/"+uid+"/pause", nil, `"2"`)
			if rule, _ := r.body["rule"].(map[string]any); r.status != http.StatusOK || r.body["changed"] != false || rule["etag"] != "2" {
				t.Fatalf("repeated pause: %d %s, want unchanged", r.status, r.raw)
			}
			r = do(t, h, http.MethodPost, rulesPath+"/"+uid+"/resume", nil, `"1"`)
			if cur, _ := r.body["current"].(map[string]any); r.status != http.StatusConflict || cur["paused"] != true || cur["etag"] != "2" {
				t.Fatalf("stale resume: %d %s, want 409 with the paused rule", r.status, r.raw)
			}
			if p := l.Next(t, 500*time.Millisecond); p != "" {
				t.Fatalf("NOTIFY %q after an unchanged pause and a 409, want none", p)
			}
			if r := do(t, h, http.MethodGet, rulesPath+"/"+uid, nil, ""); r.body["paused"] != true || r.header.Get("ETag") != `"2"` {
				t.Fatalf("GET while paused: %s", r.raw)
			}
			if r := do(t, h, http.MethodGet, rulesPath, nil, ""); r.status != http.StatusOK {
				t.Fatalf("list: %d", r.status)
			} else if items, _ := r.body["items"].([]any); len(items) != 1 || items[0].(map[string]any)["paused"] != true {
				t.Fatalf("list while paused: %s", r.raw)
			}
			r = do(t, h, http.MethodPost, rulesPath+"/"+uid+"/resume", nil, `"2"`)
			if rule, _ := r.body["rule"].(map[string]any); r.status != http.StatusOK || r.body["changed"] != true || rule["paused"] != false || rule["etag"] != "3" {
				t.Fatalf("resume: %d %s", r.status, r.raw)
			}
			if p := l.Next(t, 5*time.Second); p != want {
				t.Fatalf("resume NOTIFY %q", p)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, `SELECT count(*)::text || '/' || bool_and(s.resumed_at >= s.paused_at AND s.settled_at IS NULL)::text
				FROM rule_pause_spans s JOIN alert_rules a ON a.id = s.rule_id WHERE a.uid = $1`, uid); s != "1/true" {
				t.Fatalf("pause span after resume %s, want 1/true (resumed, not settled)", s)
			}
			// A save after a resume needs the moved ETag, and versions only count spec changes.
			if r := do(t, h, http.MethodPut, rulesPath+"/"+uid, envelope(specMap(t, func(m map[string]any) { m["severity"] = "SEV1" })), `"3"`); r.status != http.StatusOK {
				t.Fatalf("PUT after resume: %d %s", r.status, r.raw)
			} else if rule, _ := r.body["rule"].(map[string]any); rule["version"] != float64(2) || rule["etag"] != "4" || rule["paused"] != false {
				t.Fatalf("PUT after resume: %s", r.raw)
			}
			audit := storetest.QueryRows(t, e.db.SuperURL, `SELECT action, resource_id, coalesce(diff::text, 'NULL') FROM audit_events
				WHERE resource_kind = 'alert_rule' ORDER BY at`)
			if len(audit) != 4 || audit[1][0] != "alert_rule.pause" || audit[2][0] != "alert_rule.resume" || audit[3][0] != "alert_rule.update" ||
				audit[1][1] != uid || audit[2][1] != uid {
				t.Fatalf("audit %v, want create, pause, resume, update", audit)
			}
			for _, a := range audit[1:3] {
				if a[2] != `[{"op": "replace", "path": "/paused", "value": true}]` && a[2] != `[{"op": "replace", "path": "/paused", "value": false}]` {
					t.Errorf("%s diff %s, want one replace of /paused", a[0], a[2])
				}
			}
			if r := do(t, h, http.MethodPost, rulesPath+"/nosuchrule/pause", nil, `"1"`); r.status != http.StatusNotFound {
				t.Fatalf("pause of a missing rule: %d, want 404", r.status)
			}
		})
	}
}
