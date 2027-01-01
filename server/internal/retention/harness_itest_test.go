//go:build itest

package retention

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

func itestCtx(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	return ctx
}

// lockedBuffer is a log sink safe for concurrent writers.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// harness is a migrated database, the app role's pool and a service over it whose JSON log is
// kept.
type harness struct {
	db  *storetest.TestDB
	app *store.Db
	svc *Service
	log *lockedBuffer
}

func newHarness(t *testing.T, c storetest.Cluster) *harness {
	t.Helper()
	db := storetest.NewDB(t, c)
	seed := func() (core.BootstrapSeed, error) {
		return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
			Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
	}
	if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	app, err := store.Open(itestCtx(t), db.AppURL, 8)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(app.Close)
	log := &lockedBuffer{}
	return &harness{db: db, app: app, svc: New(app, slog.New(slog.NewJSONHandler(log, nil)), nil), log: log}
}

func (h *harness) org(t *testing.T, slug string) core.OrgID {
	t.Helper()
	org, err := core.NewOrgID()
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, h.db.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $2)", uuid.UUID(org), slug)
	return org
}

func rc(org core.OrgID) *core.RequestCtx {
	return &core.RequestCtx{Org: org, Actor: core.LocalActor(), Principal: core.LocalPrincipal, RequestID: "req-1"}
}

func (h *harness) set(t *testing.T, org core.OrgID, d core.RetentionDomain, class int64) bool {
	t.Helper()
	_, changed, err := h.svc.Set(itestCtx(t), rc(org), d, class, false)
	if err != nil {
		t.Fatalf("set %s %d: %v", d, class, err)
	}
	return changed
}

// monthStartAt is the first instant of month k from now (UTC).
func monthStartAt(k int) time.Time {
	now := time.Now().UTC()
	return time.Date(now.Year(), now.Month()+time.Month(k), 1, 0, 0, 0, 0, time.UTC)
}

// monthsAgo is now less n months as Postgres computes it in UTC (the day clamped to the month).
func monthsAgo(n int) time.Time {
	now := time.Now().UTC()
	first := time.Date(now.Year(), now.Month()-time.Month(n), 1, 0, 0, 0, 0, time.UTC)
	return time.Date(first.Year(), first.Month(), min(now.Day(), first.AddDate(0, 1, -1).Day()), now.Hour(), now.Minute(), now.Second(),
		now.Nanosecond(), time.UTC)
}

// leaf creates, as the superuser, the month leaf of parent starting at lo when it is absent.
func (h *harness) leaf(t *testing.T, parent string, lo time.Time) string {
	t.Helper()
	name := parent + "_" + lo.Format("2006_01")
	if storetest.QueryString(t, h.db.SuperURL, "SELECT (to_regclass('public."+name+"') IS NULL)::text") == "true" {
		storetest.Exec(t, h.db.SuperURL, "CREATE TABLE public."+name+" PARTITION OF public."+parent+" FOR VALUES FROM ('"+
			lo.Format(time.RFC3339)+"') TO ('"+lo.AddDate(0, 1, 0).Format(time.RFC3339)+"')")
		storetest.Exec(t, h.db.SuperURL, "ALTER TABLE public."+name+" OWNER TO pulsus_owner")
	}
	return name
}

// transition inserts one transition of org in class at (superuser).
func (h *harness) transition(t *testing.T, org core.OrgID, class int64, at time.Time) {
	t.Helper()
	storetest.Exec(t, h.db.SuperURL, `INSERT INTO alert_transitions (org_id, rclass, at, id, rule_id, rule_version, labels_hash, kind, from_state,
		to_state, from_since, flags_before, flags_after, severity, tenant_binding_id, labels, fencing, data_status)
		VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid(), 1, '\x0102030405060708', 'state', 'normal', 'firing', $3, 0, 0, 'SEV2',
		gen_random_uuid(), '{}', 1, 'ok')`, uuid.UUID(org), class, at)
}

// count counts org's rows of table in class (superuser).
func (h *harness) count(t *testing.T, org core.OrgID, table string, class int64) int64 {
	t.Helper()
	return storetest.QueryInt(t, h.db.SuperURL, "SELECT count(*) FROM "+table+" WHERE org_id = $1 AND rclass = $2", uuid.UUID(org), class)
}

// visible counts the rows of table org sees through RLS.
func (h *harness) visible(t *testing.T, org core.OrgID, table string) int64 {
	t.Helper()
	var n int64
	if err := h.app.Tx(itestCtx(t), org, func(ctx context.Context, tx *store.OrgTx) error {
		var err error
		n, err = tx.QueryIntForTest(ctx, "SELECT count(*) FROM "+table)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return n
}

// audits returns the diffs of org's audit events of action, oldest first (superuser).
func (h *harness) audits(t *testing.T, org core.OrgID, action string) []string {
	t.Helper()
	rows := storetest.QueryRows(t, h.db.SuperURL, "SELECT diff::text FROM audit_events WHERE org_id = $1 AND action = $2 ORDER BY at", uuid.UUID(org), action)
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r[0])
	}
	return out
}

func (h *harness) converged(t *testing.T, org core.OrgID) bool {
	t.Helper()
	return storetest.QueryString(t, h.db.SuperURL, "SELECT (converged_at IS NOT NULL)::text FROM retention_policies WHERE org_id = $1 AND domain = 'alert_history'",
		uuid.UUID(org)) == "true"
}

func (h *harness) exists(t *testing.T, rel string) bool {
	t.Helper()
	return storetest.QueryString(t, h.db.SuperURL, fmt.Sprintf("SELECT (to_regclass('public.%s') IS NOT NULL)::text", rel)) == "true"
}
