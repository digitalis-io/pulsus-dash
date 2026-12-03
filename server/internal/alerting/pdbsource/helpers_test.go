package pdbsource_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

var (
	testOrg   = core.OrgID(uuid.MustParse("01900000-0000-7000-8000-0000000000aa"))
	otherOrg  = core.OrgID(uuid.MustParse("01900000-0000-7000-8000-0000000000bb"))
	bindingID = uuid.MustParse("01900000-0000-7000-8000-000000000001")
	ruleID    = uuid.MustParse("01900000-0000-7000-8000-0000000000f1")
	ownerSA   = uuid.MustParse("01900000-0000-7000-8000-0000000000e1")
	// tick is the evaluation time of the unit tests (2026-01-01T01:00:00Z).
	tick = time.UnixMilli(1767229200000).UTC()
)

func binding(url string) core.TenantBinding {
	return core.TenantBinding{OrgID: testOrg, ID: bindingID, Slug: "demo", DatasourceURL: url, Kind: "pulsusdb"}
}

func ptr[T any](v T) *T { return &v }

// spec is a threshold rule above 0 on one data query A of lang.
func spec(lang, text string) rulespec.Rule {
	return rulespec.Rule{Title: "rule", OwnerTeam: "team", Kind: "threshold",
		Queries:   []rulespec.Query{{Ref: "A", Lang: lang, Text: text}},
		Condition: rulespec.Condition{Type: "threshold", Ref: ptr("A"), Op: ptr("above"), Value: ptr(0.0)},
		Interval:  "1m", For: "0", Severity: "SEV2"}
}

// ruleOf compiles s as the evaluator's cache does, bound to the binding at url.
func ruleOf(t *testing.T, s rulespec.Rule, url string) *eval.Rule {
	t.Helper()
	cr, err := alertcore.FromSpec(&s)
	if err != nil {
		t.Fatalf("FromSpec: %v", err)
	}
	return &eval.Rule{Org: testOrg, ID: ruleID, UID: "r-1", Version: 1, OwnerSA: ownerSA, Spec: s, Core: cr,
		Interval: time.Duration(cr.IntervalMs) * time.Millisecond, Binding: bindingID, Tenant: binding(url), Notify: true}
}

// seenReq is one request an upstream received.
type seenReq struct {
	Method, Path, Query, Time string
}

// upstream is a PulsusDB stand-in: it records each request and answers with h.
type upstream struct {
	*httptest.Server
	mu   sync.Mutex
	reqs []seenReq
}

func newUpstream(t *testing.T, h func(w http.ResponseWriter, r *http.Request)) *upstream {
	t.Helper()
	u := &upstream{}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		u.mu.Lock()
		u.reqs = append(u.reqs, seenReq{Method: r.Method, Path: r.URL.Path, Query: r.Form.Get("query"), Time: r.Form.Get("time")})
		u.mu.Unlock()
		h(w, r)
	}))
	t.Cleanup(u.Close)
	return u
}

func (u *upstream) requests() []seenReq {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]seenReq(nil), u.reqs...)
}

func (u *upstream) reset() {
	u.mu.Lock()
	u.reqs = nil
	u.mu.Unlock()
}

// reply writes a JSON body with status.
func reply(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

const emptyVector = `{"status":"success","data":{"resultType":"vector","result":[]}}`

// source is a Source over a fresh client; types nil gives the source its own cache.
func source(types promplan.TypesSource, o ...func(*pdbsource.Options)) (*pdbsource.Source, *pulsusdb.Client) {
	c := pulsusdb.New(pulsusdb.Options{})
	opts := pdbsource.Options{PulsusDB: c, Types: types}
	for _, f := range o {
		f(&opts)
	}
	return pdbsource.New(opts), c
}

func ctxWithin(t *testing.T, d time.Duration) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	t.Cleanup(cancel)
	return ctx
}

// probe is the gateway's readiness probe of the tests.
type probe struct{}

func (probe) Ping(context.Context) error                   { return nil }
func (probe) SchemaVersion(context.Context) (int64, error) { return 1, nil }

// panelGateway is a gateway whose organisation has the binding demo at url, over client c (a new
// one when nil), with the metric types types.
func panelGateway(url string, c *pulsusdb.Client, types promplan.TypesSource) http.Handler {
	if c == nil {
		c = pulsusdb.New(pulsusdb.Options{})
	}
	view := core.BootstrapView{Org: core.Org{ID: testOrg, Slug: "default", Name: "Default organisation"}, Bindings: []core.TenantBinding{binding(url)}}
	return gateway.New(gateway.Deps{
		Logger: slog.New(slog.DiscardHandler), Probe: probe{}, SchemaLatest: 1,
		Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil },
		Now:       func() time.Time { return tick }, PulsusDB: c, Types: types,
	})
}

// routeResult is what a panel route answered: the planned query (from the body or the error) and
// the refusal keys.
type routeResult struct {
	status int
	query  string
	keys   []string
}

func postRoute(t *testing.T, h http.Handler, path string, body any) routeResult {
	t.Helper()
	b, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var doc struct {
		Planned *struct {
			Query string `json:"query"`
		} `json:"planned"`
		Error *struct {
			Planned *struct {
				Query string `json:"query"`
			} `json:"planned"`
			Fields []struct {
				MessageKey string `json:"message_key"`
			} `json:"fields"`
		} `json:"error"`
	}
	// The LogQL range route streams: its first JSON value holds the planned member.
	dec := json.NewDecoder(strings.NewReader(rec.Body.String()))
	if err := dec.Decode(&doc); err != nil {
		t.Fatalf("%s: body %q: %v", path, rec.Body.String(), err)
	}
	out := routeResult{status: rec.Code}
	switch {
	case doc.Planned != nil:
		out.query = doc.Planned.Query
	case doc.Error != nil && doc.Error.Planned != nil:
		out.query = doc.Error.Planned.Query
	}
	if doc.Error != nil {
		for _, f := range doc.Error.Fields {
			out.keys = append(out.keys, f.MessageKey)
		}
	}
	return out
}

// promInstant posts the PromQL instant route at the tick with step_ms 15000.
func promInstant(t *testing.T, h http.Handler, query string, vars map[string]any, filters []map[string]string) routeResult {
	body := map[string]any{"query": query, "at": tick.UnixMilli(), "step_ms": 15000}
	if vars != nil {
		body["vars"] = vars
	}
	if filters != nil {
		body["filters"] = filters
	}
	return postRoute(t, h, "/api/dash/v1/query/promql/instant?tenant=demo", body)
}

// logRange posts the LogQL range route on a 15 s grid (100 px over 1500 s).
func logRange(t *testing.T, h http.Handler, query string, vars map[string]any) routeResult {
	from := tick.UnixMilli() - 1_500_000
	body := map[string]any{"query": query, "from": from, "to": tick.UnixMilli(), "width_px": 100}
	if vars != nil {
		body["vars"] = vars
	}
	return postRoute(t, h, "/api/dash/v1/query/logql/range?tenant=demo", body)
}

// planUpstream answers every PromQL instant query with an empty vector and every LogQL request
// with 400, so the routes answer their plan without streaming.
func planUpstream(t *testing.T) *upstream {
	return newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/logs/") {
			reply(w, http.StatusBadRequest, `{"status":"error","errorType":"bad_data","error":"plan only"}`)
			return
		}
		reply(w, http.StatusOK, emptyVector)
	})
}
