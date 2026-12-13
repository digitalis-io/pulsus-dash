package gateway

import (
	"context"
	"net/http"
	"slices"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/ruleyaml"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The export route (#672 §3.3) over the scripted service.

func (f *fakeRules) ExportRules(_ context.Context, rc *core.RequestCtx, filter core.RuleFilter) (core.RuleExport, error) {
	f.record("export", rc)
	f.filter = filter
	return f.export, f.err
}

func exportDocs() []core.RuleExportDoc {
	return []core.RuleExportDoc{
		{UID: "a-rule", Folder: "root", Spec: []byte(`{"title":"A","labels":{"b":"2","a":"1"}}`)},
		{UID: "b-rule", Folder: "ops", Spec: []byte(`{"title":"B"}`)},
	}
}

func TestExportRoute(t *testing.T) {
	f := &fakeRules{export: core.RuleExport{Docs: exportDocs(), Count: 2}}
	h := ruleServer(f)
	r := doRule(t, h, http.MethodGet, rulesPath+"/export?team=a&link=linked", "", nil)
	if r.status != http.StatusOK {
		t.Fatalf("export: %d %s", r.status, r.raw)
	}
	if got := r.header.Get("Content-Type"); got != "application/yaml; charset=utf-8" {
		t.Errorf("Content-Type %q", got)
	}
	if got := r.header.Get("Content-Disposition"); got != `attachment; filename="alert-rules.yaml"` {
		t.Errorf("Content-Disposition %q", got)
	}
	var docs []ruleyaml.Doc
	for _, d := range exportDocs() {
		docs = append(docs, ruleyaml.Doc{UID: d.UID, Folder: d.Folder, Spec: d.Spec})
	}
	want, err := ruleyaml.Stream(docs)
	if err != nil {
		t.Fatal(err)
	}
	if len(want) == 0 || string(r.raw) != string(want) {
		t.Errorf("body:\n%s\nwant:\n%s", r.raw, want)
	}
	if f.filter.Team != "a" || f.filter.Link != core.LinkLinked || f.filter.Limit != 0 || f.filter.After != nil {
		t.Errorf("filter %+v", f.filter)
	}
	if !slices.Contains(f.calls, "export") {
		t.Errorf("calls %v", f.calls)
	}

	// No rules: 200 with an empty body.
	f2 := &fakeRules{}
	r = doRule(t, ruleServer(f2), http.MethodGet, rulesPath+"/export", "", nil)
	if r.status != http.StatusOK || len(r.raw) != 0 || r.header.Get("Content-Type") != "application/yaml; charset=utf-8" {
		t.Errorf("empty export: %d %q %q", r.status, r.raw, r.header.Get("Content-Type"))
	}
}

func TestExportRouteRefusals(t *testing.T) {
	hintOf := func(r ruleResp) map[string]any {
		e, _ := r.body["error"].(map[string]any)
		h, _ := e["hint"].(map[string]any)
		return h
	}

	f := &fakeRules{export: core.RuleExport{Count: 812}}
	r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/export", "", nil)
	code, _, _ := errorOf(r)
	h := hintOf(r)
	if r.status != http.StatusUnprocessableEntity || code != "too_broad" || h["reason"] != "export.tooMany" || h["count"] != float64(812) || h["max"] != float64(500) {
		t.Errorf("too many: %d %s", r.status, r.raw)
	}

	old := exportMaxBytes
	exportMaxBytes = 64
	t.Cleanup(func() { exportMaxBytes = old })
	f = &fakeRules{export: core.RuleExport{Docs: exportDocs(), Count: 2}}
	r = doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/export", "", nil)
	code, _, _ = errorOf(r)
	h = hintOf(r)
	if r.status != http.StatusUnprocessableEntity || code != "too_broad" || h["reason"] != "export.tooLarge" || h["count"] != float64(2) || h["maxBytes"] != float64(64) {
		t.Errorf("too large: %d %s", r.status, r.raw)
	}

	for q, want := range map[string]string{
		"limit=10":            "/limit rules.limit.unexpected",
		"cursor=AQ":           "/cursor rules.cursor.unexpected",
		"kind=bogus":          "/kind rules.kind.invalid",
		"kind=bogus&limit=10": "/kind rules.kind.invalid",
	} {
		f = &fakeRules{}
		r = doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/export?"+q, "", nil)
		_, _, fields := errorOf(r)
		if r.status != http.StatusBadRequest || !slices.Equal(fields, []string{want}) {
			t.Errorf("%s: %d %s, want 400 %s", q, r.status, r.raw, want)
		}
		if len(f.calls) != 0 {
			t.Errorf("%s: the service was called: %v", q, f.calls)
		}
	}

	// A restricted scope and a store error answer as the list does.
	f = &fakeRules{err: core.ErrScopeDenied}
	r = doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/export", "", nil)
	if code, _, _ := errorOf(r); r.status != http.StatusForbidden || code != "scope_denied" {
		t.Errorf("scope: %d %s", r.status, r.raw)
	}
	f = &fakeRules{err: context.DeadlineExceeded}
	r = doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/export", "", nil)
	if r.status != http.StatusServiceUnavailable {
		t.Errorf("deadline: %d %s", r.status, r.raw)
	}
}
