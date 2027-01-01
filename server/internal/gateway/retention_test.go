package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeRetention is a scripted RetentionPolicies: Set validates as the service does, then
// answers err when set.
type fakeRetention struct {
	err   error
	calls []string
	class int64
}

func (f *fakeRetention) Get(context.Context, *core.RequestCtx) ([]core.RetentionPolicy, error) {
	f.calls = append(f.calls, "get")
	if f.err != nil {
		return nil, f.err
	}
	at := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	return []core.RetentionPolicy{
		{Domain: core.RetentionAlertHistory, Class: 6, Floor: time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC), ChangedAt: &at, Converging: true},
		{Domain: core.RetentionEvalHealth, Class: 30, Floor: time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)},
	}, nil
}

func (f *fakeRetention) Set(_ context.Context, _ *core.RequestCtx, d core.RetentionDomain, class int64, confirm string) (core.RetentionPolicy, bool, error) {
	f.calls = append(f.calls, "set")
	f.class = class
	spec, err := core.RetentionSpec(d)
	if err == nil {
		err = spec.CheckClass(class)
	}
	if err == nil {
		err = f.err
	}
	if err == nil && d == core.RetentionAudit && confirm != "37@1764547200000" {
		err = fmt.Errorf("wrapped: %w", &core.RetentionConfirmError{Confirm: "37@1764547200000", Floor: time.Date(2025, 12, 1, 0, 0, 0, 0, time.UTC), Entries: 1_000_000, More: true})
	}
	if err != nil {
		return core.RetentionPolicy{}, false, err
	}
	return core.RetentionPolicy{Domain: d, Class: class, Floor: time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)}, true, nil
}

func doRetention(t *testing.T, f RetentionPolicies, method, path, body string) (int, map[string]any) {
	t.Helper()
	h := New(Deps{Retention: f, Org: core.OrgID{1}})
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func errorFields(body map[string]any) []string {
	e, _ := body["error"].(map[string]any)
	fs, _ := e["fields"].([]any)
	var out []string
	for _, f := range fs {
		m, _ := f.(map[string]any)
		out = append(out, fmt.Sprint(m["pointer"], " ", m["message_key"]))
	}
	return out
}

// TestRetentionRoutes (T11-009, plan #641 §3.4, #667): the GET shape (eval_health offers 30 and
// 90 days); PUT 200, eval_health 90 included; a string class, an extra key or a class not offered
// 400; an unknown domain 404; an oversized body 413; a service error or no service 503.
func TestRetentionRoutes(t *testing.T) {
	const route = "/api/dash/v1/retention"
	f := &fakeRetention{}
	st, body := doRetention(t, f, http.MethodGet, route, "")
	if st != http.StatusOK {
		t.Fatalf("GET = %d, want 200", st)
	}
	b, _ := json.Marshal(body)
	want := `{"domains":[{"changedAt":"2026-12-01T00:00:00Z","class":6,"classes":[3,6,13,25,37],"converging":true,"default":13,"domain":"alert_history","floor":"2026-06-01T00:00:00Z","unit":"month"},` +
		`{"class":30,"classes":[30,90],"converging":false,"default":30,"domain":"eval_health","floor":"2026-11-01T00:00:00Z","unit":"day"}]}`
	if string(b) != want {
		t.Errorf("GET body %s,\nwant %s", b, want)
	}
	if st, body := doRetention(t, f, http.MethodPut, route+"/alert_history", `{"class":6}`); st != http.StatusOK || body["changed"] != true || f.class != 6 {
		t.Errorf("PUT 6 = %d %v, want 200 changed", st, body)
	}
	if st, body := doRetention(t, f, http.MethodPut, route+"/eval_health", `{"class":90}`); st != http.StatusOK || body["changed"] != true || f.class != 90 {
		t.Errorf("PUT eval_health 90 = %d %v, want 200 changed (#667)", st, body)
	}
	for _, tc := range []struct {
		name, path, body string
		status           int
		field            string
	}{
		{"string class", "/alert_history", `{"class":"6"}`, http.StatusBadRequest, "/class retention.class.invalid"},
		{"extra key", "/alert_history", `{"class":6,"x":1}`, http.StatusBadRequest, "/x retention.schema.invalid"},
		{"class not offered", "/alert_history", `{"class":7}`, http.StatusBadRequest, "/class retention.class.invalid"},
		{"eval_health class not offered", "/eval_health", `{"class":60}`, http.StatusBadRequest, "/class retention.class.invalid"},
		{"unknown domain", "/anomaly", `{"class":13}`, http.StatusNotFound, " retention.domain.unknown"},
		{"too large", "/alert_history", `{"class":6,"pad":"` + strings.Repeat("x", 2048) + `"}`, http.StatusRequestEntityTooLarge, ""},
	} {
		st, body := doRetention(t, f, http.MethodPut, route+tc.path, tc.body)
		if st != tc.status {
			t.Errorf("%s: %d, want %d (%v)", tc.name, st, tc.status, body)
			continue
		}
		if tc.field != "" {
			if fs := errorFields(body); len(fs) != 1 || fs[0] != tc.field {
				t.Errorf("%s: fields %v, want [%s]", tc.name, fs, tc.field)
			}
		}
	}
	// A shorter time for the audit log asks first, with what goes.
	st, body = doRetention(t, f, http.MethodPut, route+"/audit", `{"class":13}`)
	b, _ = json.Marshal(body)
	if want := `{"error":{"code":"conflict","hint":{"back_days":7,"confirm":"37@1764547200000","entries":1000000,"floor":"2025-12-01T00:00:00Z","more":true,"reason":"retention.audit.confirm"},"message":"entries of the audit log would go: send hint.confirm as \"confirm\" to do it"}}`; st != http.StatusConflict || string(b) != want {
		t.Errorf("PUT audit without confirm = %d %s, want %s", st, b, want)
	}
	f.err = fmt.Errorf("wrapped: %w", &core.RetentionChangedError{Class: 13})
	st, body = doRetention(t, f, http.MethodPut, route+"/audit", `{"class":25,"confirm":"37@1764547200000"}`)
	b, _ = json.Marshal(body)
	if want := `{"error":{"code":"conflict","hint":{"class":13,"reason":"retention.audit.changed"},"message":"the audit log is kept for another time than the one that was confirmed"}}`; st != http.StatusConflict || string(b) != want {
		t.Errorf("PUT audit with the confirm for another class = %d %s, want %s", st, b, want)
	}
	f.err = nil
	if st, body := doRetention(t, f, http.MethodPut, route+"/audit", `{"class":13,"confirm":"37@1764547200000"}`); st != http.StatusOK || body["changed"] != true {
		t.Errorf("PUT audit with confirm = %d %v", st, body)
	}
	if st, _ := doRetention(t, f, http.MethodPut, route+"/audit", `{"class":13,"confirm":true}`); st != http.StatusBadRequest {
		t.Errorf("a confirm that names nothing = %d, want 400", st)
	}
	if st, _ := doRetention(t, f, http.MethodPut, route+"/audit", `{"class":13,"confirm":"25@1764547200000"}`); st != http.StatusConflict {
		t.Errorf("the confirm of something else = %d, want 409", st)
	}
	failing := &fakeRetention{err: errors.New("store down")}
	if st, _ := doRetention(t, failing, http.MethodPut, route+"/alert_history", `{"class":6}`); st != http.StatusServiceUnavailable {
		t.Errorf("PUT with a failing service = %d, want 503", st)
	}
	if st, _ := doRetention(t, failing, http.MethodGet, route, ""); st != http.StatusServiceUnavailable {
		t.Errorf("GET with a failing service = %d, want 503", st)
	}
	if st, _ := doRetention(t, nil, http.MethodGet, route, ""); st != http.StatusServiceUnavailable {
		t.Errorf("GET without a service = %d, want 503", st)
	}
}

// TestRetentionPermissionDeclared (T18): the two retention operations are in the spec with
// x-permission retention.write.
func TestRetentionPermissionDeclared(t *testing.T) {
	b, err := os.ReadFile("../../../api/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]struct {
			OperationID string `yaml:"operationId"`
			Permission  string `yaml:"x-permission"`
		} `yaml:"paths"`
	}
	if err := yaml.Unmarshal(b, &spec); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"getRetention": "GET /api/dash/v1/retention", "putRetention": "PUT /api/dash/v1/retention/{domain}"}
	found := map[string]bool{}
	for path, ops := range spec.Paths {
		for method, op := range ops {
			w, ok := want[op.OperationID]
			if !ok {
				continue
			}
			found[op.OperationID] = true
			if got := strings.ToUpper(method) + " " + path; got != w || op.Permission != "retention.write" {
				t.Errorf("%s: %s %q, want %s retention.write", op.OperationID, got, op.Permission, w)
			}
		}
	}
	for id := range want {
		if !found[id] {
			t.Errorf("operation %s is not in the spec", id)
		}
	}
}
