package gateway

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

const cardinalityPath = "/api/dash/v1/prom/cardinality"

func get(h http.Handler, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func cardinalitySource(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/api/v1/status/tsdb":
		writeJSONBody(w, `{"status":"success","data":{"headStats":{"numSeries":165},"seriesCountByMetricName":[{"name":"http_a","value":5},{"name":"http_b","value":100},{"name":"up","value":60}]}}`)
	case "/api/v1/query":
		writeJSONBody(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"__name__":"up"},"value":[1,"2"]},{"metric":{"__name__":"http_b"},"value":[1,"40"]}]}}`)
	case "/api/v1/series":
		writeJSONBody(w, `{"status":"success","data":[{"__name__":"http_b","pod":"1","job":"a"},{"__name__":"http_b","pod":"2","job":"a"},{"__name__":"http_b","pod":"3","job":"b"}]}`)
	}
}

// unit:cardinality (T07-034).
func TestCardinality(t *testing.T) {
	u := newLogUpstream(t, cardinalitySource)
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	ask := func(q string) string {
		out := getJSON[api.PromCardinalityResponse](t, get(h, cardinalityPath+"?tenant=demo"+q))
		if out.AsOf != goldenNow.UnixMilli() {
			t.Errorf("as of %d", out.AsOf)
		}
		return fmt.Sprintf("%v %v %v", out.Total, out.Matched, out.Top)
	}
	for q, want := range map[string]string{
		"":                             "{3 165} {3 165} [{http_b 100} {up 60} {http_a 5}]",
		"&prefix=http_&limit=1":        "{3 165} {2 105} [{http_b 100}]",
		"&name=up&name=http_a&name=no": "{3 165} {2 65} [{up 60} {http_a 5}]",
		"&prefix=no":                   "{3 165} {0 0} []",
		`&match=%7Bjob%3D%22a%22%7D`:   "{2 42} {2 42} [{http_b 40} {up 2}]",
	} {
		if got := ask(q); got != want {
			t.Errorf("%s:\n got %s\nwant %s", q, got, want)
		}
	}
	// The whole list was read once for all, and the selector's.
	if reqs := u.requests(); len(reqs) != 2 {
		t.Errorf("%d requests", len(reqs))
	} else {
		for _, r := range reqs {
			if r.Path == "/api/v1/query" && r.Form.Get("query") != `count by (__name__) ({job="a"})` {
				t.Error(r.Form)
			}
		}
	}
	out := getJSON[api.PromMetricCardinalityResponse](t, get(h, cardinalityPath+"/http_b?tenant=demo"))
	if out.Series != 3 || !out.Complete || len(out.Labels) != 2 || out.Labels[0].Name != "pod" || out.Labels[0].Distinct != 3 ||
		out.Labels[1].Top[0] != (api.LabelValueSeries{Value: "a", Series: 2}) {
		t.Errorf("%+v", out)
	}
	getJSON[api.PromMetricCardinalityResponse](t, get(h, cardinalityPath+"/a%2Fb%20c?tenant=demo"))
	if reqs := u.requests(); reqs[len(reqs)-1].Form.Get("match[]") != `{__name__="a/b c"}` {
		t.Error(reqs[len(reqs)-1].Form)
	}
}

func TestCardinalityRefusals(t *testing.T) {
	u := newLogUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(422)
		_, _ = w.Write([]byte(`{"status":"error","errorType":"x","error":"private words"}`))
	})
	h, _ := queryGateway(t, u.URL, pulsusdb.Options{})
	for q, want := range map[string][2]string{
		"?tenant=demo&limit=0":                         {"/limit", "field.range"},
		"?tenant=demo&limit=x":                         {"/limit", "field.type"},
		"?tenant=demo&match=up%20or%20down":            {"/match", "query.invalid"},
		"?tenant=demo&match=up)%20or%20(down":          {"/match", "query.invalid"},
		"?tenant=demo&name=" + longName:                {"/name", "field.range"},
		"?tenant=demo&prefix=" + longName:              {"/prefix", "field.range"},
		"?tenant=demo" + strings.Repeat("&name=a", 51): {"/name", "field.range"},
		"?":                             {"", "tenant.invalid"},
		"/" + longName + "?tenant=demo": {"/metric", "field.range"},
	} {
		wantError(t, q[:min(40, len(q))], get(h, cardinalityPath+q), 400, "invalid", want[0], want[1])
	}
	if n := len(u.requests()); n != 0 {
		t.Errorf("%d requests", n)
	}
	for range 2 { // and an error isn't kept
		if e := wantError(t, "too broad", get(h, cardinalityPath+"/up?tenant=demo"), 422, "too_broad", "-", ""); strings.Contains(e.Error.Message, "private") {
			t.Error(e.Error.Message)
		}
	}
	if n := len(u.requests()); n != 2 {
		t.Errorf("%d requests", n)
	}
}

var longName = strings.Repeat("a", 257)

func TestRecentAnswers(t *testing.T) {
	now := time.Unix(1000, 0)
	c := recent{now: func() time.Time { return now }, age: cardinalityAge, most: cardinalityKept}
	for i := range cardinalityKept + 1 {
		c.put(fmt.Sprint(i), i)
		now = now.Add(time.Millisecond)
	}
	if _, ok := c.get("0"); ok || len(c.m) != cardinalityKept {
		t.Errorf("%d kept, the oldest: %v", len(c.m), ok)
	}
	if v, ok := c.get("1"); !ok || v != 1 {
		t.Error("the second")
	}
	now = now.Add(cardinalityAge)
	if _, ok := c.get("1"); ok {
		t.Error("after a minute")
	}
}

// What is another tenant's, another scope's or a program's is never the same request.
func TestKeysKeepTenantsApart(t *testing.T) {
	rc := func(mod func(*core.RequestCtx)) *core.RequestCtx {
		c := &core.RequestCtx{Tenant: core.TenantCtx{Binding: core.TenantBinding{ID: demoBindingID, DatasourceURL: "http://127.0.0.1:1", Kind: "pulsusdb"}},
			Scope: core.FullTenantScope(), Principal: core.LocalPrincipal}
		mod(c)
		return c
	}
	same := key(rc(func(*core.RequestCtx) {}), "x", "q")
	if key(rc(func(c *core.RequestCtx) { c.Principal.ID = "somebody-else" }), "x", "q") != same {
		t.Error("another person of the same tenant")
	}
	for name, mod := range map[string]func(*core.RequestCtx){
		"binding": func(c *core.RequestCtx) { c.Tenant.Binding.ID = uuid.New() },
		"org":     func(c *core.RequestCtx) { c.Tenant.Binding.ScopeOrgID = "b" },
		"access":  func(c *core.RequestCtx) { c.Tenant.Binding.CredentialsRef = "b" },
		"change":  func(c *core.RequestCtx) { c.Tenant.Binding.ScopeSeq++ },
		"scope":   func(c *core.RequestCtx) { c.Scope = core.DataScope{} },
		"token":   func(c *core.RequestCtx) { c.Actor.Token = uuid.New() },
	} {
		if key(rc(mod), "x", "q") == same {
			t.Error(name)
		}
	}
}

func TestAnalysisNeedsTheFullScope(t *testing.T) {
	u := newLogUpstream(t, cardinalitySource)
	a := analysisServer(u.URL, pulsusdb.Options{})
	r := httptest.NewRequest("GET", cardinalityPath+"?tenant=demo", nil)
	r = r.WithContext(context.WithValue(r.Context(), requestCtxKey{}, &core.RequestCtx{Principal: core.LocalPrincipal}))
	w := httptest.NewRecorder()
	a.serveCardinality(w, r)
	if w.Code != 403 || len(u.requests()) != 0 {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	// Nor is a kept answer given: the client, which refuses such a scope too, isn't asked for that.
	view, _ := a.q.d.Bootstrap(context.Background())
	rc := dataRequestCtx(r, core.TenantCtx{Org: pdbOrg, Binding: view.Bindings[0]})
	a.recent.put(key(rc, "metrics", ""), &metricCounts{})
	w = httptest.NewRecorder()
	if a.serveCardinality(w, r); w.Code != 403 {
		t.Errorf("a kept answer: %d %s", w.Code, w.Body)
	}
}
