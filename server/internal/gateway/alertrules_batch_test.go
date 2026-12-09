package gateway

import (
	"bytes"
	"net/http"
	"slices"
	"strings"
	"testing"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

const batchPath = rulesPath + "/batch"

// batchBody is an AlertRuleBatch of n copies of the standalone fixture.
func batchBody(t *testing.T, n int) string {
	t.Helper()
	spec := strings.TrimPrefix(strings.TrimSuffix(validRuleBody(t), "}"), `{"spec":`)
	items := make([]string, n)
	for i := range items {
		items[i] = `{"spec":` + spec + `}`
	}
	return `{"rules":[` + strings.Join(items, ",") + `]}`
}

// unit:rule-batch-route (#527 §3.1): POST /alerting/rules/batch.
func TestRuleBatchRoute(t *testing.T) {
	key := map[string]string{"Idempotency-Key": "batch-0f3a"}
	t.Run("0 items 400 without a call", func(t *testing.T) {
		f := &fakeRules{}
		r := doRule(t, ruleServer(f), http.MethodPost, batchPath, `{"rules":[]}`, key)
		code, _, fields := errorOf(r)
		if r.status != http.StatusBadRequest || code != "invalid" || !slices.Equal(fields, []string{"/rules rule.batch.count"}) || len(f.calls) != 0 {
			t.Fatalf("status %d code %q fields %v calls %v, want 400 /rules rule.batch.count", r.status, code, fields, f.calls)
		}
	})
	t.Run("201 in request order", func(t *testing.T) {
		f := &fakeRules{}
		r := doRule(t, ruleServer(f), http.MethodPost, batchPath, batchBody(t, 3), key)
		if r.status != http.StatusCreated || f.key != "batch-0f3a" || len(f.specs) != 3 {
			t.Fatalf("status %d key %q specs %d: %s", r.status, f.key, len(f.specs), r.raw)
		}
		rules, _ := r.body["rules"].([]any)
		var uids []string
		for _, x := range rules {
			m, _ := x.(map[string]any)
			uids = append(uids, m["uid"].(string))
		}
		if !slices.Equal(uids, []string{"r1", "r2", "r3"}) {
			t.Fatalf("uids %v, want r1 r2 r3", uids)
		}
		if r.header.Get("ETag") != "" || r.header.Get("Location") != "" || r.header.Get("Idempotent-Replayed") != "" ||
			r.header.Get("Content-Type") != "application/json" {
			t.Fatalf("headers %v, want JSON without ETag, Location or Idempotent-Replayed", r.header)
		}
		if !bytes.Contains(f.specs[0], []byte(`"title"`)) {
			t.Fatalf("spec 0 %s, want the item's spec", f.specs[0])
		}
	})
	t.Run("replay header and body verbatim", func(t *testing.T) {
		stored := []byte(`{"rules":[{"uid":"r9"}]}` + "\n")
		f := &fakeRules{replayed: true, replayBody: stored}
		r := doRule(t, ruleServer(f), http.MethodPost, batchPath, batchBody(t, 1), key)
		if r.status != http.StatusCreated || !bytes.Equal(r.raw, stored) || r.header.Get("Idempotent-Replayed") != "true" {
			t.Fatalf("status %d body %s header %v, want 201 the stored body replayed", r.status, r.raw, r.header)
		}
	})
	t.Run("reused key 422", func(t *testing.T) {
		f := &fakeRules{err: core.ErrIdempotencyKeyReused}
		r := doRule(t, ruleServer(f), http.MethodPost, batchPath, batchBody(t, 2), key)
		code, _, _ := errorOf(r)
		e, _ := r.body["error"].(map[string]any)
		h, _ := e["hint"].(map[string]any)
		if r.status != http.StatusUnprocessableEntity || code != "conflict" || h["reason"] != "idempotency_key_reused" {
			t.Fatalf("status %d %s, want 422 idempotency_key_reused", r.status, r.raw)
		}
	})
	t.Run("replay forbidden 403 without rule data", func(t *testing.T) {
		for _, path := range []string{batchPath, rulesPath} {
			body := batchBody(t, 1)
			if path == rulesPath {
				body = validRuleBody(t)
			}
			f := &fakeRules{err: core.ErrIdempotencyReplayForbidden}
			r := doRule(t, ruleServer(f), http.MethodPost, path, body, key)
			code, _, fields := errorOf(r)
			e, _ := r.body["error"].(map[string]any)
			h, _ := e["hint"].(map[string]any)
			if r.status != http.StatusForbidden || code != "forbidden" || h["reason"] != "idempotency_replay_forbidden" || fields != nil ||
				r.body["rules"] != nil || r.body["uid"] != nil || r.header.Get("ETag") != "" {
				t.Fatalf("%s: status %d %s, want 403 idempotency_replay_forbidden", path, r.status, r.raw)
			}
		}
	})
	t.Run("spec pointer 400", func(t *testing.T) {
		f := &fakeRules{err: &rulespec.ValidationError{Fields: []rulespec.FieldError{{Pointer: "/rules/1/spec/title", MessageKey: "rule.title.required"}}}}
		r := doRule(t, ruleServer(f), http.MethodPost, batchPath, batchBody(t, 2), key)
		code, _, fields := errorOf(r)
		if r.status != http.StatusBadRequest || code != "invalid" || !slices.Equal(fields, []string{"/rules/1/spec/title rule.title.required"}) {
			t.Fatalf("status %d %s, want 400 /rules/1/spec/title", r.status, r.raw)
		}
	})
	t.Run("forbidden link pointer", func(t *testing.T) {
		f := &fakeRules{err: &core.ForbiddenError{Permission: core.PermBoardRead, Board: "b2", Pointer: "/rules/1/spec/links/0/board"}}
		r := doRule(t, ruleServer(f), http.MethodPost, batchPath, batchBody(t, 2), key)
		_, _, fields := errorOf(r)
		if r.status != http.StatusForbidden || !slices.Equal(fields, []string{"/rules/1/spec/links/0/board rule.links.board.forbidden"}) {
			t.Fatalf("status %d %s", r.status, r.raw)
		}
	})
	t.Run("invalid key 400 without a call", func(t *testing.T) {
		f := &fakeRules{}
		r := doRule(t, ruleServer(f), http.MethodPost, batchPath, batchBody(t, 1), map[string]string{"Idempotency-Key": "a b"})
		if r.status != http.StatusBadRequest || len(f.calls) != 0 {
			t.Fatalf("status %d calls %v, want 400 and no call", r.status, f.calls)
		}
	})
	t.Run("no key passes none", func(t *testing.T) {
		f := &fakeRules{}
		if r := doRule(t, ruleServer(f), http.MethodPost, batchPath, batchBody(t, 1), nil); r.status != http.StatusCreated || f.key != "" {
			t.Fatalf("status %d key %q", r.status, f.key)
		}
	})
}
