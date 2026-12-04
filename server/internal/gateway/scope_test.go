package gateway

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// restricted is a principal's restricted data scope.
func restricted(core.Principal) core.DataScope {
	return core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"env": {"staging"}}})
}

// TestScopeFromPrincipal (#576 review r2 R2-1): the scope Deps.Scope gives the principal reaches
// the rule preview, the annotations and the bootstrap's scope epoch unchanged: a restricted
// preview is refused before any PulsusDB call, the annotation list is asked with the restricted
// scope, and the bootstrap's epoch is the restricted scope's.
func TestScopeFromPrincipal(t *testing.T) {
	t.Run("rule preview", func(t *testing.T) {
		u := newPreviewUpstream(t)
		b := core.TenantBinding{OrgID: pdbOrg, ID: demoBindingID, Slug: "demo", DatasourceURL: u.URL, Kind: "pulsusdb"}
		view := core.BootstrapView{Org: core.Org{ID: pdbOrg, Slug: "default", Name: "Default organisation"}, Bindings: []core.TenantBinding{b}}
		h := New(Deps{Logger: slog.New(slog.DiscardHandler), Probe: &fakeProbe{version: 1}, SchemaLatest: 1,
			Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil },
			Now:       func() time.Time { return goldenNow }, PulsusDB: pulsusdb.New(pulsusdb.Options{}), Org: pdbOrg, Scope: restricted})
		rec := postJSON(h, previewRoute, previewBody(promDraft("http_requests_total", "1m", ""), pFrom, pTo))
		wantError(t, "restricted preview", rec, http.StatusForbidden, "scope_denied", "-", "")
		if n := u.total(); n != 0 {
			t.Errorf("a restricted preview made %d PulsusDB calls, want 0", n)
		}
	})
	t.Run("annotations", func(t *testing.T) {
		f := &fakeAnnotations{}
		h := New(Deps{Probe: &fakeProbe{version: 1}, SchemaLatest: 1, Annotations: f, Org: testOrg, Scope: restricted})
		call(t, h, http.MethodGet, annotationsPath+"?from=0&to=10", nil)
		if f.rc == nil {
			t.Fatal("the annotation service was not called")
		}
		full, clauses, err := f.rc.Scope.AnnotationScope()
		if err != nil || full || len(clauses) != 1 || clauses[0].Attrs["env"][0] != "staging" {
			t.Errorf("the annotation list got scope full=%v clauses=%v err=%v, want the restricted scope", full, clauses, err)
		}
	})
	t.Run("bootstrap epoch", func(t *testing.T) {
		view := core.BootstrapView{Org: core.Org{Slug: "default", Name: "Default organisation"},
			Bindings: []core.TenantBinding{{Slug: "demo", DatasourceURL: "http://ds-one.invalid:3100", Kind: "pulsusdb"}}}
		h := New(Deps{Probe: &fakeProbe{version: 1}, Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil }, Scope: restricted})
		var body struct {
			Tenants []struct {
				ScopeEpoch string `json:"scope_epoch"`
			} `json:"tenants"`
		}
		rec := do(h, http.MethodGet, "/api/dash/v1/bootstrap")
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || len(body.Tenants) != 1 {
			t.Fatalf("bootstrap %d %s", rec.Code, rec.Body.String())
		}
		want := core.ScopeEpoch(core.LocalPrincipal.ID, view.Bindings[0], restricted(core.LocalPrincipal))
		full := core.ScopeEpoch(core.LocalPrincipal.ID, view.Bindings[0], core.FullTenantScope())
		if got := body.Tenants[0].ScopeEpoch; got != want || got == full {
			t.Errorf("bootstrap epoch %q, want the restricted scope's %q (not the full tenant's %q)", got, want, full)
		}
	})
}
