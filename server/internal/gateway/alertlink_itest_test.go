//go:build itest

package gateway_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/rules"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// TestAlertLinkItest (#630 issue: cleanup, org isolation): a push's compact link opens its rule's
// Alert Lens with the push's fixed window before and after the notification state is cleaned up,
// in the rule's organisation only; another organisation's request for the same path is the
// unknown rule's 404, without a Location.
func TestAlertLinkItest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			tdb := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(ctx, tdb.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatal(err)
			}
			db, err := store.Open(ctx, tdb.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(db.Close)
			orgA := core.OrgID(uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'second', 'Second')", uuid.UUID(orgB))
			svc := rules.New(db, nil)
			spec, err := os.ReadFile("../../../wire/fixtures/alert-rule-spec/valid-standalone.json")
			if err != nil {
				t.Fatal(err)
			}
			rc := &core.RequestCtx{Org: orgA, Actor: core.LocalActor(), RequestID: "itest", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
			rule, err := svc.CreateRule(ctx, rc, spec)
			if err != nil {
				t.Fatalf("create rule: %v", err)
			}

			// Push 1: the rule's alert firing from 00:00, rendered at 00:10.
			day := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
			n := templates.Sample()
			a := n.Alerts[0]
			a.Labels["pulsus_rule_uid"] = rule.UID
			n.Alerts = []model.Alert{a}
			out, err := templates.New().Render(ctx, model.RenderInput{Kind: "webhook", N: n, Receiver: "r", ExternalURL: templates.SampleURL,
				PushBase: templates.SampleURL, At: day.Add(10 * time.Minute)}, redact.Default())
			if err != nil {
				t.Fatal(err)
			}
			_, path, ok := strings.Cut(out.Push, " "+templates.SampleURL)
			if !ok {
				t.Fatalf("push %q has no compact link", out.Push)
			}
			want := "../../../alerting/rules/" + rule.UID + "?fp=00000000000000a1&from=1767222000000&to=1767227100000"

			client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			open := func(org core.OrgID, az ...core.Authorizer) (int, string) {
				d := gateway.Deps{Logger: slog.New(slog.DiscardHandler), AlertRules: svc, Org: org}
				if len(az) > 0 {
					d.Authz = az[0]
				}
				srv := httptest.NewServer(gateway.New(d))
				defer srv.Close()
				res, err := client.Get(srv.URL + path)
				if err != nil {
					t.Fatal(err)
				}
				_ = res.Body.Close()
				return res.StatusCode, res.Header.Get("Location")
			}
			if st, loc := open(orgA); st != http.StatusFound || loc != want {
				t.Errorf("org A: %d %q, want 302 %q", st, loc, want)
			}
			// The notification state's cleanup removes nothing the link reads.
			storetest.Exec(t, tdb.SuperURL, "DELETE FROM notify_alerts")
			if st, loc := open(orgA); st != http.StatusFound || loc != want {
				t.Errorf("org A after the cleanup: %d %q, want 302 %q", st, loc, want)
			}
			if st, loc := open(orgB); st != http.StatusNotFound || loc != "" {
				t.Errorf("org B: %d Location %q, want 404 without a Location", st, loc)
			}
			// The read filter sees the stored rule's id: readable rules holding only it redirect,
			// none is the unknown rule's 404.
			id := uuid.MustParse(storetest.QueryString(t, tdb.SuperURL, "SELECT id::text FROM alert_rules WHERE uid = $1", rule.UID))
			only := readOnly{set: core.RuleSet{IDs: []uuid.UUID{id}}}
			none := readOnly{}
			if st, loc := open(orgA, only); st != http.StatusFound || loc != want {
				t.Errorf("filter keeping the rule's id: %d %q, want 302 %q", st, loc, want)
			}
			if st, loc := open(orgA, none); st != http.StatusNotFound || loc != "" {
				t.Errorf("filter keeping nothing: %d Location %q, want 404 without a Location", st, loc)
			}
		})
	}
}

// readOnly reads the rules of set (ReadableRules and a read of one of them) and nothing else.
type readOnly struct{ set core.RuleSet }

func (r readOnly) ReadableRules(context.Context, *core.RequestCtx) (core.RuleSet, error) {
	return r.set, nil
}
func (r readOnly) RuleAllowed(_ context.Context, _ *core.RequestCtx, p core.Permission, ref core.RuleAuthzRef) (bool, error) {
	return p == core.PermRuleRead && (r.set.All || slices.Contains(r.set.IDs, ref.ID)), nil
}
func (readOnly) TeamRulesWritable(context.Context, *core.RequestCtx, string) (bool, error) {
	return false, nil
}

// Holds lets every route through: the tests ask about the rule and the board.
func (readOnly) Holds(context.Context, *core.RequestCtx, core.Permission) (bool, error) {
	return true, nil
}

func (readOnly) BoardAllowed(context.Context, *core.RequestCtx, core.Permission, string) (bool, error) {
	return false, nil
}
