package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"go.yaml.in/yaml/v3"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// fakeIncidents is a core.AlertIncidents that records its last query and answers err (or a row).
type fakeIncidents struct {
	q     core.AlertIncidentQuery
	id    string
	act   core.IncidentAction
	calls int
	err   error
}

func (f *fakeIncidents) row(id string) core.AlertIncident {
	n, _ := core.ParseIncidentID(id)
	at := time.UnixMilli(1795093200000).UTC()
	return core.AlertIncident{ID: id, Number: n, Title: "Disk", Severity: "SEV2", Status: "open", OpenedAt: at, LastOnsetAt: at, LastActivityAt: at,
		UnownedSince: &at, CareScore: 0.385, AlertCount: 1, ActiveAlertCount: 1, EntityIDs: []string{"e1"}, FirstEntity: "e1"}
}

func (f *fakeIncidents) Incidents(_ context.Context, _ *core.RequestCtx, q core.AlertIncidentQuery) (core.AlertIncidentPage, error) {
	f.calls++
	f.q = q
	if f.err != nil {
		return core.AlertIncidentPage{}, f.err
	}
	return core.AlertIncidentPage{Items: []core.AlertIncident{f.row("INC-2"), f.row("INC-1")}, NextCursor: "c1"}, nil
}

func (f *fakeIncidents) Incident(_ context.Context, _ *core.RequestCtx, id string, _ core.RuleSet, _ core.RuleReadFilter) (core.AlertIncidentDetail, error) {
	f.calls++
	f.id = id
	if f.err != nil {
		return core.AlertIncidentDetail{}, f.err
	}
	r := f.row(id)
	return core.AlertIncidentDetail{AlertIncident: r, Members: []core.AlertIncidentMember{{Rule: "r-1", RuleTitle: "Disk", Instance: strings.Repeat("ab", 16),
		Labels: map[string]string{"entity_id": "e1"}, EntityID: "e1", Severity: "SEV2", State: "firing", JoinedAt: r.OpenedAt, Active: true}},
		Lanes: []core.AlertIncidentLane{{Spans: []core.IncidentSpan{{State: "firing", From: r.OpenedAt}}}}, TimelineFrom: r.OpenedAt.Add(-15 * time.Minute),
		TimelineTo: r.OpenedAt}, nil
}

func (f *fakeIncidents) SetIncident(_ context.Context, _ *core.RequestCtx, id string, a core.IncidentAction, _ core.RuleSet,
	_ core.RuleReadFilter) (core.AlertIncident, error) {
	f.calls++
	f.id, f.act = id, a
	if f.err != nil {
		return core.AlertIncident{}, f.err
	}
	return f.row(id), nil
}

// TestIncidentRoutes (#695 §3.4, spec-first): the five routes parse and answer as the spec says:
// an id other than INC-n is 404 before the service; a body is 400 alerts.incident.body.invalid;
// bad status, from, to and limit are 400 alerts.query.<param>.invalid; the service's errors map
// to 409 alerts.incident.notOpen, 403 incident.partialRead, 403 scope.restricted, 404, 400
// history.cursor.invalid and 503 with the reason; and the spec declares the five operations,
// excluded from server generation.
func TestIncidentRoutes(t *testing.T) {
	org := core.OrgID(uuid.MustParse("11111111-1111-1111-1111-111111111111"))
	const base = "/api/dash/v1/alerting/incidents"
	do := func(svc core.AlertIncidents, method, path, body string) (int, map[string]any) {
		h := New(Deps{AlertIncidents: svc, Org: org})
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}
	reason := func(b map[string]any) string {
		e, _ := b["error"].(map[string]any)
		if h, ok := e["hint"].(map[string]any); ok {
			s, _ := h["reason"].(string)
			return s
		}
		if fs, ok := e["fields"].([]any); ok && len(fs) == 1 {
			m, _ := fs[0].(map[string]any)
			s, _ := m["message_key"].(string)
			return s
		}
		return ""
	}
	svc := &fakeIncidents{}
	if code, b := do(svc, http.MethodGet, base, ""); code != http.StatusOK || len(b["items"].([]any)) != 2 || b["nextCursor"] != "c1" {
		t.Errorf("list: %d %v", code, b)
	}
	if svc.q.Status != core.IncidentStatusOpen || svc.q.Limit != 50 || svc.q.From != nil || !svc.q.Readable.All || svc.q.ReadCheck == nil {
		t.Errorf("default query %+v, want status open, limit 50, every rule with the read check", svc.q)
	}
	if code, _ := do(svc, http.MethodGet, base+"?status=all&limit=200&from=1795089600000&to=1795093200000&cursor=abc", ""); code != http.StatusOK ||
		svc.q.Status != "all" || svc.q.Limit != 200 || svc.q.From == nil || svc.q.To == nil || svc.q.Cursor != "abc" {
		t.Errorf("list with every parameter: %d %+v", code, svc.q)
	}
	for _, c := range []struct{ query, reason string }{
		{"status=bad", "alerts.query.status.invalid"}, {"limit=0", "alerts.query.limit.invalid"}, {"limit=201", "alerts.query.limit.invalid"},
		{"from=x", "alerts.query.from.invalid"}, {"to=-1", "alerts.query.to.invalid"}, {"status=open&status=all", "alerts.query.status.invalid"},
	} {
		calls := svc.calls
		if code, b := do(svc, http.MethodGet, base+"?"+c.query, ""); code != http.StatusBadRequest || reason(b) != c.reason || svc.calls != calls {
			t.Errorf("%s: %d %v, want 400 %s before the service", c.query, code, b, c.reason)
		}
	}
	if code, b := do(svc, http.MethodGet, base+"/INC-7", ""); code != http.StatusOK || b["id"] != "INC-7" || svc.id != "INC-7" ||
		len(b["members"].([]any)) != 1 || len(b["lanes"].([]any)) != 1 {
		t.Errorf("detail: %d %v", code, b)
	}
	for _, id := range []string{"INC-0", "inc-1", "INC-01", "7"} {
		calls := svc.calls
		if code, _ := do(svc, http.MethodGet, base+"/"+id, ""); code != http.StatusNotFound || svc.calls != calls {
			t.Errorf("GET %s: %d, want 404 before the service", id, code)
		}
		if code, _ := do(svc, http.MethodPost, base+"/"+id+"/ack", ""); code != http.StatusNotFound || svc.calls != calls {
			t.Errorf("POST %s/ack: %d, want 404 before the service", id, code)
		}
	}
	for _, verb := range []string{"ack", "unack", "resolve"} {
		if code, b := do(svc, http.MethodPost, base+"/INC-3/"+verb, ""); code != http.StatusOK || b["id"] != "INC-3" || string(svc.act) != verb {
			t.Errorf("%s: %d %v (action %q)", verb, code, b, svc.act)
		}
		calls := svc.calls
		if code, b := do(svc, http.MethodPost, base+"/INC-3/"+verb, `{}`); code != http.StatusBadRequest || reason(b) != "alerts.incident.body.invalid" ||
			svc.calls != calls {
			t.Errorf("%s with a body: %d %v, want 400 alerts.incident.body.invalid", verb, code, b)
		}
	}
	for _, c := range []struct {
		err    error
		path   string
		status int
		reason string
	}{
		{core.ErrIncidentNotOpen, base + "/INC-3/ack", http.StatusConflict, "alerts.incident.notOpen"},
		{core.ErrIncidentMerged, base + "/INC-3/unack", http.StatusConflict, "alerts.incident.merged"},
		{core.ErrIncidentPartialRead, base + "/INC-3/resolve", http.StatusForbidden, "incident.partialRead"},
		{core.ErrScopeDenied, base + "/INC-3/unack", http.StatusForbidden, "scope.restricted"},
		{core.ErrNotFound, base + "/INC-3/ack", http.StatusNotFound, ""},
		{core.ErrCursorInvalid, base + "?cursor=x", http.StatusBadRequest, "history.cursor.invalid"},
		{&core.HistoryUnavailable{Reason: core.ReasonQueryTimeout, Err: errors.New("lock")}, base + "/INC-3/resolve", http.StatusServiceUnavailable,
			"query_timeout"},
		{errors.New("boom"), base + "/INC-3", http.StatusServiceUnavailable, "store_unavailable"},
	} {
		method := http.MethodPost
		if !strings.HasSuffix(c.path, "ack") && !strings.HasSuffix(c.path, "resolve") {
			method = http.MethodGet
		}
		code, b := do(&fakeIncidents{err: c.err}, method, c.path, "")
		if code != c.status || reason(b) != c.reason {
			t.Errorf("%v at %s: %d %v, want %d %q", c.err, c.path, code, b, c.status, c.reason)
		}
	}
	if code, _ := do(nil, http.MethodGet, base, ""); code != http.StatusServiceUnavailable {
		t.Errorf("no service: %d, want 503", code)
	}
	if code, _ := do(svc, http.MethodGet, base+"/INC-3/ack", ""); code != http.StatusMethodNotAllowed {
		t.Errorf("GET ack: %d, want 405", code)
	}

	t.Run("openapi", func(t *testing.T) {
		b, err := os.ReadFile("../../../api/openapi.yaml")
		if err != nil {
			t.Fatal(err)
		}
		var spec struct {
			Paths map[string]map[string]struct {
				OperationID string `yaml:"operationId"`
				Permission  string `yaml:"x-permission"`
			} `yaml:"paths"`
			Components struct {
				Schemas map[string]any `yaml:"schemas"`
			} `yaml:"components"`
		}
		if err := yaml.Unmarshal(b, &spec); err != nil {
			t.Fatal(err)
		}
		want := map[string][3]string{
			"listIncidents":   {"get", base, "alert.rule.read"},
			"getIncident":     {"get", base + "/{id}", "alert.rule.read"},
			"ackIncident":     {"post", base + "/{id}/ack", "alert.ack"},
			"unackIncident":   {"post", base + "/{id}/unack", "alert.ack"},
			"resolveIncident": {"post", base + "/{id}/resolve", "alert.ack"},
		}
		found := map[string]bool{}
		for path, ops := range spec.Paths {
			for method, op := range ops {
				w, ok := want[op.OperationID]
				if !ok {
					continue
				}
				found[op.OperationID] = true
				if method != w[0] || path != w[1] || op.Permission != w[2] {
					t.Errorf("%s: %s %s x-permission %q, want %s %s %s", op.OperationID, method, path, op.Permission, w[0], w[1], w[2])
				}
			}
		}
		gen, err := os.ReadFile("../../oapi-codegen.yaml")
		if err != nil {
			t.Fatal(err)
		}
		for id := range want {
			if !found[id] {
				t.Errorf("operation %s is not in the spec", id)
			}
			if !strings.Contains(string(gen), id) {
				t.Errorf("operation %s is not excluded from server generation", id)
			}
		}
		for _, s := range []string{"IncidentId", "Incident", "IncidentMember", "IncidentLane", "IncidentDetail", "IncidentPage"} {
			if _, ok := spec.Components.Schemas[s]; !ok {
				t.Errorf("schema %s is not in the spec", s)
			}
		}
	})
}
