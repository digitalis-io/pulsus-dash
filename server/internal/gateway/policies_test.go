package gateway

import (
	"context"
	"slices"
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
