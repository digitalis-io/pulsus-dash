package gateway

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeLibrary is a scripted core.NotificationTemplates: err, when set, is returned by every method.
type fakeLibrary struct {
	mu      sync.Mutex
	calls   []string
	err     error
	tpl     core.NotificationTemplate
	ifMatch core.TemplateTag
	body    string
}

func (f *fakeLibrary) record(call string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
}

func (f *fakeLibrary) ListNotificationTemplates(context.Context, *core.RequestCtx) ([]core.NotificationTemplateSummary, error) {
	f.record("list")
	return []core.NotificationTemplateSummary{f.tpl.NotificationTemplateSummary}, f.err
}

func (f *fakeLibrary) GetNotificationTemplate(_ context.Context, _ *core.RequestCtx, name string) (core.NotificationTemplate, error) {
	f.record("get " + name)
	return f.tpl, f.err
}

func (f *fakeLibrary) CreateNotificationTemplate(_ context.Context, _ *core.RequestCtx, name, body string) (core.NotificationTemplate, error) {
	f.record("create " + name)
	f.body = body
	return f.tpl, f.err
}

func (f *fakeLibrary) SaveNotificationTemplate(_ context.Context, _ *core.RequestCtx, name string, ifMatch core.TemplateTag, body string) (core.NotificationTemplateSaveResult, error) {
	f.record("save " + name)
	f.ifMatch, f.body = ifMatch, body
	return core.NotificationTemplateSaveResult{Changed: true, Template: f.tpl}, f.err
}

func (f *fakeLibrary) DeleteNotificationTemplate(_ context.Context, _ *core.RequestCtx, name string, ifMatch core.TemplateTag) error {
	f.record("delete " + name)
	f.ifMatch = ifMatch
	return f.err
}

var testTemplateID = uuid.MustParse("0193f0a0-0000-7000-8000-00000000abcd")

func testTemplate() core.NotificationTemplate {
	at := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	return core.NotificationTemplate{NotificationTemplateSummary: core.NotificationTemplateSummary{Name: "footer", ID: testTemplateID, Version: 2,
		Bytes: 40, Defines: []string{"footer.sig"}, UpdatedAt: at}, Body: `{{ define "footer.sig" }}x{{ end }}`, Calls: []string{},
		UsedBy: core.TemplateRefs{ContactPoints: []string{"pager"}, Templates: []string{}}, CreatedAt: at}
}

const ntPath = "/api/dash/v1/alerting/notification-templates"

// TestNotificationTemplateRoutes (ADR-0015, #628 §3.5): the five routes' statuses, shapes and
// headers as the OpenAPI document declares them; strict bodies and If-Match.
func TestNotificationTemplateRoutes(t *testing.T) {
	tag := `"` + testTemplateID.String() + `.2"`
	server := func(f *fakeLibrary) http.Handler { return New(Deps{NotificationTemplates: f, Org: core.OrgID{1}}) }

	t.Run("happy paths", func(t *testing.T) {
		f := &fakeLibrary{tpl: testTemplate()}
		h := server(f)
		r := doRule(t, h, http.MethodGet, ntPath, "", nil)
		if r.status != http.StatusOK {
			t.Fatalf("list: %d %s", r.status, r.raw)
		}
		validAgainst(t, "NotificationTemplateList", r.raw)
		r = doRule(t, h, http.MethodPost, ntPath, `{"name":"footer","body":"x"}`, nil)
		if r.status != http.StatusCreated || r.header.Get("ETag") != tag || r.header.Get("Location") != ntPath+"/footer" || r.body["etag"] != tag {
			t.Errorf("create: %d ETag %q Location %q %s", r.status, r.header.Get("ETag"), r.header.Get("Location"), r.raw)
		}
		validAgainst(t, "NotificationTemplate", r.raw)
		if f.body != "x" {
			t.Errorf("create body %q", f.body)
		}
		r = doRule(t, h, http.MethodGet, ntPath+"/footer", "", nil)
		if r.status != http.StatusOK || r.header.Get("ETag") != tag {
			t.Errorf("get: %d %q", r.status, r.header.Get("ETag"))
		}
		validAgainst(t, "NotificationTemplate", r.raw)
		r = doRule(t, h, http.MethodPut, ntPath+"/footer", `{"body":"y"}`, map[string]string{"If-Match": tag})
		if r.status != http.StatusOK || r.header.Get("ETag") != tag || r.body["changed"] != true || f.ifMatch != (core.TemplateTag{ID: testTemplateID, Version: 2}) {
			t.Errorf("put: %d %s, if-match %+v", r.status, r.raw, f.ifMatch)
		}
		validAgainst(t, "NotificationTemplateSaveResult", r.raw)
		if r = doRule(t, h, http.MethodDelete, ntPath+"/footer", "", map[string]string{"If-Match": tag}); r.status != http.StatusNoContent || len(r.raw) != 0 {
			t.Errorf("delete: %d %s", r.status, r.raw)
		}
	})

	t.Run("refused requests", func(t *testing.T) {
		f := &fakeLibrary{tpl: testTemplate()}
		h := server(f)
		for _, tc := range []struct {
			name, method, path, body string
			header                   map[string]string
			status                   int
		}{
			{"wrong-case member", http.MethodPost, ntPath, `{"Name":"footer","body":"x"}`, nil, http.StatusBadRequest},
			{"unknown member", http.MethodPost, ntPath, `{"name":"footer","body":"x","extra":1}`, nil, http.StatusBadRequest},
			{"trailing data", http.MethodPost, ntPath, `{"name":"footer","body":"x"} {}`, nil, http.StatusBadRequest},
			{"not an object", http.MethodPost, ntPath, `[]`, nil, http.StatusBadRequest},
			{"too large", http.MethodPost, ntPath, `{"name":"footer","body":"` + strings.Repeat("x", 161<<10) + `"}`, nil, http.StatusRequestEntityTooLarge},
			{"no If-Match", http.MethodPut, ntPath + "/footer", `{"body":"x"}`, nil, http.StatusPreconditionRequired},
			{"weak If-Match", http.MethodPut, ntPath + "/footer", `{"body":"x"}`, map[string]string{"If-Match": `W/"1"`}, http.StatusBadRequest},
			{"version-only If-Match", http.MethodDelete, ntPath + "/footer", "", map[string]string{"If-Match": `"1"`}, http.StatusBadRequest},
			{"no If-Match on delete", http.MethodDelete, ntPath + "/footer", "", nil, http.StatusPreconditionRequired},
			{"bad name", http.MethodGet, ntPath + "/a%20b", "", nil, http.StatusNotFound},
		} {
			r := doRule(t, h, tc.method, tc.path, tc.body, tc.header)
			if r.status != tc.status {
				t.Errorf("%s: %d %s, want %d", tc.name, r.status, r.raw, tc.status)
			}
			if tc.status == http.StatusBadRequest {
				if _, _, fields := errorOf(r); len(fields) != 1 || !strings.HasSuffix(fields[0], " template.schema.invalid") {
					t.Errorf("%s: fields %v, want template.schema.invalid", tc.name, fields)
				}
			}
		}
		if len(f.calls) != 0 {
			t.Errorf("refused requests reached the service: %v", f.calls)
		}
	})

	t.Run("service errors", func(t *testing.T) {
		cur := testTemplate()
		for _, tc := range []struct {
			name   string
			err    error
			status int
			check  func(t *testing.T, r ruleResp)
		}{
			{"exists", &core.NotificationTemplateConflictError{Reason: core.TemplateConflictExists}, http.StatusConflict, func(t *testing.T, r ruleResp) {
				if hintReason(r) != "template_exists" {
					t.Errorf("reason %q", hintReason(r))
				}
			}},
			{"stale", &core.NotificationTemplateConflictError{Reason: core.TemplateConflictStale, Current: &cur}, http.StatusConflict, func(t *testing.T, r ruleResp) {
				validAgainst(t, "NotificationTemplateConflict", r.raw)
				if hintReason(r) != "stale" {
					t.Errorf("reason %q", hintReason(r))
				}
			}},
			{"in use", &core.NotificationTemplateConflictError{Reason: core.TemplateConflictInUse,
				Refs: &core.TemplateRefs{ContactPoints: []string{"pager"}}}, http.StatusConflict, func(t *testing.T, r ruleResp) {
				e, _ := r.body["error"].(map[string]any)
				h, _ := e["hint"].(map[string]any)
				refs, _ := h["refs"].(map[string]any)
				cps, _ := refs["contactPoints"].([]any)
				ts, ok := refs["templates"].([]any)
				if hintReason(r) != "template_in_use" || len(cps) != 1 || cps[0] != "pager" || !ok || len(ts) != 0 {
					t.Errorf("in use: %s", r.raw)
				}
				validAgainst(t, "ErrorEnvelope", r.raw)
			}},
			{"invalid", &core.FieldsError{Fields: []core.FieldIssue{{Pointer: "/name", Key: "template.name.reserved"}, {Pointer: "/body", Key: "template.body.invalid"}}},
				http.StatusUnprocessableEntity, func(t *testing.T, r ruleResp) {
					if _, _, fields := errorOf(r); strings.Join(fields, ",") != "/body template.body.invalid,/name template.name.reserved" {
						t.Errorf("fields %v, want sorted by pointer", fields)
					}
				}},
			{"not found", core.ErrNotFound, http.StatusNotFound, nil},
			{"store", context.DeadlineExceeded, http.StatusServiceUnavailable, nil},
		} {
			f := &fakeLibrary{tpl: testTemplate(), err: tc.err}
			r := doRule(t, server(f), http.MethodPut, ntPath+"/footer", `{"body":"x"}`, map[string]string{"If-Match": tag})
			if r.status != tc.status {
				t.Errorf("%s: %d %s, want %d", tc.name, r.status, r.raw, tc.status)
				continue
			}
			if r.header.Get("ETag") != "" || strings.Contains(string(r.raw), `"body":"x"`) {
				t.Errorf("%s: an error answer carries the ETag or the submitted body: %s", tc.name, r.raw)
			}
			if tc.check != nil {
				tc.check(t, r)
			}
		}
	})

	t.Run("unavailable", func(t *testing.T) {
		if r := doRule(t, New(Deps{Org: core.OrgID{1}}), http.MethodGet, ntPath, "", nil); r.status != http.StatusServiceUnavailable {
			t.Errorf("no service: %d", r.status)
		}
	})
}

// TestNotificationTemplateETagEcho (#628 review r1 #1): the JSON etag of a list item and of a
// stale conflict's current entry is the strong header tag, usable verbatim as If-Match.
func TestNotificationTemplateETagEcho(t *testing.T) {
	cur := testTemplate()
	header := `"` + testTemplateID.String() + `.2"`
	l := doRule(t, New(Deps{NotificationTemplates: &fakeLibrary{tpl: testTemplate()}, Org: core.OrgID{1}}), http.MethodGet, ntPath, "", nil)
	items, _ := l.body["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("list: %s", l.raw)
	}
	fromList, _ := items[0].(map[string]any)["etag"].(string)
	stale := &fakeLibrary{tpl: testTemplate(), err: &core.NotificationTemplateConflictError{Reason: core.TemplateConflictStale, Current: &cur}}
	c := doRule(t, New(Deps{NotificationTemplates: stale, Org: core.OrgID{1}}), http.MethodPut, ntPath+"/footer", `{"body":"x"}`, map[string]string{"If-Match": header})
	current, _ := c.body["current"].(map[string]any)
	fromConflict, _ := current["etag"].(string)
	for name, tag := range map[string]string{"list": fromList, "conflict": fromConflict} {
		if tag != header {
			t.Errorf("%s etag %q, want the header's %q", name, tag, header)
		}
		f := &fakeLibrary{tpl: testTemplate()}
		h := New(Deps{NotificationTemplates: f, Org: core.OrgID{1}})
		if r := doRule(t, h, http.MethodPut, ntPath+"/footer", `{"body":"y"}`, map[string]string{"If-Match": tag}); r.status != http.StatusOK {
			t.Errorf("%s etag as If-Match on PUT: %d %s", name, r.status, r.raw)
		}
		if r := doRule(t, h, http.MethodDelete, ntPath+"/footer", "", map[string]string{"If-Match": tag}); r.status != http.StatusNoContent {
			t.Errorf("%s etag as If-Match on DELETE: %d %s", name, r.status, r.raw)
		}
	}
}
