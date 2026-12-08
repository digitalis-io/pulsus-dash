package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// unit:rule-create-idempotency-key (#629): the create route's Idempotency-Key header.
func TestRuleCreateIdempotencyKey(t *testing.T) {
	body := validRuleBody(t)

	t.Run("key passed to the service", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, map[string]string{"Idempotency-Key": "draft-0f3a"})
		if r.status != http.StatusCreated || f.key != "draft-0f3a" {
			t.Fatalf("status %d key %q, want 201 and draft-0f3a", r.status, f.key)
		}
		if got := r.header.Get("Idempotent-Replayed"); got != "" {
			t.Fatalf("Idempotent-Replayed %q on a first create, want none", got)
		}
	})
	t.Run("no key", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, nil)
		if r.status != http.StatusCreated || f.key != "" {
			t.Fatalf("status %d key %q, want 201 and no key", r.status, f.key)
		}
	})
	t.Run("first create body as rendered", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, map[string]string{"Idempotency-Key": "k"})
		want, _ := renderRule(testRule())
		if r.status != http.StatusCreated || string(r.raw) != string(want) || r.header.Get("Content-Type") != "application/json" {
			t.Fatalf("status %d body %s, want 201 %s", r.status, r.raw, want)
		}
	})
	t.Run("replay 201 with the stored answer verbatim", func(t *testing.T) {
		stored := []byte(`{"uid":"r1","version":1,"etag":"3"}` + "\n")
		f := &fakeRules{rule: testRule(), replayed: true, replayBody: stored}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, map[string]string{"Idempotency-Key": "k"})
		if string(r.raw) != string(stored) {
			t.Fatalf("body %s, want the stored %s", r.raw, stored)
		}
		if r.status != http.StatusCreated || r.body["uid"] != "r1" || r.header.Get("ETag") != `"3"` ||
			r.header.Get("Location") != rulesPath+"/r1" || r.header.Get("Idempotent-Replayed") != "true" {
			t.Fatalf("status %d uid %v header %v, want 201 r1 with ETag, Location and Idempotent-Replayed", r.status, r.body["uid"], r.header)
		}
	})
	t.Run("reused key 422", func(t *testing.T) {
		f := &fakeRules{err: core.ErrIdempotencyKeyReused}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, map[string]string{"Idempotency-Key": "k"})
		code, msg, _ := errorOf(r)
		e, _ := r.body["error"].(map[string]any)
		h, _ := e["hint"].(map[string]any)
		if r.status != http.StatusUnprocessableEntity || code != "conflict" || msg != "Idempotency-Key was used with another request" ||
			h["reason"] != "idempotency_key_reused" {
			t.Fatalf("status %d code %q msg %q hint %v, want 422 conflict idempotency_key_reused", r.status, code, msg, h)
		}
	})
	t.Run("invalid key 400 without a call", func(t *testing.T) {
		for _, k := range []string{" ", "a b", "é", strings.Repeat("k", core.MaxIdempotencyKeyLen+1)} {
			f := &fakeRules{rule: testRule()}
			r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, map[string]string{"Idempotency-Key": k})
			code, _, _ := errorOf(r)
			e, _ := r.body["error"].(map[string]any)
			h, _ := e["hint"].(map[string]any)
			if r.status != http.StatusBadRequest || code != "invalid" || h["reason"] != "idempotency_key_invalid" || len(f.calls) != 0 {
				t.Errorf("key %q: status %d code %q hint %v calls %v, want 400 invalid and no call", k, r.status, code, h, f.calls)
			}
		}
	})
	t.Run("longest key accepted", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		k := strings.Repeat("~", core.MaxIdempotencyKeyLen)
		if r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, map[string]string{"Idempotency-Key": k}); r.status != http.StatusCreated || string(f.key) != k {
			t.Fatalf("status %d, want 201 with the key", r.status)
		}
	})
	t.Run("two keys 400", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		req := httptest.NewRequest(http.MethodPost, rulesPath, strings.NewReader(body))
		req.Header.Add("Idempotency-Key", "a")
		req.Header.Add("Idempotency-Key", "b")
		rec := httptest.NewRecorder()
		ruleServer(f).ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest || len(f.calls) != 0 {
			t.Fatalf("status %d calls %v, want 400 and no call", rec.Code, f.calls)
		}
	})
}

func TestIdempotencyKeyValid(t *testing.T) {
	for k, want := range map[core.IdempotencyKey]bool{
		"": false, "a": true, "!~": true, " ": false, "a\tb": false, "\x7f": false,
		"0b6f3c1e-7d0c-4c5a-9a59-2b8f8f0e6d41": true,
	} {
		if got := k.Valid(); got != want {
			t.Errorf("%q.Valid() = %v, want %v", k, got, want)
		}
	}
}
