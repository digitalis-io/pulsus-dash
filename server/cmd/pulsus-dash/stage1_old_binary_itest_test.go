//go:build itest

package main

import (
	"context"
	"log/slog"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents/incidentstest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/rca"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// stage1Migration is the schema version of the stage-1 run records and the clear (#706).
const stage1Migration = 36

// TestStage1ClearOldBinary (#706 §3.1, §8, ADR-0082 B): this release writes INC-1's origin, then a
// clear once its only onset ended; the previous release leads before the clear folds and deletes
// it as undecodable (decode 1), leaving the old origin. This release takes over with the inputs
// unchanged: its sweep writes the clear again (its run record's unit is not the applied origin),
// the origin is cleared, and a later result with the old unit merges nothing into INC-1.
func TestStage1ClearOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= stage1Migration {
		t.Skip("the clear needs a previous release before migration 36")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx := itestCtx(t)
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			org := core.OrgID(uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")))
			appDB, err := store.Open(ctx, db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(appDB.Close)
			t0 := time.Now().UTC().Truncate(time.Millisecond).Add(-time.Hour)
			ra := incidentstest.Rule(t, db.SuperURL, org, "a", "SEV2")
			rb := incidentstest.Rule(t, db.SuperURL, org, "b", "SEV2")
			incidentstest.Instance(t, db.SuperURL, org, ra, 1, "firing", "e1", t0)
			incidentstest.Emit(t, db.SuperURL, org, incidentstest.Event{Rule: ra, Series: 1, To: "firing", At: t0, Entity: "e1"})
			clk := incidentstest.NewClock(t0.Add(10 * time.Minute))
			reg := prometheus.NewRegistry()
			r, err := rca.New(rca.Options{DB: appDB, TestNow: clk.Now, Logger: slog.New(slog.DiscardHandler), Registerer: reg})
			if err != nil {
				t.Fatal(err)
			}
			g, err := incidents.New(incidents.Options{DB: appDB, Clock: clk.Now, TestDBNow: clk.Now, Logger: slog.New(slog.DiscardHandler)})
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
			i1 := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM incidents WHERE number = 1"))
			if out, err := r.RunOne(ctx, w, org, i1); out != rca.Written {
				t.Fatalf("first run: %s %v", out, err)
			}
			clk.Set(t0.Add(13 * time.Minute))
			pass()
			u1 := "e2:e1@" + t0.Format("2006-01-02T15:04:05.000Z")
			origin := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT coalesce(origin_unit, 'null') FROM incidents WHERE id = $1", i1)
			}
			if got := origin(); got != u1 {
				t.Fatalf("INC-1 origin %s, want %s", got, u1)
			}
			// A's episode ends without a transition (no data): no candidate is left.
			incidentstest.Ended(t, db.SuperURL, org, ra, 1, "nodata", t0.Add(13*time.Minute))
			clk.Set(t0.Add(14 * time.Minute))
			if out, err := r.RunOne(ctx, w, org, i1); out != rca.Cleared {
				t.Fatalf("no candidate: %s %v, want cleared", out, err)
			}
			// The previous release leads before the clear folds.
			storetest.Exec(t, db.SuperURL, "UPDATE job_leases SET expires_at = now() - interval '1 second' WHERE job_key = $1", core.JobAlertingLeader)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			admin := ln.Addr().String()
			_ = ln.Close()
			kek, _ := kekFile(t, t.TempDir(), "kek")
			startOldServerWith(t, bin, db, "  admin_listen: "+admin+"\n", "kek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			waitUntil(t, 3*time.Minute, "the previous release's grouper deleting the clear", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM incident_origin_results") == 0
			})
			if got := origin(); got != u1 {
				t.Errorf("INC-1 origin %s after the previous release, want %s kept", got, u1)
			}
			_, body := httpGet(t, "http://"+admin+"/metrics")
			if !strings.Contains(string(body), `dash_alerting_incident_grouper_failed_total{reason="decode"} 1`) {
				t.Errorf("the previous release's decode count is not 1:\n%s", grep(string(body), "grouper_failed_total"))
			}
			// This release takes over; the inputs are unchanged.
			w = &incidentstest.Writer{DB: appDB, F: incidentstest.Lease(t, db.SuperURL)}
			now := time.Now().UTC().Truncate(time.Millisecond)
			clk.Set(now)
			r.EndTerm()
			if err := sweepWith(ctx, r, w); err != nil {
				t.Fatal(err)
			}
			if err := r.Drain(ctx); err != nil {
				t.Fatal(err)
			}
			if v := runsOf(t, reg, "cleared"); v != 2 {
				t.Errorf("cleared runs %v, want 2 (the sweep wrote the clear again)", v)
			}
			clk.Set(now.Add(3 * time.Minute))
			pass()
			if got := origin(); got != "null" {
				t.Fatalf("INC-1 origin %s after the takeover, want cleared", got)
			}
			// A result with the old unit for a new incident merges nothing into INC-1.
			incidentstest.Instance(t, db.SuperURL, org, rb, 1, "firing", "e2", now.Add(3*time.Minute))
			incidentstest.Emit(t, db.SuperURL, org, incidentstest.Event{Rule: rb, Series: 1, To: "firing", At: now.Add(3 * time.Minute), Entity: "e2"})
			clk.Set(now.Add(6 * time.Minute))
			pass()
			i2 := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM incidents WHERE number = 2"))
			incidentstest.WriteOrigin(t, db.SuperURL, org, i2, u1, "e1", []string{"e1", "e2"}, now.Add(6*time.Minute))
			pass()
			clk.Set(now.Add(9 * time.Minute))
			pass()
			got := storetest.QueryString(t, db.SuperURL, `SELECT string_agg(number || ':' || status || ':' || coalesce(merged_into::text, '-') || ':' ||
				coalesce(origin_unit, 'null'), ',' ORDER BY number) FROM incidents`)
			if got != "1:open:-:null,2:open:-:"+u1 {
				t.Errorf("incidents %s, want INC-1 open without an origin and INC-2 open with the old unit, unmerged", got)
			}
		})
	}
}

// grep is the lines of s containing sub.
func grep(s, sub string) string {
	var out []string
	for _, l := range strings.Split(s, "\n") {
		if strings.Contains(l, sub) {
			out = append(out, l)
		}
	}
	return strings.Join(out, "\n")
}

// sweepWith runs one sweep of r through w (the leader's writer in production).
func sweepWith(ctx context.Context, r *rca.Runner, w rca.Writer) error {
	return rca.SweepForTest(ctx, r, w)
}

// runsOf is the stage-1 runs of outcome.
func runsOf(t *testing.T, reg *prometheus.Registry, outcome string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != "dash_rca_stage1_runs_total" {
			continue
		}
		for _, m := range mf.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetValue() == outcome {
					return m.GetCounter().GetValue()
				}
			}
		}
	}
	return 0
}
