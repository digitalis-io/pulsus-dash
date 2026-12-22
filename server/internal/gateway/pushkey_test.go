package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// TestPushVapidKeyRoute (#662 §3.6): the organisation's 65-byte key as 87 base64url characters,
// revalidated by the browser on every use (#603); a disabled secret store is 503 secret_store_unconfigured; any
// other error, no dependency and no organisation are 503.
func TestPushVapidKeyRoute(t *testing.T) {
	org := core.OrgID{1}
	key := append([]byte{4}, bytes.Repeat([]byte{9}, 64)...)
	get := func(d Deps) (*httptest.ResponseRecorder, map[string]any) {
		w := httptest.NewRecorder()
		New(d).ServeHTTP(w, httptest.NewRequest(http.MethodGet, pushKeyRoute, nil))
		var body map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatalf("status %d body %q: %v", w.Code, w.Body.String(), err)
		}
		return w, body
	}
	var asked core.OrgID
	w, body := get(Deps{Org: org, PushKey: func(_ context.Context, o core.OrgID) ([]byte, error) { asked = o; return key, nil }})
	pk, _ := body["publicKey"].(string)
	if w.Code != http.StatusOK || pk != base64.RawURLEncoding.EncodeToString(key) || len(pk) != 87 || asked != org || len(body) != 1 {
		t.Errorf("200: %d %v (org %v)", w.Code, body, asked)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "private, no-cache" {
		t.Errorf("Cache-Control %q", cc)
	}
	reason := func(body map[string]any) string {
		e, _ := body["error"].(map[string]any)
		h, _ := e["hint"].(map[string]any)
		s, _ := h["reason"].(string)
		return s
	}
	w, body = get(Deps{Org: org, PushKey: func(context.Context, core.OrgID) ([]byte, error) {
		return nil, fmt.Errorf("wrapped: %w", secrets.ErrDisabled)
	}})
	if w.Code != http.StatusServiceUnavailable || reason(body) != "secret_store_unconfigured" {
		t.Errorf("disabled: %d %v", w.Code, body)
	}
	for name, d := range map[string]Deps{
		"error":   {Org: org, PushKey: func(context.Context, core.OrgID) ([]byte, error) { return nil, errors.New("boom") }},
		"nil":     {Org: org},
		"no org":  {PushKey: func(context.Context, core.OrgID) ([]byte, error) { return key, nil }},
		"bad key": {Org: org, PushKey: func(context.Context, core.OrgID) ([]byte, error) { return key[:64], nil }},
	} {
		w, body := get(d)
		if w.Code != http.StatusServiceUnavailable || reason(body) == "secret_store_unconfigured" {
			t.Errorf("%s: %d %v", name, w.Code, body)
		}
	}
}
