//go:build itest

package gateway

import (
	"context"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:rule-preview (#528 §3.6 step 4, T11-002): the preview resolves the draft's tenant among the
// bindings of the request's organisation, read under RLS: another organisation's binding slug is
// rule.tenant.unknown with no PulsusDB call, and a draft without a tenant queries the default
// binding (the organisation's first by slug).
func TestRulePreviewTenantItest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			demo, other := newPreviewUpstream(t), newPreviewUpstream(t)
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "demo", DatasourceURL: demo.URL}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			app, err := store.Open(ctx, db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			st, err := app.InstallState(ctx)
			if err != nil {
				t.Fatal(err)
			}
			org, _ := core.NewOrgID()
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'second', 'Second')", uuid.UUID(org))
			id, _ := core.NewID()
			storetest.Exec(t, db.SuperURL, "INSERT INTO tenant_bindings (org_id, id, slug, datasource_url) VALUES ($1, $2, 'other', $3)",
				uuid.UUID(org), id, other.URL)
			h := New(Deps{Logger: slog.New(slog.DiscardHandler), Probe: &fakeProbe{version: 1}, SchemaLatest: 1,
				Bootstrap: app.BootstrapView, PulsusDB: pulsusdb.New(pulsusdb.Options{}), Org: st.BootstrapOrg})

			d := `{"kind":"threshold","tenant":"other","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"ref":"A"},"interval":"1m"}`
			rec := postJSON(h, previewRoute, previewBody(d, pFrom, pTo))
			wantError(t, "another organisation's binding", rec, http.StatusBadRequest, "invalid", "/draft/tenant", "rule.tenant.unknown")
			if n := other.total() + demo.total(); n != 0 {
				t.Errorf("another organisation's binding: %d PulsusDB calls, want 0", n)
			}

			rec = postJSON(h, previewRoute, previewBody(promDraft("up", "1m", ""), pFrom, pTo))
			if rec.Code != http.StatusOK {
				t.Fatalf("no tenant: %d %s", rec.Code, rec.Body.String())
			}
			if demo.count("/query_range") != 1 || other.total() != 0 {
				t.Errorf("no tenant: demo %d range calls, other %d calls; want 1 and 0", demo.count("/query_range"), other.total())
			}
		})
	}
}
