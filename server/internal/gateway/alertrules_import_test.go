package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The import route (#682 §3.5, T06-021) over the scripted service.

func (f *fakeRules) ImportRules(_ context.Context, rc *core.RequestCtx, body []byte, req core.RuleImportRequest) (core.RuleImportReport, error) {
	f.record("import", rc)
	f.mu.Lock()
	f.importBody, f.importReq = string(body), req
	f.mu.Unlock()
	return f.report, f.err
}

const importPath = rulesPath + "/import"

var yamlHeader = map[string]string{"Content-Type": "application/yaml"}

// importDigest is a well-formed digest.
var importDigest = "sha256:" + strings.Repeat("ab", 32)

func importReport() core.RuleImportReport {
	return core.RuleImportReport{DryRun: true, Committable: false, Digest: importDigest, Items: []core.RuleImportItem{
		{Index: 0, Line: 1, UID: "a-rule", Title: "A", Action: core.ImportCreate,
			BoardMissing: []core.RuleLinkRef{{Board: "gone", Panel: "p-1"}}},
		{Index: 1, Line: 30, UID: "b-rule", Title: "B", Action: core.ImportUnchanged},
		{Index: 2, Line: 40, Action: core.ImportRefused, Reason: core.ImportInvalid,
			Errors: []core.FieldIssue{{Pointer: "/metadata/uid", Key: "import.metadata.uid.invalid"}}},
		{Index: 3, Line: 50, UID: "d-rule", Title: "D", Action: core.ImportRefused, Reason: core.ImportForbidden,
			Forbidden: &core.ForbiddenError{Permission: core.PermBoardRead, Board: "k", Pointer: "/spec/links/0/board"}},
		{Index: 4, Line: 60, UID: "e-rule", Title: "E", Action: core.ImportRestore, Version: 3},
	}}
}

func TestImportRoute(t *testing.T) {
	f := &fakeRules{report: importReport()}
	h := ruleServer(f)
	r := doRule(t, h, http.MethodPost, importPath+"?dryRun=true", "---\nx: 1\n", yamlHeader)
	if r.status != http.StatusOK {
		t.Fatalf("dry run: %d %s", r.status, r.raw)
	}
	if f.importBody != "---\nx: 1\n" || !f.importReq.DryRun || f.importReq.Digest != "" {
		t.Errorf("service got %q %+v", f.importBody, f.importReq)
	}
	b := r.body
	counts, _ := b["counts"].(map[string]any)
	if b["dryRun"] != true || b["committable"] != false || b["digest"] != importDigest ||
		counts["create"] != float64(1) || counts["update"] != float64(0) || counts["unchanged"] != float64(1) ||
		counts["restore"] != float64(1) || counts["refused"] != float64(2) {
		t.Errorf("report %s", r.raw)
	}
	items, _ := b["items"].([]any)
	if len(items) != 5 {
		t.Fatalf("items %s", r.raw)
	}
	want := []string{
		`{"action":"create","boardMissing":[{"board":"gone","panel":"p-1"}],"index":0,"line":1,"title":"A","uid":"a-rule"}`,
		`{"action":"unchanged","index":1,"line":30,"title":"B","uid":"b-rule"}`,
		`{"action":"refused","errors":[{"message_key":"import.metadata.uid.invalid","pointer":"/metadata/uid"}],"index":2,"line":40,"reason":"invalid"}`,
		`{"action":"refused","forbidden":{"board":"k","permission":"board.read","pointer":"/spec/links/0/board"},"index":3,"line":50,"reason":"forbidden","title":"D","uid":"d-rule"}`,
		`{"action":"restore","index":4,"line":60,"title":"E","uid":"e-rule","version":3}`,
	}
	for i, it := range items {
		if got := canonJSON(t, it); got != want[i] {
			t.Errorf("item %d: %s\nwant %s", i, got, want[i])
		}
	}

	// A commit sends its digest; a 3 MiB body passes (the import's own 16 MiB limit, T06-021).
	f = &fakeRules{report: core.RuleImportReport{Digest: importDigest, Committable: true, Items: []core.RuleImportItem{}}}
	big := "# " + strings.Repeat("x", 3<<20) + "\n"
	r = doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=false&digest="+importDigest, big,
		map[string]string{"Content-Type": "application/yaml; charset=utf-8"})
	if r.status != http.StatusOK {
		t.Fatalf("commit: %d %.300s", r.status, r.raw)
	}
	if len(f.importBody) != len(big) || f.importReq.DryRun || f.importReq.Digest != importDigest {
		t.Errorf("commit: service got %d bytes, %+v", len(f.importBody), f.importReq)
	}
	if items, _ := r.body["items"].([]any); r.body["dryRun"] != false || items == nil {
		t.Errorf("commit report %s", r.raw)
	}
}

func TestImportRouteRefusals(t *testing.T) {
	hintOf := func(r ruleResp) map[string]any {
		e, _ := r.body["error"].(map[string]any)
		h, _ := e["hint"].(map[string]any)
		return h
	}
	for _, c := range []struct {
		name, query string
		header      map[string]string
		status      int
		want        string
	}{
		{"no dryRun", "", yamlHeader, 400, "/dryRun rules.dryRun.invalid"},
		{"bad dryRun", "?dryRun=yes", yamlHeader, 400, "/dryRun rules.dryRun.invalid"},
		{"commit without digest", "?dryRun=false", yamlHeader, 400, "/digest rules.digest.required"},
		{"bad digest", "?dryRun=false&digest=sha256:AB", yamlHeader, 400, "/digest rules.digest.invalid"},
		{"bad digest on a dry run", "?dryRun=true&digest=md5:00", yamlHeader, 400, "/digest rules.digest.invalid"},
		{"text/plain", "?dryRun=true", map[string]string{"Content-Type": "text/plain"}, 415, ""},
		{"no content type", "?dryRun=true", nil, 415, ""},
	} {
		f := &fakeRules{}
		r := doRule(t, ruleServer(f), http.MethodPost, importPath+c.query, "---\n", c.header)
		_, _, fields := errorOf(r)
		if r.status != c.status || (c.want != "" && (len(fields) != 1 || fields[0] != c.want)) {
			t.Errorf("%s: %d %s, want %d %s", c.name, r.status, r.raw, c.status, c.want)
		}
		if len(f.calls) != 0 {
			t.Errorf("%s: the service was called", c.name)
		}
	}

	f := &fakeRules{}
	r := doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=true", strings.Repeat("x", 16<<20+1), yamlHeader)
	if h := hintOf(r); r.status != http.StatusRequestEntityTooLarge || h["reason"] != "import.tooLarge" || h["maxBytes"] != float64(16<<20) {
		t.Errorf("16 MiB + 1: %d %.300s", r.status, r.raw)
	}
	if len(f.calls) != 0 {
		t.Error("16 MiB + 1: the service was called")
	}

	f = &fakeRules{err: &core.ImportSyntaxError{Document: 2, Line: 17, Msg: "x"}}
	r = doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=true", "x", yamlHeader)
	if h := hintOf(r); r.status != 400 || h["reason"] != "import.yaml.syntax" || h["document"] != float64(2) || h["line"] != float64(17) {
		t.Errorf("syntax: %d %s", r.status, r.raw)
	}
	f = &fakeRules{err: &core.ImportTooManyError{Count: 812}}
	r = doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=true", "x", yamlHeader)
	code, _, _ := errorOf(r)
	if h := hintOf(r); r.status != 422 || code != "too_broad" || h["reason"] != "import.tooMany" || h["count"] != float64(812) || h["max"] != float64(500) {
		t.Errorf("too many: %d %s", r.status, r.raw)
	}
	f = &fakeRules{err: core.ErrImportChanged}
	r = doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=false&digest="+importDigest, "x", yamlHeader)
	code, _, _ = errorOf(r)
	if h := hintOf(r); r.status != 409 || code != "conflict" || h["reason"] != "importChanged" {
		t.Errorf("changed: %d %s", r.status, r.raw)
	}
	f = &fakeRules{err: &core.ImportRefusedError{Report: importReport()}}
	r = doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=false&digest="+importDigest, "x", yamlHeader)
	code, _, _ = errorOf(r)
	rep, _ := r.body["report"].(map[string]any)
	if h := hintOf(r); r.status != 422 || code != "invalid" || h["reason"] != "import.refused" || rep["digest"] != importDigest {
		t.Errorf("refused: %d %s", r.status, r.raw)
	}
	f = &fakeRules{err: core.ErrScopeDenied}
	r = doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=true", "x", yamlHeader)
	if code, _, _ := errorOf(r); r.status != 403 || code != "scope_denied" {
		t.Errorf("scope: %d %s", r.status, r.raw)
	}
	f = &fakeRules{err: context.DeadlineExceeded}
	r = doRule(t, ruleServer(f), http.MethodPost, importPath+"?dryRun=true", "x", yamlHeader)
	if r.status != http.StatusServiceUnavailable {
		t.Errorf("deadline: %d %s", r.status, r.raw)
	}
	r = doRule(t, ruleServer(nil), http.MethodPost, importPath+"?dryRun=true", "x", yamlHeader)
	if r.status != http.StatusServiceUnavailable {
		t.Errorf("no service: %d %s", r.status, r.raw)
	}
}

// canonJSON is v re-encoded with sorted keys.
func canonJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v) // maps marshal with sorted keys
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
