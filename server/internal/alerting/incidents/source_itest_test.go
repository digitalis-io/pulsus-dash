//go:build itest

package incidents

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// seedIncident writes one incident of org (superuser SQL) from opened to resolved (nil: open) with
// one member per entity, and returns its id.
func seedIncident(t *testing.T, superURL string, org core.OrgID, number int64, opened time.Time, resolved *time.Time, entities ...string) uuid.UUID {
	t.Helper()
	id := uuid.New()
	status := "open"
	if resolved != nil {
		status = "resolved"
	}
	activity := opened
	if resolved != nil {
		activity = *resolved
	}
	storetest.Exec(t, superURL, `INSERT INTO incidents (org_id, id, number, title, severity, status, opened_at, last_onset_at, last_activity_at, resolved_at)
		VALUES ($1, $2, $3, 'seeded', 'SEV2', $4, $5, $5, $6, $7)`, uuid.UUID(org), id, number, status, opened, activity, resolved)
	for i, ent := range entities {
		storetest.Exec(t, superURL, `INSERT INTO incident_alerts (org_id, incident_id, rule_id, labels_hash, entity_key, joined_at, last_enter_at, active, left_at)
			VALUES ($1, $2, gen_random_uuid(), $3, $4, $5, $5, $6, $7)`, uuid.UUID(org), id, []byte{0, 0, 0, 0, 0, 0, 0, byte(i)}, ent, opened,
			resolved == nil, resolved)
	}
	return id
}

func ptr(t time.Time) *time.Time { return &t }

func rcOf(org core.OrgID) *core.RequestCtx {
	return &core.RequestCtx{Org: org, Actor: core.LocalActor(), RequestID: "itest-incidents", Principal: core.LocalPrincipal, Scope: core.FullTenantScope()}
}

func ms(t time.Time) int64 { return t.UnixMilli() }

// TestIncidentSourceHistory (T16 §4.5 step 3): the incidents with an entity of the query
// overlapping the window (inclusive), their sorted entities, open ones without an end, the limit
// and Truncated; no entity reads nothing.
func TestIncidentSourceHistory(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			i1 := seedIncident(t, e.tdb.SuperURL, e.org, 1, at(0), ptr(at(10)), "e4", "e1")
			i2 := seedIncident(t, e.tdb.SuperURL, e.org, 2, at(20), nil, "e1")
			i3 := seedIncident(t, e.tdb.SuperURL, e.org, 3, at(40), ptr(at(50)), "e1")
			seedIncident(t, e.tdb.SuperURL, e.org, 4, at(15), ptr(at(25)), "e2")
			src := NewSource(e.db)
			h, err := src.History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e1"}, FromMs: ms(at(10)), ToMs: ms(at(40)), Limit: 1000})
			if err != nil {
				t.Fatal(err)
			}
			if !h.Available || h.Truncated || len(h.Items) != 3 {
				t.Fatalf("history %+v, want 3 items, available, not truncated", h)
			}
			want := []uuid.UUID{i1, i2, i3}
			for k, it := range h.Items {
				if it.ID != want[k].String() {
					t.Errorf("item %d id %s, want %s", k, it.ID, want[k])
				}
			}
			if fmt.Sprint(h.Items[0].Entities) != "[e1 e4]" || h.Items[0].StartMs != ms(at(0)) || h.Items[0].EndMs == nil || *h.Items[0].EndMs != ms(at(10)) {
				t.Errorf("item 1 %+v, want [T0, T0+10m] with entities [e1 e4]", h.Items[0])
			}
			if h.Items[1].EndMs != nil {
				t.Errorf("the open incident has end %d", *h.Items[1].EndMs)
			}
			h, err = src.History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e1"}, FromMs: ms(at(10)), ToMs: ms(at(40)), Limit: 2})
			if err != nil || !h.Available || !h.Truncated || len(h.Items) != 2 {
				t.Errorf("limit 2: %+v %v, want 2 items, truncated", h, err)
			}
			h, err = src.History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e9"}, FromMs: ms(at(0)), ToMs: ms(at(60))})
			if err != nil || !h.Available || len(h.Items) != 0 {
				t.Errorf("{e9}: %+v %v, want available with none", h, err)
			}
			// No entity: no read (a closed pool would fail one).
			closed, err := store.Open(itestCtx(t), e.tdb.AppURL, 1)
			if err != nil {
				t.Fatal(err)
			}
			closed.Close()
			h, err = NewSource(closed).History(itestCtx(t), rcOf(e.org), core.IncidentQuery{FromMs: 0, ToMs: ms(at(60))})
			if err != nil || !h.Available || len(h.Items) != 0 {
				t.Errorf("no entity: %+v %v, want available with none and no read", h, err)
			}
		})
	}
}

// TestIncidentSourceRLS (T11-003): an organisation reads only its own incidents.
func TestIncidentSourceRLS(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			orgB, _ := core.NewOrgID()
			storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO orgs (id, slug, name) VALUES ($1, 'org-b', 'Org B')", uuid.UUID(orgB))
			a := seedIncident(t, e.tdb.SuperURL, e.org, 1, at(0), nil, "e1")
			b := seedIncident(t, e.tdb.SuperURL, orgB, 1, at(0), nil, "e1")
			h, err := NewSource(e.db).History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e1"}, FromMs: 0, ToMs: ms(at(60))})
			if err != nil || len(h.Items) != 1 || h.Items[0].ID != a.String() {
				t.Errorf("org A's history %+v %v, want only %s", h, err, a)
			}
			got := storetest.OrgQueryString(t, e.tdb.AppURL, orgB, time.Now().AddDate(-1, 0, 0), "SELECT string_agg(id::text, ',') FROM incidents")
			if got != b.String() {
				t.Errorf("incidents under org B's binding: %q, want only %s", got, b)
			}
		})
	}
}

// TestIncidentSourceScope (code review r1 #1): the history honours the caller's data scope, the
// one the backtest's data read uses. An entity outside it reads as an entity with no incidents:
// the same answer as {e9}, nothing about the entity's incidents disclosed. Until T10 an entity_id
// label cannot be placed under scope clauses, so only the full tenant covers entities.
func TestIncidentSourceScope(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			seedIncident(t, e.tdb.SuperURL, e.org, 1, at(0), nil, "e1")
			src := NewSource(e.db)
			q := core.IncidentQuery{Entities: []string{"e1"}, FromMs: ms(at(-60)), ToMs: ms(at(60)), Limit: 1000}
			full, err := src.History(itestCtx(t), rcOf(e.org), q)
			if err != nil || len(full.Items) != 1 {
				t.Fatalf("full scope: %+v %v, want the incident", full, err)
			}
			none, err := src.History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e9"}, FromMs: q.FromMs, ToMs: q.ToMs, Limit: 1000})
			if err != nil {
				t.Fatal(err)
			}
			for name, s := range map[string]core.DataScope{
				"restricted": core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"namespace": {"payments"}}}),
				"no clauses": core.ScopedTenant(),
				"unset":      {},
			} {
				rc := rcOf(e.org)
				rc.Scope = s
				got, err := src.History(itestCtx(t), rc, q)
				if err != nil || fmt.Sprintf("%+v", got) != fmt.Sprintf("%+v", none) {
					t.Errorf("%s scope: %+v %v, want the answer of an entity with no incidents %+v", name, got, err, none)
				}
			}
		})
	}
}

// TestIncidentHistoryExcludesMerged (ALR-011, #693): a merged incident is not in the history; its
// survivor spans the union.
func TestIncidentHistoryExcludesMerged(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newGEnv(t, c)
			i1 := seedIncident(t, e.tdb.SuperURL, e.org, 1, at(0), nil, "e1")
			i2 := seedIncident(t, e.tdb.SuperURL, e.org, 2, at(5), ptr(at(8)), "e1")
			storetest.Exec(t, e.tdb.SuperURL, "UPDATE incidents SET merged_into = $1 WHERE id = $2", i1, i2)
			h, err := NewSource(e.db).History(itestCtx(t), rcOf(e.org), core.IncidentQuery{Entities: []string{"e1"}, FromMs: ms(at(0)), ToMs: ms(at(10)), Limit: 1000})
			if err != nil {
				t.Fatal(err)
			}
			if len(h.Items) != 1 || h.Items[0].ID != i1.String() {
				t.Errorf("history %+v, want INC-1 only", h.Items)
			}
		})
	}
}
