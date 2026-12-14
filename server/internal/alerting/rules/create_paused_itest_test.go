//go:build itest

package rules

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-create-idempotency, paused rows (#627 §3.1): ?paused=true creates the rule paused in
// the same write, and the Idempotency-Key's request hash binds the flag.

// createPaused posts spec (with key when not "") and query and returns the answer.
func createPaused(t *testing.T, h http.Handler, spec []byte, key, query string) resp {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, rulesPath+query, bytes.NewReader(envelope(spec)))
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

// TestRuleCreatePaused: one create answers 201 paused at version 1, with the row paused, one open
// pause span, one alert_rule.create audit event and no alert_rule.pause, the list's state paused
// and one NOTIFY.
func TestRuleCreatePaused(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			l := e.listen(t)
			r := createPaused(t, h, specMap(t, nil), "", "?paused=true")
			if r.status != http.StatusCreated || r.body["paused"] != true || r.body["version"] != float64(1) {
				t.Fatalf("create paused: %d %s, want 201 paused at version 1", r.status, r.raw)
			}
			uid := uidOf(r)
			want := e.org.String() + ":" + e.ruleID(t, uid)
			if p := l.Next(t, 5*time.Second); p != want {
				t.Fatalf("create NOTIFY %q, want %q", p, want)
			}
			if p := l.Next(t, 300*time.Millisecond); p != "" {
				t.Fatalf("second NOTIFY %q, want one", p)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, "SELECT paused::text FROM alert_rules WHERE uid = $1", uid); s != "true" {
				t.Fatalf("alert_rules.paused %s, want true", s)
			}
			if s := storetest.QueryString(t, e.db.SuperURL, `SELECT count(*)::text || '/' || count(*) FILTER (WHERE resumed_at IS NULL)::text
				FROM rule_pause_spans s JOIN alert_rules a ON a.id = s.rule_id WHERE a.uid = $1`, uid); s != "1/1" {
				t.Fatalf("pause spans total/open %s, want 1/1", s)
			}
			audit := storetest.QueryRows(t, e.db.SuperURL, `SELECT action FROM audit_events WHERE resource_kind = 'alert_rule' ORDER BY at`)
			if len(audit) != 1 || audit[0][0] != "alert_rule.create" {
				t.Fatalf("audit %v, want one alert_rule.create", audit)
			}
			lr := do(t, h, http.MethodGet, rulesPath, nil, "")
			items, _ := lr.body["items"].([]any)
			if len(items) != 1 {
				t.Fatalf("list: %s, want one rule", lr.raw)
			}
			if it := items[0].(map[string]any); it["paused"] != true || it["state"] != "paused" {
				t.Fatalf("list item %v, want paused with state paused", it)
			}
		})
	}
}

// TestRuleCreatePausedKey: a key replays only with the same flag; the other flag is 422
// idempotency_key_reused; one rule per key.
func TestRuleCreatePausedKey(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			spec := specMap(t, nil)
			const k, l = "6c8f1d0e-1a2b-4c3d-8e4f-0a1b2c3d4e5f", "6c8f1d0e-1a2b-4c3d-8e4f-0a1b2c3d4e60"
			reused := func(r resp) bool {
				eb, _ := r.body["error"].(map[string]any)
				hint, _ := eb["hint"].(map[string]any)
				return r.status == http.StatusUnprocessableEntity && hint["reason"] == "idempotency_key_reused"
			}

			first := createPaused(t, h, spec, k, "?paused=true")
			if first.status != http.StatusCreated || first.body["paused"] != true {
				t.Fatalf("K paused: %d %s", first.status, first.raw)
			}
			again := createPaused(t, h, spec, k, "?paused=true")
			if again.status != http.StatusCreated || uidOf(again) != uidOf(first) || again.header.Get("Idempotent-Replayed") != "true" {
				t.Fatalf("K paused again: %d %v %s, want the replay of %s", again.status, again.header, again.raw, uidOf(first))
			}
			if r := createPaused(t, h, spec, k, ""); !reused(r) {
				t.Fatalf("K unpaused: %d %s, want 422 idempotency_key_reused", r.status, r.raw)
			}
			live := createPaused(t, h, spec, l, "")
			if live.status != http.StatusCreated || live.body["paused"] != false {
				t.Fatalf("L unpaused: %d %s", live.status, live.raw)
			}
			if r := createPaused(t, h, spec, l, "?paused=true"); !reused(r) {
				t.Fatalf("L paused: %d %s, want 422 idempotency_key_reused", r.status, r.raw)
			}
			if n := e.liveRules(t, uuid.UUID(e.org)); n != 2 {
				t.Fatalf("%d rules, want one per key (2)", n)
			}
		})
	}
}
