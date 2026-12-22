package gateway

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakePolicies is an in-memory NotificationPolicies: a save at the head version writes the next
// one, any other is a conflict.
type fakePolicies struct {
	version int64
	saves   int
	written int
	dest    *policy.DestRequest
}

func (f *fakePolicies) SaveAsWritten(ctx context.Context, rc *core.RequestCtx, ifMatch int64, raw []byte) (policy.SaveResult, error) {
	f.written++
	return f.Save(ctx, rc, ifMatch, raw)
}

func (f *fakePolicies) Destinations(_ context.Context, _ *core.RequestCtx, req policy.DestRequest) (policy.DestResult, error) {
	f.dest = &req
	if req.Draft != nil {
		if _, fe := policy.ParseTree(req.Draft); fe != nil {
			return policy.DestResult{}, &policy.ValidationError{Fields: fe}
		}
	}
	return policy.DestResult{Version: f.version, Scope: "all", Routes: []policy.RouteDest{}, Labels: []policy.LabelValues{}, Rules: []policy.RuleDest{}}, nil
}

func (f *fakePolicies) RouteSets(context.Context, *core.RequestCtx, []map[string]string) (policy.RouteSetsResult, error) {
	return policy.RouteSetsResult{}, nil
}

func (f *fakePolicies) Get(context.Context, *core.RequestCtx) (policy.View, error) {
	return policy.View{Version: f.version, BuiltIn: f.version == 0}, nil
}

func (f *fakePolicies) Save(_ context.Context, _ *core.RequestCtx, ifMatch int64, raw []byte) (policy.SaveResult, error) {
	f.saves++
	tr, fe := policy.ParseTree(raw)
	if fe != nil {
		return policy.SaveResult{}, &policy.ValidationError{Fields: fe}
	}
	if ifMatch != f.version {
		return policy.SaveResult{}, &policy.ConflictError{Current: policy.View{Version: f.version}}
	}
	f.version++
	return policy.SaveResult{View: policy.View{Tree: tr, Version: f.version}, Changed: true}, nil
}

func (f *fakePolicies) Simulate(context.Context, *core.RequestCtx, policy.SimRequest) (policy.SimResult, error) {
	return policy.SimResult{}, nil
}

func (f *fakePolicies) Import(_ context.Context, _ *core.RequestCtx, raw []byte, o policy.ImportOptions) (policy.ImportResult, error) {
	f.saves++
	im, err := policy.ImportYAML(raw, nil)
	if err != nil {
		return policy.ImportResult{}, err
	}
	if !o.DryRun && o.IfMatch != f.version {
		return policy.ImportResult{}, &policy.ConflictError{Current: policy.View{Version: f.version}}
	}
	if !o.DryRun {
		f.version++
	}
	return policy.ImportResult{DryRun: o.DryRun, View: policy.View{Tree: im.Tree, Version: f.version}, Changed: true, Version: f.version}, nil
}

func (f *fakePolicies) Export(context.Context, *core.RequestCtx, string) ([]byte, int64, error) {
	return []byte("route: {}\n"), f.version, nil
}

const policyImportPath = "/api/dash/v1/alerting/notification-policy/import"

// TestImportGateway (#635 §3.3): the import route's refusals before the service decides: a body
// that is not application/yaml is 415, one over 1 MiB 413, a commit without If-Match 428, with a
// stale one 409, and a document that is not plain YAML 400 policy.import.yaml with its line.
func TestImportGateway(t *testing.T) {
	f := &fakePolicies{version: 1}
	h := New(Deps{Policies: f, Org: core.OrgID{1}})
	yaml := map[string]string{"Content-Type": "application/yaml"}
	doc := "route:\n  group_by: [alertname]\n"
	if r := doRule(t, h, "POST", policyImportPath+"?dryRun=true", doc, map[string]string{"Content-Type": "application/json"}); r.status != 415 {
		t.Errorf("JSON body = %d %s, want 415", r.status, r.raw)
	}
	big := "route:\n  group_by: [" + strings.Repeat("a", policy.MaxBodyBytes) + "]\n"
	if r := doRule(t, h, "POST", policyImportPath+"?dryRun=true", big, yaml); r.status != 413 {
		t.Errorf("1 MiB + 1 = %d, want 413", r.status)
	}
	if r := doRule(t, h, "POST", policyImportPath+"?dryRun=false", doc, yaml); r.status != 428 {
		t.Errorf("commit without If-Match = %d %s, want 428", r.status, r.raw)
	}
	withMatch := map[string]string{"Content-Type": "application/yaml", "If-Match": `"0"`}
	if r := doRule(t, h, "POST", policyImportPath+"?dryRun=false", doc, withMatch); r.status != 409 || r.body["current"] == nil {
		t.Errorf("stale If-Match = %d %s, want 409 with current", r.status, r.raw)
	}
	r := doRule(t, h, "POST", policyImportPath+"?dryRun=true", "route:\n  receiver: a\n  receiver: b\n", yaml)
	if _, _, fields := errorOf(r); r.status != 400 || !slices.Equal(fields, []string{" policy.import.yaml"}) || !strings.Contains(string(r.raw), `"line":3`) {
		t.Errorf("duplicate key = %d %s, want 400 policy.import.yaml at line 3", r.status, r.raw)
	}
	if r := doRule(t, h, "POST", policyImportPath+"?dryRun=true", doc, yaml); r.status != 200 || r.body["dryRun"] != true {
		t.Errorf("dry run = %d %s, want 200", r.status, r.raw)
	}
	if f.saves != 3 {
		t.Errorf("the service saw %d imports, want 3 (the stale, the bad YAML and the dry run)", f.saves)
	}
}

const policyPath = "/api/dash/v1/alerting/notification-policy"

// TestPolicyFirstPutGateway (§3.4, R1-1, R1-12): If-Match "0" is the first save, once; If-Match
// is required and strong; the body is at most 1 MiB and a JSON object.
func TestPolicyFirstPutGateway(t *testing.T) {
	f := &fakePolicies{}
	h := New(Deps{Policies: f, Org: core.OrgID{1}})
	body := `{"groupBy":["alertname"],"routes":[]}`
	r := doRule(t, h, "PUT", policyPath, body, map[string]string{"If-Match": `"0"`})
	if r.status != 200 || r.header.Get("ETag") != `"1"` {
		t.Fatalf("first PUT = %d %s (ETag %s), want 200 v1", r.status, r.raw, r.header.Get("ETag"))
	}
	if p, _ := r.body["policy"].(map[string]any); p == nil || p["version"] != float64(1) || r.body["changed"] != true {
		t.Errorf("first PUT body %s", r.raw)
	}
	if r := doRule(t, h, "PUT", policyPath, body, map[string]string{"If-Match": `"0"`}); r.status != 409 || r.body["current"] == nil {
		t.Errorf("second PUT \"0\" = %d %s, want 409 with current", r.status, r.raw)
	}
	if r := doRule(t, h, "PUT", policyPath, body, nil); r.status != 428 {
		t.Errorf("no If-Match = %d, want 428", r.status)
	}
	if r := doRule(t, h, "PUT", policyPath, body, map[string]string{"If-Match": `W/"1"`}); r.status != 400 {
		t.Errorf("weak If-Match = %d, want 400", r.status)
	}
	big := `{"routes":[],"groupBy":["` + strings.Repeat("a", policy.MaxBodyBytes) + `"]}`
	r = doRule(t, h, "PUT", policyPath, big, map[string]string{"If-Match": `"1"`})
	if _, _, fields := errorOf(r); r.status != 413 || !slices.Equal(fields, []string{" policy.limits.size"}) {
		t.Errorf("1 MiB + 1 = %d %v, want 413 policy.limits.size", r.status, fields)
	}
	r = doRule(t, h, "PUT", policyPath, "null", map[string]string{"If-Match": `"1"`})
	if _, _, fields := errorOf(r); r.status != 400 || !slices.Equal(fields, []string{" policy.schema.invalid"}) {
		t.Errorf("null = %d %v, want 400 policy.schema.invalid at \"\"", r.status, fields)
	}
	if f.saves != 2 {
		t.Errorf("the service saw %d saves, want 2 (the refused requests never reach it)", f.saves)
	}
	if r := doRule(t, h, "GET", policyPath, "", nil); r.status != 200 || r.header.Get("ETag") != `"1"` {
		t.Errorf("GET = %d %s", r.status, r.raw)
	}
}

// TestSimulateRawTypes (§3.4): a null label value or a null version is a 400, not "" or the
// default version.
func TestSimulateRawTypes(t *testing.T) {
	h := New(Deps{Policies: &fakePolicies{}, Org: core.OrgID{1}})
	for body, ptr := range map[string]string{
		`{"labels":{"team":null}}`:                   "/labels/team",
		`{"labels":{"team":"a"},"version":null}`:     "/version",
		`{"labels":{"team":1}}`:                      "/labels/team",
		`{"labels":{"team":"a"},"version":"latest"}`: "/version",
		`{"labels":{}}`:                              "/labels",
		`{"Labels":{"team":"a"}}`:                    "/Labels",
	} {
		r := doRule(t, h, "POST", "/api/dash/v1/alerting/routing/simulate", body, nil)
		if _, _, fields := errorOf(r); r.status != 400 || !slices.Equal(fields, []string{ptr + " policy.schema.invalid"}) {
			t.Errorf("%s = %d %v, want 400 at %s", body, r.status, fields, ptr)
		}
	}
	if r := doRule(t, h, "POST", "/api/dash/v1/alerting/routing/simulate", `{"labels":{"team":"a"},"version":"head"}`, nil); r.status != 200 {
		t.Errorf("a valid request = %d %s", r.status, r.raw)
	}
}

// TestPolicyPutRejectsNUL (review r4 #16): a NUL in a route name is a 400 policy.schema.invalid,
// not a store failure.
func TestPolicyPutRejectsNUL(t *testing.T) {
	h := New(Deps{Policies: &fakePolicies{}, Org: core.OrgID{1}})
	r := doRule(t, h, "PUT", policyPath, `{"routes":[{"name":"a\u0000b"}]}`, map[string]string{"If-Match": `"0"`})
	if _, _, fields := errorOf(r); r.status != 400 || !slices.Equal(fields, []string{"/routes/0/name policy.schema.invalid"}) {
		t.Errorf("PUT = %d %v, want 400 /routes/0/name policy.schema.invalid", r.status, fields)
	}
}

// ownerSimPolicies answers a simulation with an owner-of-origin match and a plain one.
type ownerSimPolicies struct{ fakePolicies }

func (f *ownerSimPolicies) Simulate(context.Context, *core.RequestCtx, policy.SimRequest) (policy.SimResult, error) {
	fb, owner, plain := "fallback", "r1|@owner:fallback|@incident", "r1|cp-a|{}"
	return policy.SimResult{Version: 1, Matches: []policy.SimMatch{
		{RouteID: "r1", RoutePath: []string{"r1"}, Receiver: policy.SimReceiver{Ref: fb, UID: &fb, Name: &fb}, GroupBy: []string{"@incident"},
			GroupLabels: map[string]string{}, GroupKey: &owner, OwnerOfOrigin: true},
		{RouteID: "r2", RoutePath: []string{"r1", "r2"}, Receiver: policy.SimReceiver{Ref: "cp-a", Missing: true}, GroupBy: []string{},
			GroupLabels: map[string]string{}, GroupKey: &plain}}}, nil
}

// TestPolicyOwnerOfOriginWire (ALR-072, #703 §3.4): ownerOfOrigin round-trips through PUT on the
// root and a route; null is policy.schema.invalid at its pointer; every simulation match carries
// the required ownerOfOrigin (true with the fallback as receiver, false otherwise).
func TestPolicyOwnerOfOriginWire(t *testing.T) {
	f := &ownerSimPolicies{}
	h := New(Deps{Policies: f, Org: core.OrgID{1}})
	body := `{"receiver":"fallback","groupBy":["@incident"],"ownerOfOrigin":true,"routes":[{"matchers":[],"ownerOfOrigin":false}]}`
	r := doRule(t, h, "PUT", policyPath, body, map[string]string{"If-Match": `"0"`})
	if r.status != 200 {
		t.Fatalf("PUT = %d %s", r.status, r.raw)
	}
	p, _ := r.body["policy"].(map[string]any)
	tree, _ := p["policy"].(map[string]any)
	routes, _ := tree["routes"].([]any)
	if tree["ownerOfOrigin"] != true || len(routes) != 1 || routes[0].(map[string]any)["ownerOfOrigin"] != false {
		t.Errorf("PUT body %s, want ownerOfOrigin true on the root and false on the route", r.raw)
	}
	r = doRule(t, h, "PUT", policyPath, `{"groupBy":["@incident"],"ownerOfOrigin":null,"routes":[]}`, map[string]string{"If-Match": `"1"`})
	if _, _, fields := errorOf(r); r.status != 400 || !slices.Equal(fields, []string{"/ownerOfOrigin policy.schema.invalid"}) {
		t.Errorf("null = %d %v, want 400 /ownerOfOrigin policy.schema.invalid", r.status, fields)
	}
	r = doRule(t, h, "POST", "/api/dash/v1/alerting/routing/simulate", `{"labels":{"alertname":"A"}}`, nil)
	ms, _ := r.body["matches"].([]any)
	if r.status != 200 || len(ms) != 2 {
		t.Fatalf("simulate = %d %s", r.status, r.raw)
	}
	m0, m1 := ms[0].(map[string]any), ms[1].(map[string]any)
	rcv, _ := m0["receiver"].(map[string]any)
	if m0["ownerOfOrigin"] != true || rcv["uid"] != "fallback" || m0["groupKey"] != "r1|@owner:fallback|@incident" {
		t.Errorf("owner match %v, want ownerOfOrigin true, receiver fallback", m0)
	}
	if v, ok := m1["ownerOfOrigin"]; !ok || v != false {
		t.Errorf("plain match %v, want ownerOfOrigin false present", m1)
	}
}

// TestDestinationsGateway (#764 §3.1): a question is decoded strictly, with the pointer of what is
// wrong; a refused draft's fields are under /policy; one rule reaches the service as sent.
func TestDestinationsGateway(t *testing.T) {
	const path = "/api/dash/v1/alerting/routing/destinations"
	f := &fakePolicies{version: 3}
	h := New(Deps{Policies: f, Org: core.OrgID{1}})
	many := make([]string, 65)
	for i := range many {
		many[i] = `"l` + strconv.Itoa(i) + `":"x"`
	}
	for body, ptr := range map[string]string{
		`[]`:                  "",
		`{"Policy":{}}`:       "/Policy",
		`{"policy":null}`:     "/policy",
		`{"rule":null}`:       "/rule",
		`{"rule":{"a/b":""}}`: "/rule/a~1b",
		`{"rule":{"severity":"SEV1","labels":{}}}`:                                        "/rule/title",
		`{"rule":{"title":"T","severity":null,"labels":{}}}`:                              "/rule/severity",
		`{"rule":{"title":"T","severity":"SEV1"}}`:                                        "/rule/labels",
		`{"rule":{"uid":1,"title":"T","severity":"","labels":{}}}`:                        "/rule/uid",
		`{"rule":{"title":"T","severity":"","labels":{"team":null}}}`:                     "/rule/labels/team",
		`{"rule":{"title":"T","severity":"","labels":{` + strings.Join(many, ",") + `}}}`: "/rule/labels",
		`{"policy":{"routes":[{"nope":1}]}}`:                                              "/policy/routes/0/nope",
	} {
		r := doRule(t, h, "POST", path, body, nil)
		if _, _, fields := errorOf(r); r.status != 400 || !slices.Equal(fields, []string{ptr + " policy.schema.invalid"}) {
			t.Errorf("%.80s = %d %v, want 400 at %q", body, r.status, fields, ptr)
		}
	}
	if r := doRule(t, h, "POST", path, `{"policy":{"receiver":"`+strings.Repeat("a", policy.MaxBodyBytes)+`"}}`, nil); r.status != 413 {
		t.Errorf("1 MiB and more = %d, want 413", r.status)
	}
	r := doRule(t, h, "POST", path, `{"rule":{"title":"","severity":"SEV1","labels":{"team":"a"}}}`, nil)
	if r.status != 200 || r.header.Get("Cache-Control") != "no-store" || r.body["version"] != float64(3) {
		t.Errorf("one rule = %d %s (Cache-Control %q)", r.status, r.raw, r.header.Get("Cache-Control"))
	}
	if d := f.dest; d == nil || d.Rule == nil || d.Rule.Severity != "SEV1" || d.Rule.Labels["team"] != "a" || d.Draft != nil || !d.Readable.All {
		t.Errorf("the service was asked %+v", d)
	}
}

// TestSaveAsWrittenGateway (#764 §3.2): newRoutes=asWritten stores as written, absent keeps the
// default, another value is 400.
func TestSaveAsWrittenGateway(t *testing.T) {
	f := &fakePolicies{}
	h := New(Deps{Policies: f, Org: core.OrgID{1}})
	for i, c := range []struct {
		query           string
		status, written int
	}{{"", 200, 0}, {"?newRoutes=asWritten", 200, 1}, {"?newRoutes=x", 400, 1}, {"?newRoutes=", 400, 1}} {
		r := doRule(t, h, "PUT", policyPath+c.query, `{"routes":[]}`, map[string]string{"If-Match": `"` + strconv.FormatInt(f.version, 10) + `"`})
		if r.status != c.status || f.written != c.written {
			t.Errorf("%d: %q = %d, %d as written, want %d, %d", i, c.query, r.status, f.written, c.status, c.written)
		}
	}
}
