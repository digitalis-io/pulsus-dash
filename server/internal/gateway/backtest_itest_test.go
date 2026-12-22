//go:build itest

package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/policy"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// historyFixture is the backtest context's history over real incidents, shared with the client's
// figures test (go test -tags itest ./internal/gateway -run TestBacktestContextPostgres -update).
var historyFixture = filepath.Join("..", "..", "..", "wire", "fixtures", "backtest-context", "history.json")

// itest:backtest-route, the real-source case (ALR-011, #678): alerts grouped by the grouper into
// incidents in Postgres reach the context route's history for the series' entities, the
// requesting organisation's only.
func TestBacktestContextPostgres(t *testing.T) {
	t0 := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	minutes := func(m int) time.Time { return t0.Add(time.Duration(m) * time.Minute) }
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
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
			orgA := st.BootstrapOrg
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", uuid.UUID(orgB))
			r1 := incidentstest.Rule(t, db.SuperURL, orgA, "r1", "SEV2")
			r2 := incidentstest.Rule(t, db.SuperURL, orgA, "r2", "SEV2")
			rb := incidentstest.Rule(t, db.SuperURL, orgB, "rb", "SEV2")
			emit := func(org core.OrgID, r uuid.UUID, s byte, to string, at time.Time, ent string) {
				incidentstest.Emit(t, db.SuperURL, org, incidentstest.Event{Rule: r, Series: s, To: to, At: at, Entity: ent})
			}
			emit(orgA, r1, 1, "firing", minutes(10), "e1")
			emit(orgA, r2, 1, "firing", minutes(15), "e1")
			emit(orgA, r2, 1, "normal", minutes(35), "e1")
			emit(orgA, r1, 1, "resolved", minutes(40), "e1")
			emit(orgA, r1, 2, "firing", minutes(50), "e2")
			emit(orgB, rb, 1, "firing", minutes(12), "e1")
			clk := incidentstest.NewClock(t0.Add(2 * time.Hour))
			g, err := incidents.New(incidents.Options{DB: app, Clock: clk.Now, Logger: slog.New(slog.DiscardHandler), Registerer: prometheus.NewRegistry(),
				Budget: incidentstest.PassBudget})
			if err != nil {
				t.Fatal(err)
			}
			if err := g.Pass(ctx, &incidentstest.Writer{DB: app, F: incidentstest.Lease(t, db.SuperURL)}); err != nil {
				t.Fatalf("grouper pass: %v", err)
			}
			h := New(Deps{Logger: slog.New(slog.DiscardHandler), Probe: &fakeProbe{version: 1}, SchemaLatest: 1,
				Bootstrap: app.BootstrapView, PulsusDB: pulsusdb.New(pulsusdb.Options{}), Org: orgA,
				Policies: policy.NewService(policy.Options{DB: app}), Incidents: incidents.NewSource(app)})
			body := fmt.Sprintf(`{"ownerTeam":"payments","title":"Checkout 5xx","severity":"SEV2","series":[{"labels":{"entity_id":"e1"}},{"labels":{"entity_id":"e2"}}],"from":%d,"to":%d}`,
				t0.UnixMilli(), minutes(60).UnixMilli())
			rec := postJSON(h, backtestContextPath, body)
			if rec.Code != http.StatusOK {
				t.Fatalf("context: %d %s", rec.Code, rec.Body.String())
			}
			var out struct {
				History struct {
					Available bool `json:"available"`
					Truncated bool `json:"truncated"`
					Incidents []struct {
						ID       string   `json:"id"`
						StartMs  int64    `json:"startMs"`
						EndMs    *int64   `json:"endMs"`
						Entities []string `json:"entities"`
					} `json:"incidents"`
				} `json:"history"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatal(err)
			}
			hist := out.History
			for k := range hist.Incidents {
				if _, err := uuid.Parse(hist.Incidents[k].ID); err != nil {
					t.Errorf("incident id %q is not a uuid", hist.Incidents[k].ID)
				}
				hist.Incidents[k].ID = fmt.Sprintf("inc-%d", k+1)
			}
			histJSON, err := json.Marshal(hist)
			if err != nil {
				t.Fatal(err)
			}
			doc := fmt.Sprintf("{\n\"about\": \"The backtest context's history over incidents grouped in Postgres (written by server/internal/gateway TestBacktestContextPostgres -update; ids as inc-n)\",\n\"t0Ms\": %d,\n\"history\": %s\n}\n",
				t0.UnixMilli(), histJSON)
			if *update {
				if err := os.MkdirAll(filepath.Dir(historyFixture), 0o750); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(historyFixture, []byte(doc), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(historyFixture) //nolint:gosec // the repository's own fixture
			if err != nil {
				t.Fatalf("the fixture: %v (go test -tags itest ./internal/gateway -run TestBacktestContextPostgres -update)", err)
			}
			if !bytes.Equal(want, []byte(doc)) {
				t.Errorf("history differs from the fixture\n got %s\nwant %s", doc, want)
			}
			e10, e40 := minutes(10).UnixMilli(), minutes(40).UnixMilli()
			if !hist.Available || hist.Truncated || len(hist.Incidents) != 2 ||
				hist.Incidents[0].StartMs != e10 || hist.Incidents[0].EndMs == nil || *hist.Incidents[0].EndMs != e40 ||
				fmt.Sprint(hist.Incidents[0].Entities) != "[e1]" ||
				hist.Incidents[1].StartMs != minutes(50).UnixMilli() || hist.Incidents[1].EndMs != nil || fmt.Sprint(hist.Incidents[1].Entities) != "[e2]" {
				t.Errorf("history %s, want [T0+10m, T0+40m] on e1 and [T0+50m, open) on e2, no org-B incident", histJSON)
			}
		})
	}
}
