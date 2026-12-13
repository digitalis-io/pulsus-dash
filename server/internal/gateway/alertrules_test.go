package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeRules is a scripted core.AlertRules: err, when set, is returned by every method.
type fakeRules struct {
	mu      sync.Mutex
	calls   []string
	err     error
	rule    core.AlertRule
	items   []core.RuleListItem
	next    *core.RuleCursor
	facets  core.RuleFacets
	filter  core.RuleFilter
	ifMatch int64
	rc      *core.RequestCtx
	spec    []byte
	before  int64
	limit   int
	// key is the last create's Idempotency-Key; replayed is the create's answer (#629).
	key        core.IdempotencyKey
	replayed   bool
	replayBody []byte
	// specs are the last batch's specs (#527).
	specs []json.RawMessage
	// ownerTeam is RuleAuthzRef's team; detachReader makes DetachLink answer a reader's save
	// (#530).
	ownerTeam    string
	detachReader bool
	// options, optNext and optQuery are the filter options' answer and the last query (#529).
	options  []core.RuleOption
	optNext  *core.RuleOptionCursor
	optQuery core.RuleOptionsQuery
	// createOpts are the last create's options (#627).
	createOpts core.RuleCreateOptions
	// pin is the last pin's request; drift the drift answer (#579).
	pin   core.RulePin
	drift core.LinkDrift
	// expect is the last re-sync's expectation (#674).
	expect *core.ResyncExpect
	// export is the export's answer (#672).
	export core.RuleExport
	// report is the import's answer; importBody and importReq its last request (#682).
	report     core.RuleImportReport
	importBody string
	importReq  core.RuleImportRequest
}

func (f *fakeRules) PinLink(_ context.Context, rc *core.RequestCtx, uid string, ifMatch int64, p core.RulePin) (core.RuleSaveResult, error) {
	f.record("pin "+uid, rc)
	f.ifMatch, f.pin = ifMatch, p
	return core.RuleSaveResult{Rule: f.rule, Changed: true}, f.err
}

func (f *fakeRules) LinkDrift(_ context.Context, rc *core.RequestCtx, uid, board, panel string) (core.LinkDrift, error) {
	f.record("drift "+uid+" "+board+" "+panel, rc)
	return f.drift, f.err
}

func (f *fakeRules) ResyncLink(_ context.Context, rc *core.RequestCtx, uid, board, panel string, ifMatch int64, expect *core.ResyncExpect) (core.RuleSaveResult, error) {
	f.record("resync "+uid+" "+board+" "+panel, rc)
	f.ifMatch, f.expect = ifMatch, expect
	return core.RuleSaveResult{Rule: f.rule, Changed: true}, f.err
}

func (f *fakeRules) RuleFilterOptions(_ context.Context, rc *core.RequestCtx, q core.RuleOptionsQuery) ([]core.RuleOption, *core.RuleOptionCursor, error) {
	f.record("options", rc)
	f.optQuery = q
	return f.options, f.optNext, f.err
}

func (f *fakeRules) record(call string, rc *core.RequestCtx) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
	f.rc = rc
}

func (f *fakeRules) ListRules(_ context.Context, rc *core.RequestCtx, filter core.RuleFilter) ([]core.RuleListItem, *core.RuleCursor, core.RuleFacets, error) {
	f.record("list", rc)
	f.filter = filter
	return f.items, f.next, f.facets, f.err
}

func (f *fakeRules) GetRule(_ context.Context, rc *core.RequestCtx, uid string) (core.AlertRule, error) {
	f.record("get "+uid, rc)
	return f.rule, f.err
}

// CreateRules answers the batch of #527: err, else one rule per spec (testRule with uid r1, r2,
// …) rendered by render, or batchBody replayed.
func (f *fakeRules) CreateRules(_ context.Context, rc *core.RequestCtx, specs []json.RawMessage, key core.IdempotencyKey, render core.RuleBatchRender) (core.RuleBatchResult, error) {
	f.record("batch", rc)
	f.mu.Lock()
	f.key = key
	f.specs = specs
	f.mu.Unlock()
	if f.err != nil {
		return core.RuleBatchResult{}, f.err
	}
	if f.replayed {
		return core.RuleBatchResult{Body: f.replayBody, Replayed: true}, nil
	}
	rules := make([]core.AlertRule, len(specs))
	for i := range specs {
		r := testRule()
		r.UID = "r" + strconv.Itoa(i+1)
		rules[i] = r
	}
	body, err := render(rules)
	if err != nil {
		return core.RuleBatchResult{}, err
	}
	return core.RuleBatchResult{Rules: rules, Body: body}, nil
}

func (f *fakeRules) CreateRuleKeyed(_ context.Context, rc *core.RequestCtx, spec []byte, key core.IdempotencyKey, render core.RuleRender, o core.RuleCreateOptions) (core.RuleCreateResult, error) {
	f.record("create", rc)
	f.spec, f.key, f.createOpts = spec, key, o
	if f.err != nil {
		return core.RuleCreateResult{}, f.err
	}
	if f.replayed {
		return core.RuleCreateResult{UID: f.rule.UID, ETag: f.rule.ETag, Body: f.replayBody, Replayed: true}, nil
	}
	body, err := render(f.rule)
	return core.RuleCreateResult{Rule: f.rule, UID: f.rule.UID, ETag: f.rule.ETag, Body: body}, err
}

func (f *fakeRules) SaveRule(_ context.Context, rc *core.RequestCtx, uid string, ifMatch int64, spec []byte) (core.RuleSaveResult, error) {
	f.record("save "+uid, rc)
	f.ifMatch, f.spec = ifMatch, spec
	return core.RuleSaveResult{Rule: f.rule, Changed: true}, f.err
}

func (f *fakeRules) DeleteRule(_ context.Context, rc *core.RequestCtx, uid string, ifMatch int64) error {
	f.record("delete "+uid, rc)
	f.ifMatch = ifMatch
	return f.err
}

func (f *fakeRules) ListVersions(_ context.Context, rc *core.RequestCtx, uid string, before int64, limit int) ([]core.RuleVersionInfo, core.RuleAuthzRef, error) {
	f.record("versions "+uid, rc)
	f.before, f.limit = before, limit
	return []core.RuleVersionInfo{{Version: 2, CreatedAt: time.Unix(10, 0).UTC(), Author: core.LocalActor(), Source: "ui"}},
		core.RuleAuthzRef{ID: f.rule.ID, UID: uid, OwnerTeam: f.ownerTeam}, f.err
}

func (f *fakeRules) GetVersion(_ context.Context, rc *core.RequestCtx, uid string, n int64) (core.RuleVersion, error) {
	f.record("version "+uid, rc)
	return core.RuleVersion{RuleVersionInfo: core.RuleVersionInfo{Version: n, Author: core.LocalActor(), Source: "ui"}, SchemaVersion: 1, Spec: []byte(`{"title":"t"}`)}, f.err
}

func (f *fakeRules) RuleAuthzRef(_ context.Context, rc *core.RequestCtx, uid string) (core.RuleAuthzRef, error) {
	f.record("authzref "+uid, rc)
	if f.err != nil {
		return core.RuleAuthzRef{}, f.err
	}
	return core.RuleAuthzRef{ID: f.rule.ID, UID: uid, OwnerTeam: f.ownerTeam}, nil
}

func (f *fakeRules) DetachLink(_ context.Context, rc *core.RequestCtx, uid, board, panel string, ifMatch int64) (core.DetachResult, error) {
	f.record("detach "+uid+" "+board+" "+panel, rc)
	f.ifMatch = ifMatch
	if f.err != nil {
		return core.DetachResult{}, f.err
	}
	if !f.detachReader {
		return core.DetachResult{}, nil
	}
	return core.DetachResult{Save: core.RuleSaveResult{Rule: f.rule, Changed: true}, Reader: true}, nil
}

func testRule() core.AlertRule {
	title := "Checkout"
	return core.AlertRule{
		RuleSummary: core.RuleSummary{UID: "r1", Title: "5xx", Kind: "threshold", Severity: "SEV2", Version: 3,
			UpdatedAt: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), UpdatedBy: core.LocalActor(), Links: 1},
		ETag: 3, SchemaVersion: 1, Spec: []byte(`{"title":"5xx"}`),
		LinkStatus: []core.RuleLinkStatus{{Board: "checkout", Panel: "p-1", State: core.LinkUnverified, BoardTitle: &title}},
	}
}

func ruleServer(f core.AlertRules) http.Handler {
	d := Deps{AlertRules: f, Org: core.OrgID{1}}
	if f == nil {
		d.AlertRules = nil
	}
	return New(d)
}

type ruleResp struct {
	status int
	header http.Header
	body   map[string]any
	raw    []byte
}

func doRule(t *testing.T, h http.Handler, method, path, body string, header map[string]string) ruleResp {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := ruleResp{status: rec.Code, header: rec.Header(), raw: rec.Body.Bytes()}
	if len(out.raw) > 0 {
		_ = json.Unmarshal(out.raw, &out.body)
	}
	return out
}

// errorOf returns the error envelope's code, message and fields as "pointer key" strings.
func errorOf(r ruleResp) (string, string, []string) {
	e, _ := r.body["error"].(map[string]any)
	code, _ := e["code"].(string)
	msg, _ := e["message"].(string)
	var fields []string
	fs, _ := e["fields"].([]any)
	for _, f := range fs {
		m, _ := f.(map[string]any)
		fields = append(fields, m["pointer"].(string)+" "+m["message_key"].(string))
	}
	return code, msg, fields
}

func validRuleBody(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("../../../wire/fixtures/alert-rule-spec/valid-standalone.json")
	if err != nil {
		t.Fatal(err)
	}
	return `{"spec":` + string(bytes.TrimSpace(b)) + `}`
}

const rulesPath = "/api/dash/v1/alerting/rules"

// unit:rule-routes (§3.6).
func TestRuleRoutes(t *testing.T) {
	body := validRuleBody(t)

	t.Run("no If-Match 428", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPut, rulesPath+"/r1", body, nil)
		if code, _, _ := errorOf(r); r.status != http.StatusPreconditionRequired || code != "invalid" || len(f.calls) != 0 {
			t.Fatalf("status %d code %q calls %v, want 428 invalid and no call", r.status, code, f.calls)
		}
		if r := doRule(t, ruleServer(f), http.MethodDelete, rulesPath+"/r1", "", nil); r.status != http.StatusPreconditionRequired {
			t.Fatalf("DELETE without If-Match: %d, want 428", r.status)
		}
	})
	t.Run("weak If-Match 400", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPut, rulesPath+"/r1", body, map[string]string{"If-Match": `W/"1"`})
		if r.status != http.StatusBadRequest || len(f.calls) != 0 {
			t.Fatalf("status %d calls %v, want 400 and no call", r.status, f.calls)
		}
	})
	t.Run("scope denied 403", func(t *testing.T) {
		f := &fakeRules{err: core.ErrScopeDenied}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, nil)
		if code, msg, _ := errorOf(r); r.status != http.StatusForbidden || code != "scope_denied" || msg != "data scope denied" {
			t.Fatalf("status %d code %q msg %q, want 403 scope_denied", r.status, code, msg)
		}
	})
	t.Run("uid off pattern 404", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		for _, m := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
			r := doRule(t, ruleServer(f), m, rulesPath+"/A_B", body, map[string]string{"If-Match": `"1"`})
			if code, _, _ := errorOf(r); r.status != http.StatusNotFound || code != "not_found" {
				t.Errorf("%s A_B: %d %q, want 404 not_found", m, r.status, code)
			}
		}
		if len(f.calls) != 0 {
			t.Errorf("calls %v, want none", f.calls)
		}
	})
	t.Run("envelope unknown key 400", func(t *testing.T) {
		f := &fakeRules{}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, `{"spec":{},"x":1}`, nil)
		code, msg, fields := errorOf(r)
		if r.status != http.StatusBadRequest || code != "invalid" || msg != "invalid request" || len(fields) != 1 || fields[0] != "/x rule.json.unknownKey" || len(f.calls) != 0 {
			t.Fatalf("status %d %q %q %v calls %v", r.status, code, msg, fields, f.calls)
		}
		r = doRule(t, ruleServer(f), http.MethodPost, rulesPath, `{"spec":"\ud800"}`, nil)
		if _, _, fields := errorOf(r); r.status != http.StatusBadRequest || len(fields) != 1 || fields[0] != " rule.text.malformed" {
			t.Fatalf("lone surrogate: %d %v", r.status, fields)
		}
	})
	t.Run("validation 400", func(t *testing.T) {
		f := &fakeRules{err: &rulespec.ValidationError{Fields: []rulespec.FieldError{{Pointer: "/title", MessageKey: "rule.text.nul"}}}}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, nil)
		code, msg, fields := errorOf(r)
		if r.status != http.StatusBadRequest || code != "invalid" || msg != "invalid alert rule" || len(fields) != 1 || fields[0] != "/title rule.text.nul" {
			t.Fatalf("status %d %q %q %v", r.status, code, msg, fields)
		}
	})
	t.Run("conflict 409", func(t *testing.T) {
		f := &fakeRules{err: &core.RuleConflictError{Current: testRule()}}
		r := doRule(t, ruleServer(f), http.MethodPut, rulesPath+"/r1", body, map[string]string{"If-Match": `"2"`})
		if r.status != http.StatusConflict || f.ifMatch != 2 {
			t.Fatalf("status %d ifMatch %d, want 409 with 2", r.status, f.ifMatch)
		}
		cur, _ := r.body["current"].(map[string]any)
		if cur["version"] != float64(3) || cur["etag"] != "3" || r.body["submitted"] == nil {
			t.Fatalf("409 body %s: want current.version 3, etag \"3\" and submitted", r.raw)
		}
		if code, _, _ := errorOf(r); code != "conflict" {
			t.Fatalf("code %q, want conflict", code)
		}
	})
	t.Run("create 201", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath, body, nil)
		if r.status != http.StatusCreated || r.header.Get("ETag") != `"3"` || r.header.Get("Location") != rulesPath+"/r1" {
			t.Fatalf("status %d ETag %q Location %q", r.status, r.header.Get("ETag"), r.header.Get("Location"))
		}
		if f.rc == nil || !f.rc.Scope.IsFullTenant() || f.rc.Principal != core.LocalPrincipal {
			t.Fatalf("rc %+v, want the local principal with the full tenant scope", f.rc)
		}
		ls, _ := r.body["linkStatus"].([]any)
		if r.body["updatedBy"] == nil || r.body["schemaVersion"] != float64(1) || len(ls) != 1 {
			t.Fatalf("body %s", r.raw)
		}
		l0 := ls[0].(map[string]any)
		if l0["state"] != "unverified" || l0["boardTitle"] != "Checkout" || l0["board"] != "checkout" {
			t.Fatalf("linkStatus %v", l0)
		}
		links, _ := r.body["links"].(map[string]any)
		if links["count"] != float64(1) {
			t.Fatalf("links %v", r.body["links"])
		}
	})
	t.Run("save 200", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPut, rulesPath+"/r1", body, map[string]string{"If-Match": `"3"`})
		if r.status != http.StatusOK || r.header.Get("ETag") != `"3"` || r.body["changed"] != true || f.ifMatch != 3 {
			t.Fatalf("status %d %s", r.status, r.raw)
		}
	})
	t.Run("delete 204", func(t *testing.T) {
		f := &fakeRules{}
		r := doRule(t, ruleServer(f), http.MethodDelete, rulesPath+"/r1", "", map[string]string{"If-Match": `"4"`})
		if r.status != http.StatusNoContent || f.ifMatch != 4 {
			t.Fatalf("status %d ifMatch %d", r.status, f.ifMatch)
		}
	})
	t.Run("list params", func(t *testing.T) {
		f := &fakeRules{}
		for q, want := range map[string]string{
			"limit=0":                           "/limit rules.limit.invalid",
			"limit=201":                         "/limit rules.limit.invalid",
			"limit=x":                           "/limit rules.limit.invalid",
			"cursor=AAAA":                       "/cursor rules.cursor.invalid",
			"cursor=" + strings.Repeat("!", 12): "/cursor rules.cursor.invalid",
			"link=bogus":                        "/link rules.link.invalid",
			"board=Bad":                         "/board rules.board.invalid",
			"q=" + strings.Repeat("a", 101):     "/q rules.q.invalid",
			"team=Bad":                          "/team rules.team.invalid",
			"team=a&team=b":                     "/team rules.team.invalid",
			"folder=Bad":                        "/folder rules.folder.invalid",
			"kind=threshold,nope":               "/kind rules.kind.invalid",
			"severity=SEV5":                     "/severity rules.severity.invalid",
			"team=Bad&folder=Bad":               "/team rules.team.invalid",
		} {
			r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"?"+q, "", nil)
			if _, _, fields := errorOf(r); r.status != http.StatusBadRequest || len(fields) != 1 || fields[0] != want {
				t.Errorf("?%s: %d %v, want 400 %s", q, r.status, fields, want)
			}
		}
		if len(f.calls) != 0 {
			t.Errorf("calls %v, want none", f.calls)
		}
	})
	t.Run("list and cursor", func(t *testing.T) {
		at := time.Date(2026, 12, 1, 10, 0, 0, 123456000, time.UTC)
		f := &fakeRules{items: []core.RuleListItem{{RuleSummary: testRule().RuleSummary, State: core.StateNormal}}, next: &core.RuleCursor{At: at, UID: "r1"},
			facets: core.RuleFacets{Linked: 3, Standalone: 2}}
		r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"?q=http&link=linked&board=checkout&limit=2", "", nil)
		if r.status != http.StatusOK {
			t.Fatalf("status %d %s", r.status, r.raw)
		}
		if f.filter.Q != "http" || f.filter.Link != core.LinkLinked || f.filter.Board != "checkout" || f.filter.Limit != 2 || f.filter.After != nil {
			t.Fatalf("filter %+v", f.filter)
		}
		facets, _ := r.body["facets"].(map[string]any)
		applied, _ := r.body["applied"].(map[string]any)
		items, _ := r.body["items"].([]any)
		if facets["linked"] != float64(3) || facets["standalone"] != float64(2) || applied["link"] != "linked" || applied["q"] != "http" || len(items) != 1 {
			t.Fatalf("body %s", r.raw)
		}
		next, _ := r.body["nextCursor"].(string)
		if next == "" {
			t.Fatalf("no nextCursor in %s", r.raw)
		}
		r = doRule(t, ruleServer(f), http.MethodGet, rulesPath+"?cursor="+next, "", nil)
		if r.status != http.StatusOK || f.filter.After == nil || !f.filter.After.At.Equal(at) || f.filter.After.UID != "r1" || f.filter.Limit != 50 {
			t.Fatalf("cursor round trip: %d %+v", r.status, f.filter)
		}
		// #529: the team, folder, kind and severity filters; the owner team and link summary.
		item := core.RuleListItem{RuleSummary: testRule().RuleSummary, State: core.StateNormal, OwnerTeam: "a",
			LinkSummary: core.RuleLinkSummary{Count: 2, Boards: 1}}
		item.Links = 2
		f.items = []core.RuleListItem{item}
		r = doRule(t, ruleServer(f), http.MethodGet, rulesPath+"?team=a&folder=root&kind=absence,absence&severity=SEV1", "", nil)
		if r.status != http.StatusOK {
			t.Fatalf("filters: %d %s", r.status, r.raw)
		}
		if f.filter.Team != "a" || f.filter.Folder != "root" || !slices.Equal(f.filter.Kinds, []string{"absence"}) ||
			!slices.Equal(f.filter.Severities, []string{"SEV1"}) {
			t.Errorf("filter %+v, want team a, folder root, kinds [absence], severities [SEV1]", f.filter)
		}
		items, _ = r.body["items"].([]any)
		applied, _ = r.body["applied"].(map[string]any)
		if len(items) != 1 {
			t.Fatalf("items %s", r.raw)
		}
		m, _ := items[0].(map[string]any)
		links, _ := m["links"].(map[string]any)
		if m["ownerTeam"] != "a" || links["count"] != 2.0 || links["boards"] != 1.0 || applied["team"] != "a" || applied["folder"] != "root" {
			t.Errorf("body %s, want ownerTeam a, links {2 1}, applied team a and folder root", r.raw)
		}
	})
	t.Run("options params and JSON", func(t *testing.T) {
		const path = "/api/dash/v1/alerting/rule-filter-options"
		f := &fakeRules{}
		for q, want := range map[string]string{
			"field=x": "/field rules.options.field.invalid",
			"q=co":    "/field rules.options.field.invalid",
			"field=team&q=" + strings.Repeat("a", 101): "/q rules.options.q.invalid",
			"field=team&limit=51":                      "/limit rules.options.limit.invalid",
			"field=team&limit=0":                       "/limit rules.options.limit.invalid",
			"field=team&cursor=!!":                     "/cursor rules.options.cursor.invalid",
			"field=x&limit=0":                          "/field rules.options.field.invalid",
		} {
			r := doRule(t, ruleServer(f), http.MethodGet, path+"?"+q, "", nil)
			if _, _, fields := errorOf(r); r.status != http.StatusBadRequest || len(fields) != 1 || fields[0] != want {
				t.Errorf("?%s: %d %v, want 400 %s", q, r.status, fields, want)
			}
		}
		if len(f.calls) != 0 {
			t.Errorf("calls %v, want none", f.calls)
		}
		enc := func(sort, value string) string {
			b, _ := json.Marshal(map[string]string{"s": sort, "v": value})
			return base64.RawURLEncoding.EncodeToString(b)
		}
		f.options = []core.RuleOption{{Value: "co-06", Label: "Checkout", Detail: "Root · co-06", Sort: "Checkout",
			Refs: []core.RuleAuthzRef{{UID: "q206", OwnerTeam: "t205"}}}}
		f.optNext = &core.RuleOptionCursor{Sort: "Checkout", Value: "co-06"}
		r := doRule(t, ruleServer(f), http.MethodGet, path+"?field=board&q=co&limit=5&cursor="+enc("Checkout", "co-05"), "", nil)
		if r.status != http.StatusOK {
			t.Fatalf("options: %d %s", r.status, r.raw)
		}
		if got := f.optQuery; got.Field != core.RuleOptionBoard || got.Q != "co" || got.Limit != 5 || got.After == nil ||
			*got.After != (core.RuleOptionCursor{Sort: "Checkout", Value: "co-05"}) {
			t.Errorf("query %+v", got)
		}
		want := `{"items":[{"value":"co-06","label":"Checkout","detail":"Root · co-06"}],"next":"` + enc("Checkout", "co-06") + `"}`
		if strings.TrimSpace(string(r.raw)) != want {
			t.Errorf("body %s, want %s", r.raw, want)
		}
		validAgainst(t, "RuleFilterOptions", r.raw)
		f.options = []core.RuleOption{{Value: "a", Label: "a", Sort: "a"}}
		f.optNext = nil
		r = doRule(t, ruleServer(f), http.MethodGet, path+"?field=team", "", nil)
		if r.status != http.StatusOK || strings.TrimSpace(string(r.raw)) != `{"items":[{"value":"a","label":"a"}]}` || f.optQuery.Limit != 50 || f.optQuery.After != nil {
			t.Errorf("last page: %d %s, query %+v", r.status, r.raw, f.optQuery)
		}
	})
	t.Run("versions", func(t *testing.T) {
		f := &fakeRules{}
		r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1/versions?before=5&limit=10", "", nil)
		if items, _ := r.body["items"].([]any); r.status != http.StatusOK || f.before != 5 || f.limit != 10 || len(items) != 1 {
			t.Fatalf("status %d before %d limit %d %s", r.status, f.before, f.limit, r.raw)
		}
		r = doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1/versions/2", "", nil)
		if r.status != http.StatusOK || r.body["version"] != float64(2) || r.body["spec"] == nil {
			t.Fatalf("version: %d %s", r.status, r.raw)
		}
		if r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1/versions/x", "", nil); r.status != http.StatusNotFound {
			t.Fatalf("version x: %d, want 404", r.status)
		}
		f.err = core.ErrNotFound
		if r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1/versions/3", "", nil); r.status != http.StatusNotFound {
			t.Fatalf("version 3 of 2: %d, want 404", r.status)
		}
	})
	t.Run("schema too new 503", func(t *testing.T) {
		f := &fakeRules{err: rulespec.ErrSchemaTooNew}
		r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1", "", nil)
		if _, msg, _ := errorOf(r); r.status != http.StatusServiceUnavailable || msg != "alert rule saved by a newer server version" {
			t.Fatalf("status %d msg %q", r.status, msg)
		}
	})
	t.Run("nil service 503", func(t *testing.T) {
		for _, m := range []string{http.MethodGet, http.MethodPost} {
			r := doRule(t, ruleServer(nil), m, rulesPath, body, nil)
			if code, _, _ := errorOf(r); r.status != http.StatusServiceUnavailable || code != "unavailable" {
				t.Errorf("%s: %d %q, want 503 unavailable", m, r.status, code)
			}
		}
	})
}

func (f *fakeRules) SetPaused(_ context.Context, rc *core.RequestCtx, uid string, ifMatch int64, p core.Pause) (core.RuleSaveResult, error) {
	name := "resume "
	if p == core.PauseOn {
		name = "pause "
	}
	f.record(name+uid, rc)
	f.ifMatch = ifMatch
	r := f.rule
	r.Paused = p == core.PauseOn
	return core.RuleSaveResult{Rule: r, Changed: true}, f.err
}

// TestRulePauseRoutes (#616): POST …/pause and …/resume need If-Match (428 absent, 400 weak),
// answer {rule, changed} with the ETag, 409 with the current rule on a stale ETag, 404 for a
// uid off the pattern; rules read paused.
func TestRulePauseRoutes(t *testing.T) {
	for _, op := range []string{"pause", "resume"} {
		path := rulesPath + "/r1/" + op
		f := &fakeRules{rule: testRule()}
		if r := doRule(t, ruleServer(f), http.MethodPost, path, "", nil); r.status != http.StatusPreconditionRequired || len(f.calls) != 0 {
			t.Errorf("%s without If-Match: %d calls %v, want 428 and no call", op, r.status, f.calls)
		}
		if r := doRule(t, ruleServer(f), http.MethodPost, path, "", map[string]string{"If-Match": `W/"3"`}); r.status != http.StatusBadRequest {
			t.Errorf("%s weak If-Match: %d, want 400", op, r.status)
		}
		if r := doRule(t, ruleServer(f), http.MethodPost, rulesPath+"/A_B/"+op, "", map[string]string{"If-Match": `"3"`}); r.status != http.StatusNotFound {
			t.Errorf("%s A_B: %d, want 404", op, r.status)
		}
		r := doRule(t, ruleServer(f), http.MethodPost, path, "", map[string]string{"If-Match": `"3"`})
		rule, _ := r.body["rule"].(map[string]any)
		if r.status != http.StatusOK || r.header.Get("ETag") != `"3"` || r.body["changed"] != true || f.ifMatch != 3 ||
			rule["paused"] != (op == "pause") || len(f.calls) != 1 || f.calls[0] != op+" r1" {
			t.Errorf("%s: %d %s calls %v", op, r.status, r.raw, f.calls)
		}
		f = &fakeRules{err: &core.RuleConflictError{Current: testRule()}}
		r = doRule(t, ruleServer(f), http.MethodPost, path, "", map[string]string{"If-Match": `"2"`})
		if cur, _ := r.body["current"].(map[string]any); r.status != http.StatusConflict || cur["etag"] != "3" || r.body["submitted"] != nil {
			t.Errorf("%s stale: %d %s, want 409 with current and no submitted", op, r.status, r.raw)
		}
		f = &fakeRules{err: core.ErrNotFound}
		if r := doRule(t, ruleServer(f), http.MethodPost, path, "", map[string]string{"If-Match": `"3"`}); r.status != http.StatusNotFound {
			t.Errorf("%s missing: %d, want 404", op, r.status)
		}
	}
	f := &fakeRules{rule: testRule(), items: []core.RuleListItem{{RuleSummary: testRule().RuleSummary, State: core.StateNormal}}}
	f.rule.Paused = true
	if r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1", "", nil); r.body["paused"] != true {
		t.Errorf("GET: %s, want paused true", r.raw)
	}
	r := doRule(t, ruleServer(f), http.MethodGet, rulesPath, "", nil)
	if items, _ := r.body["items"].([]any); len(items) != 1 || items[0].(map[string]any)["paused"] != false {
		t.Errorf("list: %s, want paused false on the item", r.raw)
	}
}

// TestRuleCreatePausedParam (#627 §3.1): ?paused=true creates paused; absent or false live; any
// other value, or the parameter twice, is 400 rules.paused.invalid at /paused with no service call.
func TestRuleCreatePausedParam(t *testing.T) {
	body := validRuleBody(t)
	for _, c := range []struct {
		query string
		want  bool
	}{{"?paused=true", true}, {"", false}, {"?paused=false", false}} {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath+c.query, body, nil)
		if r.status != http.StatusCreated || len(f.calls) != 1 || f.createOpts.Paused != c.want {
			t.Errorf("%q: %d calls %v paused %v, want 201 and paused %v", c.query, r.status, f.calls, f.createOpts.Paused, c.want)
		}
	}
	for _, q := range []string{"?paused=yes", "?paused=true&paused=true"} {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath+q, body, nil)
		if code, _, fields := errorOf(r); r.status != http.StatusBadRequest || code != "invalid" ||
			len(fields) != 1 || fields[0] != "/paused rules.paused.invalid" || len(f.calls) != 0 {
			t.Errorf("%q: %d %q %v calls %v, want 400 /paused rules.paused.invalid and no call", q, r.status, code, fields, f.calls)
		}
	}
}

// TestRuleIfMatchStrict (#632 review r1 #7): every mutating rule route takes one strong If-Match
// as the contact points do: absent → 428; empty, two header lines, a list or * → 400; no service
// call in any of these cases.
func TestRuleIfMatchStrict(t *testing.T) {
	body := validRuleBody(t)
	routes := [][2]string{{http.MethodPut, rulesPath + "/r1"}, {http.MethodDelete, rulesPath + "/r1"},
		{http.MethodPost, rulesPath + "/r1/pause"}, {http.MethodPost, rulesPath + "/r1/resume"}}
	for _, rt := range routes {
		for name, c := range map[string]struct {
			values []string
			want   int
		}{
			"absent": {nil, http.StatusPreconditionRequired}, "empty": {[]string{""}, http.StatusBadRequest},
			"two lines": {[]string{`"3"`, `"4"`}, http.StatusBadRequest}, "list": {[]string{`"3", "4"`}, http.StatusBadRequest},
			"star": {[]string{"*"}, http.StatusBadRequest},
		} {
			f := &fakeRules{rule: testRule()}
			req := httptest.NewRequest(rt[0], rt[1], strings.NewReader(body))
			for _, v := range c.values {
				req.Header.Add("If-Match", v)
			}
			rec := httptest.NewRecorder()
			ruleServer(f).ServeHTTP(rec, req)
			if rec.Code != c.want || len(f.calls) != 0 {
				t.Errorf("%s %s, If-Match %s: %d calls %v, want %d and no call", rt[0], rt[1], name, rec.Code, f.calls, c.want)
			}
		}
	}
}

// TestRuleListWireTypes (#576 review r5 #2): a list item is an AlertRuleListItem (the summary with
// state, counts and the last evaluation), the rule read stays an AlertRule; each validates against
// its own closed schema, so neither carries the other's fields.
func TestRuleListWireTypes(t *testing.T) {
	at := time.Date(2026, 12, 4, 9, 30, 0, 0, time.UTC)
	spec, err := os.ReadFile("../../../wire/fixtures/alert-rule-spec/valid-standalone.json")
	if err != nil {
		t.Fatal(err)
	}
	rule := testRule()
	rule.Spec = bytes.TrimSpace(spec)
	f := &fakeRules{rule: rule, items: []core.RuleListItem{{RuleSummary: testRule().RuleSummary, State: core.StateFiring,
		Counts: map[string]int64{core.StateFiring: 3, core.StatePending: 1}, LastEvalAt: &at, LastEvalStatus: "ok"}}}
	r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"?state=firing", "", nil)
	if r.status != http.StatusOK {
		t.Fatalf("list %d %s", r.status, r.raw)
	}
	validAgainst(t, "AlertRuleList", r.raw)
	items, _ := r.body["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("items %v", r.body["items"])
	}
	item, _ := json.Marshal(items[0])
	validAgainst(t, "AlertRuleListItem", item)
	m := items[0].(map[string]any)
	counts, _ := m["counts"].(map[string]any)
	if m["state"] != "firing" || counts["firing"] != 3.0 || counts["pending"] != 1.0 || m["lastEvalAt"] != float64(at.UnixMilli()) || m["lastEvalStatus"] != "ok" {
		t.Errorf("item %s, want state firing, counts, lastEvalAt and lastEvalStatus", item)
	}
	if len(f.filter.States) != 1 || f.filter.States[0] != "firing" {
		t.Errorf("filter states %v, want [firing]", f.filter.States)
	}
	g := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1", "", nil)
	if g.status != http.StatusOK {
		t.Fatalf("get %d %s", g.status, g.raw)
	}
	validAgainst(t, "AlertRule", g.raw)
	if _, ok := g.body["state"]; ok {
		t.Errorf("the rule read carries the list's state: %s", g.raw)
	}
}

// unit:rule-link-routes (plan #579 §3.6, §5): the pin body's shape and target checks before any
// call, 404 for a path off the uid pattern, 409 unlinked, 428 without If-Match, and the answers.
func TestRuleLinkRoutes(t *testing.T) {
	pinPath := rulesPath + "/r1/links"
	ifMatch := map[string]string{"If-Match": `"3"`}
	reasonOf := func(r ruleResp) string {
		e, _ := r.body["error"].(map[string]any)
		h, _ := e["hint"].(map[string]any)
		s, _ := h["reason"].(string)
		return s
	}
	for _, tc := range []struct{ name, body, field string }{
		{"neither panel nor newPanel", `{"board":"b"}`, " rule.pin.target.invalid"},
		{"both", `{"board":"b","panel":"p","refs":["A"],"newPanel":true}`, " rule.pin.target.invalid"},
		{"refs required", `{"board":"b","panel":"p"}`, "/refs rule.pin.refs.required"},
		{"refs unexpected", `{"board":"b","newPanel":true,"refs":["A"]}`, "/refs rule.pin.refs.unexpected"},
		{"newPanel false", `{"board":"b","newPanel":false}`, "/newPanel rule.json.type"},
		{"unknown key", `{"board":"b","newPanel":true,"x":1}`, "/x rule.json.unknownKey"},
		{"board required", `{"newPanel":true}`, "/board rule.json.required"},
	} {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, pinPath, tc.body, ifMatch)
		code, msg, fields := errorOf(r)
		if r.status != http.StatusBadRequest || code != "invalid" || msg != "invalid pin" || !slices.Equal(fields, []string{tc.field}) || len(f.calls) != 0 {
			t.Errorf("%s: %d %s calls %v, want 400 invalid pin [%s] and no call", tc.name, r.status, r.raw, f.calls, tc.field)
		}
	}
	t.Run("pin", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, pinPath, `{"board":"b","panel":"p-1","refs":["A","C"]}`, ifMatch)
		if r.status != http.StatusOK || r.header.Get("ETag") != `"3"` || r.body["changed"] != true || f.ifMatch != 3 ||
			f.pin.Board != "b" || f.pin.Panel != "p-1" || !slices.Equal(f.pin.Refs, []string{"A", "C"}) || f.pin.NewPanel {
			t.Fatalf("pin: %d %s pin %+v", r.status, r.raw, f.pin)
		}
	})
	t.Run("off pattern 404", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		for _, tc := range []struct{ method, path string }{
			{http.MethodPost, rulesPath + "/A_B/links"},
			{http.MethodGet, rulesPath + "/A_B/links/b/p/drift"},
			{http.MethodGet, rulesPath + "/r1/links/B_X/p/drift"},
			{http.MethodPost, rulesPath + "/r1/links/b/P_X/resync"},
		} {
			r := doRule(t, ruleServer(f), tc.method, tc.path, `{"board":"b","newPanel":true}`, ifMatch)
			if code, _, _ := errorOf(r); r.status != http.StatusNotFound || code != "not_found" {
				t.Errorf("%s %s: %d %s, want 404", tc.method, tc.path, r.status, r.raw)
			}
		}
		if len(f.calls) != 0 {
			t.Errorf("calls %v, want none", f.calls)
		}
	})
	t.Run("unlinked 409", func(t *testing.T) {
		f := &fakeRules{rule: testRule(), err: core.ErrLinkUnlinked}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath+"/r1/links/b/p-1/resync", "", ifMatch)
		if code, msg, _ := errorOf(r); r.status != http.StatusConflict || code != "conflict" || reasonOf(r) != "unlinked" ||
			msg != "the linked panel is not on the board" {
			t.Fatalf("resync of an unlinked link: %d %s", r.status, r.raw)
		}
	})
	t.Run("panel changed 409", func(t *testing.T) {
		f := &fakeRules{rule: testRule(), err: core.ErrLinkPanelChanged}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath+"/r1/links/b/p-1/resync", "", ifMatch)
		if code, _, _ := errorOf(r); r.status != http.StatusConflict || code != "conflict" || reasonOf(r) != "panelChanged" {
			t.Fatalf("resync of a moved panel: %d %s, want 409 conflict panelChanged", r.status, r.raw)
		}
	})
	t.Run("resync expect body", func(t *testing.T) {
		hash := "sha256:" + strings.Repeat("ab", 32)
		f := &fakeRules{rule: testRule()}
		r := doRule(t, ruleServer(f), http.MethodPost, rulesPath+"/r1/links/b/p-1/resync",
			`{"expect":{"boardVersion":43,"panelHash":"`+hash+`"}}`, ifMatch)
		if r.status != http.StatusOK || f.ifMatch != 3 || f.expect == nil || f.expect.BoardVersion != 43 || f.expect.PanelHash != hash {
			t.Fatalf("resync with expect: %d %s expect %+v, want 200 and {43 %s} passed", r.status, r.raw, f.expect, hash)
		}
		f = &fakeRules{rule: testRule()}
		if r := doRule(t, ruleServer(f), http.MethodPost, rulesPath+"/r1/links/b/p-1/resync", "", ifMatch); r.status != http.StatusOK || f.expect != nil {
			t.Fatalf("resync without a body: %d %s expect %+v, want 200 and none", r.status, r.raw, f.expect)
		}
		f = &fakeRules{rule: testRule()}
		r = doRule(t, ruleServer(f), http.MethodPost, rulesPath+"/r1/links/b/p-1/resync", `{"expect":{"boardVersion":0,"panelHash":"x"}}`, ifMatch)
		if code, _, fields := errorOf(r); r.status != http.StatusBadRequest || code != "invalid" ||
			!slices.Equal(fields, []string{"/expect/boardVersion rule.json.type"}) || len(f.calls) != 0 {
			t.Fatalf("resync with a bad expect: %d %s calls %v, want 400 and no call", r.status, r.raw, f.calls)
		}
	})
	t.Run("no If-Match 428", func(t *testing.T) {
		f := &fakeRules{rule: testRule()}
		for _, tc := range []struct{ path, body string }{{pinPath, `{"board":"b","newPanel":true}`}, {rulesPath + "/r1/links/b/p-1/resync", ""}} {
			if r := doRule(t, ruleServer(f), http.MethodPost, tc.path, tc.body, nil); r.status != http.StatusPreconditionRequired {
				t.Errorf("%s: %d, want 428", tc.path, r.status)
			}
		}
		if len(f.calls) != 0 {
			t.Errorf("calls %v, want none", f.calls)
		}
	})
	t.Run("drift", func(t *testing.T) {
		v, ph := int64(43), "sha256:"+strings.Repeat("1", 64)
		f := &fakeRules{rule: testRule(), drift: core.LinkDrift{Status: core.RuleLinkStatus{Board: "b", Panel: "p-1", State: core.LinkDrifted, Drift: "panel"},
			BoardVersion: &v, SourceVersion: 42, SourceHash: "sha256:" + strings.Repeat("0", 64), RuleHash: "sha256:" + strings.Repeat("0", 64),
			PanelHash: &ph, ETag: 7, Refs: []core.LinkDriftRef{{Ref: "A", Rule: &core.LinkQuery{Lang: "promql", Text: "a"}, Panel: &core.LinkQuery{Lang: "promql", Text: "b"}}}}}
		r := doRule(t, ruleServer(f), http.MethodGet, rulesPath+"/r1/links/b/p-1/drift", "", nil)
		want := `{"link":{"board":"b","panel":"p-1","state":"drifted","drift":"panel"},"boardVersion":43,"source":{"boardVersion":42,"queryHash":"sha256:` +
			strings.Repeat("0", 64) + `"},"ruleHash":"sha256:` + strings.Repeat("0", 64) + `","panelHash":"` + ph +
			`","refs":[{"ref":"A","rule":{"lang":"promql","text":"a"},"panel":{"lang":"promql","text":"b"},"same":false}]}`
		if r.status != http.StatusOK || strings.TrimSpace(string(r.raw)) != want || r.header.Get("ETag") != `"7"` {
			t.Fatalf("drift: %d %s, want %s with ETag \"7\"", r.status, r.raw, want)
		}
	})
}

// TestRuleJSONManagedFolder (#672 §3.3): managedBy only when set; folder when known.
func TestRuleJSONManagedFolder(t *testing.T) {
	keys := func(v any) map[string]any {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(b, &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	r := testRule()
	r.Folder = "root"
	m := keys(toRuleJSON(r))
	if _, ok := m["managedBy"]; ok {
		t.Errorf("unmanaged rule has managedBy: %v", m)
	}
	if m["folder"] != "root" {
		t.Errorf("folder %v, want root", m["folder"])
	}
	r.ManagedBy = "git:ops"
	if m = keys(toRuleJSON(r)); m["managedBy"] != "git:ops" || m["folder"] != "root" {
		t.Errorf("managed rule: managedBy %v, folder %v", m["managedBy"], m["folder"])
	}
	item := core.RuleListItem{RuleSummary: r.RuleSummary, ManagedBy: "terraform"}
	if m = keys(toRuleListItemJSON(item)); m["managedBy"] != "terraform" {
		t.Errorf("list item managedBy %v", m["managedBy"])
	}
	item.ManagedBy = ""
	if m = keys(toRuleListItemJSON(item)); m["managedBy"] != nil {
		t.Errorf("unmanaged list item has managedBy: %v", m["managedBy"])
	}
}
