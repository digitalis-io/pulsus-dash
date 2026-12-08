//go:build itest

package rules

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-create-idempotency (#629): a create with an Idempotency-Key, retried after its
// response was lost, makes one rule.

// createKeyed posts spec with key and returns the answer.
func createKeyed(t *testing.T, h http.Handler, spec []byte, key string) resp {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, rulesPath, bytes.NewReader(envelope(spec)))
	req.Header.Set("Idempotency-Key", key)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := resp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

func (e *env) liveRules(t *testing.T, org uuid.UUID) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rules WHERE org_id = $1 AND deleted_at IS NULL", org)
}

func (e *env) createAudits(t *testing.T) int64 {
	t.Helper()
	return storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM audit_events WHERE action = 'alert_rule.create'")
}

func TestRuleCreateIdempotency(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			spec := specMap(t, nil)
			const key = "0b6f3c1e-7d0c-4c5a-9a59-2b8f8f0e6d41"

			// The first create commits; its response is dropped.
			first := createKeyed(t, h, spec, key)
			if first.status != http.StatusCreated {
				t.Fatalf("first POST: %d %s", first.status, first.raw)
			}
			l := e.listen(t)
			// The retry: the same key and the same spec (another member order) answer the rule.
			reordered, err := os.ReadFile("../../../../wire/fixtures/alert-rule-spec/valid-standalone.json")
			if err != nil {
				t.Fatal(err)
			}
			retry := createKeyed(t, h, reordered, key)
			if retry.status != http.StatusCreated || uidOf(retry) != uidOf(first) || uidOf(retry) == "" {
				t.Fatalf("retry: %d uid %q, want 201 with the first uid %q: %s", retry.status, uidOf(retry), uidOf(first), retry.raw)
			}
			if retry.header.Get("Idempotent-Replayed") != "true" || retry.header.Get("ETag") != `"1"` ||
				retry.header.Get("Location") != rulesPath+"/"+uidOf(first) {
				t.Fatalf("retry headers %v, want Idempotent-Replayed, ETag \"1\" and the first Location", retry.header)
			}
			if !bytes.Equal(retry.raw, first.raw) {
				t.Fatalf("retry body %s, want the first answer verbatim %s", retry.raw, first.raw)
			}
			if first.header.Get("Idempotent-Replayed") != "" {
				t.Fatalf("first create marked replayed")
			}
			if n := e.liveRules(t, uuid.UUID(e.org)); n != 1 {
				t.Fatalf("%d rules, want 1", n)
			}
			if n := e.createAudits(t); n != 1 {
				t.Fatalf("%d alert_rule.create audit events, want 1", n)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_versions"); n != 1 {
				t.Fatalf("%d versions, want 1", n)
			}
			if p := l.Next(t, 300*time.Millisecond); p != "" {
				t.Fatalf("NOTIFY %q on a replay, want none", p)
			}

			// The same key with another spec: 422, nothing written.
			other := specMap(t, func(m map[string]any) { m["severity"] = "SEV1" })
			before := e.counts(t)
			r := createKeyed(t, h, other, key)
			ebody, _ := r.body["error"].(map[string]any)
			hint, _ := ebody["hint"].(map[string]any)
			if r.status != http.StatusUnprocessableEntity || ebody["code"] != "conflict" || hint["reason"] != "idempotency_key_reused" {
				t.Fatalf("other spec: %d %s, want 422 idempotency_key_reused", r.status, r.raw)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("rows %v after a 422, want %v", after, before)
			}

			// Another key creates another rule; no key always creates.
			if r := createKeyed(t, h, spec, "another-key"); r.status != http.StatusCreated || uidOf(r) == uidOf(first) {
				t.Fatalf("another key: %d uid %q", r.status, uidOf(r))
			}
			create(t, h, spec)
			if n := e.liveRules(t, uuid.UUID(e.org)); n != 3 {
				t.Fatalf("%d rules, want 3", n)
			}

			// The key is the organisation's: org B's same key creates B's own rule.
			orgB := e.newOrg(t, "org-b")
			rb := createKeyed(t, handler(e.svc, orgB), spec, key)
			if rb.status != http.StatusCreated || uidOf(rb) == "" || storetest.QueryInt(t, e.db.SuperURL,
				"SELECT count(*) FROM alert_rules WHERE org_id = $1", uuid.UUID(orgB)) != 1 {
				t.Fatalf("org B: %d %s, want its own rule", rb.status, rb.raw)
			}

			// A replay after an edit: the original 201 answer (version 1, ETag "1"), not the head.
			edited := specMap(t, func(m map[string]any) { m["for"] = "10m" })
			if r := do(t, h, http.MethodPut, rulesPath+"/"+uidOf(first), envelope(edited), `"1"`); r.status != http.StatusOK || r.header.Get("ETag") != `"2"` {
				t.Fatalf("PUT: %d %s", r.status, r.raw)
			}
			before = e.counts(t)
			r = createKeyed(t, h, spec, key)
			if r.status != http.StatusCreated || !bytes.Equal(r.raw, first.raw) || r.header.Get("ETag") != `"1"` ||
				r.header.Get("Location") != rulesPath+"/"+uidOf(first) || r.header.Get("Idempotent-Replayed") != "true" {
				t.Fatalf("replay after an edit: %d %v %s, want the first answer %s", r.status, r.header, r.raw, first.raw)
			}
			if after := e.counts(t); after != before {
				t.Fatalf("rows %v after a replay, want %v", after, before)
			}

			// A replay after a delete: still the original 201 answer.
			if r := do(t, h, http.MethodDelete, rulesPath+"/"+uidOf(first), nil, `"2"`); r.status != http.StatusNoContent {
				t.Fatalf("DELETE: %d %s", r.status, r.raw)
			}
			r = createKeyed(t, h, spec, key)
			if r.status != http.StatusCreated || !bytes.Equal(r.raw, first.raw) || r.header.Get("ETag") != `"1"` ||
				r.header.Get("Idempotent-Replayed") != "true" {
				t.Fatalf("replay after a delete: %d %v %s, want the first answer %s", r.status, r.header, r.raw, first.raw)
			}
			if n := e.liveRules(t, uuid.UUID(e.org)); n != 2 {
				t.Fatalf("%d live rules after the delete and its replay, want 2", n)
			}

			// After 24 h the key is free again: a new rule, and the expired row is replaced.
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rule_idempotency SET created_at = now() - interval '24 hours 1 second' WHERE idem_key = $1 AND org_id = $2",
				key, uuid.UUID(e.org))
			r = createKeyed(t, h, other, key)
			if r.status != http.StatusCreated || uidOf(r) == uidOf(first) || r.header.Get("Idempotent-Replayed") != "" {
				t.Fatalf("expired key: %d %s, want a new rule", r.status, r.raw)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_idempotency WHERE idem_key = $1 AND org_id = $2 AND created_at > now() - interval '1 hour'",
				key, uuid.UUID(e.org)); n != 1 {
				t.Fatalf("%d fresh rows for the key, want 1", n)
			}
			// A keyed create prunes the organisation's other expired keys.
			storetest.Exec(t, e.db.SuperURL, "UPDATE alert_rule_idempotency SET created_at = now() - interval '25 hours' WHERE idem_key = 'another-key'")
			if r := createKeyed(t, h, spec, "third-key"); r.status != http.StatusCreated {
				t.Fatalf("third key: %d", r.status)
			}
			if n := storetest.QueryInt(t, e.db.SuperURL, "SELECT count(*) FROM alert_rule_idempotency WHERE idem_key = 'another-key'"); n != 0 {
				t.Fatalf("%d expired rows left, want 0", n)
			}
		})
	}
}

// Concurrent creates with one key make one rule, and every answer carries its uid.
func TestRuleCreateIdempotencyConcurrent(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newEnv(t, c)
			h := handler(e.svc, e.org)
			spec := specMap(t, nil)
			const n = 8
			out := make([]resp, n)
			var wg sync.WaitGroup
			for i := range n {
				wg.Add(1)
				go func() {
					defer wg.Done()
					out[i] = createKeyed(t, h, spec, "same-key")
				}()
			}
			wg.Wait()
			replayed := 0
			for i, r := range out {
				if r.status != http.StatusCreated || uidOf(r) != uidOf(out[0]) || !bytes.Equal(r.raw, out[0].raw) {
					t.Fatalf("answer %d: %d uid %q, want 201 %q: %s", i, r.status, uidOf(r), uidOf(out[0]), r.raw)
				}
				if r.header.Get("Idempotent-Replayed") == "true" {
					replayed++
				}
			}
			if replayed != n-1 {
				t.Fatalf("%d replays, want %d", replayed, n-1)
			}
			if got := e.liveRules(t, uuid.UUID(e.org)); got != 1 {
				t.Fatalf("%d rules, want 1", got)
			}
			if got := e.createAudits(t); got != 1 {
				t.Fatalf("%d create audit events, want 1", got)
			}
		})
	}
}
