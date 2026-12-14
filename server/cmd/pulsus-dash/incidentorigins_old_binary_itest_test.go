//go:build itest

package main

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// incidentOriginsMigration is the schema version of the origin results and merges (#693).
const incidentOriginsMigration = 35

// TestIncidentOriginsOldBinary (T11-015, #693 §3.1, §8): this release merges INC-2 {B left, C}
// into INC-1 {A}; B fires again within 15 minutes of the merge and the previous release (which
// knows no merge and re-enters B into INC-2, its tie with INC-1 on B's leave) leads the grouper's
// pass: its /readyz answers 200, the guard keeps INC-2 resolved, merged and acked with B as the
// merge left it (code review r1 #1: neither its upsert's reopen nor its ClearIncidentAcks clears
// the ack), and a result row it never reads is untouched.
func TestIncidentOriginsOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= incidentOriginsMigration {
		t.Skip("the origin results need a previous release before migration 35")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx := itestCtx(t)
			up := vectorDatasource(t, true)
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: up.URL}}, nil
			}
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			appDB, err := store.Open(ctx, db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(appDB.Close)
			// This release, on a clock an hour back: A on e1 (INC-1); B and C on e2 (INC-2); B leaves.
			t0 := time.Now().UTC().Truncate(time.Millisecond).Add(-time.Hour)
			ra := incidentstest.Rule(t, db.SuperURL, org, "a", "SEV2")
			rb := incidentstest.Rule(t, db.SuperURL, org, "b", "SEV2")
			rc := incidentstest.Rule(t, db.SuperURL, org, "c", "SEV2")
			emit := func(r uuid.UUID, to string, at time.Time, entity string) int64 {
				return incidentstest.Emit(t, db.SuperURL, org, incidentstest.Event{Rule: r, Series: 1, To: to, At: at, Entity: entity})
			}
			emit(ra, "firing", t0, "e1")
			emit(rb, "firing", t0.Add(time.Minute), "e2")
			emit(rc, "firing", t0.Add(2*time.Minute), "e2")
			emit(rb, "normal", t0.Add(3*time.Minute), "e2")
			clk := incidentstest.NewClock(t0.Add(10 * time.Minute))
			g, err := incidents.New(incidents.Options{DB: appDB, Clock: clk.Now})
			if err != nil {
				t.Fatal(err)
			}
			w := &incidentstest.Writer{DB: appDB, F: incidentstest.Lease(t, db.SuperURL)}
			pass := func() {
				t.Helper()
				if err := g.Pass(ctx, w); err != nil {
					t.Fatalf("grouper pass: %v", err)
				}
			}
			pass()
			id := func(n int) uuid.UUID {
				return uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM incidents WHERE number = $1", n))
			}
			i1, i2 := id(1), id(2)
			incidentstest.WriteOrigin(t, db.SuperURL, org, i1, "u", "e1", []string{"e2"}, t0.Add(8*time.Minute))
			incidentstest.WriteOrigin(t, db.SuperURL, org, i2, "u", "e1", []string{"e2"}, t0.Add(9*time.Minute))
			// INC-2 is acked before the merge; the merge keeps the ack.
			storetest.Exec(t, db.SuperURL, "UPDATE incidents SET acked_at = $2, acked_by = $3 WHERE id = $1", i2, t0.Add(5*time.Minute), core.LocalActor().ID)
			pass()
			clk.Set(t0.Add(12 * time.Minute))
			pass()
			snap := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT i.status || '|' || i.resolved_at::text || '|' || coalesce(i.merged_into::text, '') || '|' ||
					coalesce(i.acked_at::text, 'unacked') || '|' || coalesce(i.acked_by::text, 'nobody') || '|' ||
					(SELECT string_agg(a.rule_id::text || ' ' || a.active::text || ' ' || coalesce(a.left_at::text, ''), ';' ORDER BY a.rule_id)
					 FROM incident_alerts a WHERE a.incident_id = i.id) FROM incidents i WHERE i.id = $1`, i2)
			}
			before := snap()
			if !strings.HasPrefix(before, "resolved|") || !strings.Contains(before, "|"+i1.String()+"|") || !strings.Contains(before, "|"+core.LocalActor().ID.String()+"|") {
				t.Fatalf("INC-2 after the merge: %s, want resolved, merged into INC-1 and acked", before)
			}
			unread := incidentstest.WriteOrigin(t, db.SuperURL, org, i1, "u2", "e1", []string{"e2"}, t0.Add(13*time.Minute))
			results := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT string_agg(r::text, ';' ORDER BY r.id) FROM incident_origin_results r")
			}
			resultsBefore := results()
			// B fires again within 15 minutes of the merge, after this release's watermark.
			last := emit(rb, "firing", t0.Add(15*time.Minute), "e2")
			storetest.Exec(t, db.SuperURL, "UPDATE job_leases SET expires_at = now() - interval '1 second' WHERE job_key = $1", core.JobAlertingLeader)
			kek, _ := kekFile(t, t.TempDir(), "kek")
			startOldWithDatasource(t, bin, db, up.URL, "kek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			waitUntil(t, 3*time.Minute, "the previous release's grouper past B's re-fire", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT coalesce((SELECT after_id FROM incident_grouper_state), 0)") >= last
			})
			if after := snap(); after != before {
				t.Errorf("INC-2 changed by the previous release:\nbefore %s\nafter  %s", before, after)
			}
			if got := results(); got != resultsBefore || !strings.Contains(got, "(") || storetest.QueryInt(t, db.SuperURL,
				"SELECT count(*) FROM incident_origin_results WHERE id = $1 AND at IS NULL", unread) != 1 {
				t.Errorf("result rows changed by the previous release:\nbefore %s\nafter  %s", resultsBefore, got)
			}
		})
	}
}
