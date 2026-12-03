//go:build itest

package store

import (
	"context"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// countTracer counts the statements a connection runs.
type countTracer struct{ n atomic.Int64 }

func (c *countTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.n.Add(1)
	return ctx
}

func (c *countTracer) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

// TestRouteSnapshotOneStatement (#601 r5 #3): the route revision and the default contact point
// are read in exactly one statement, so one snapshot.
func TestRouteSnapshotOneStatement(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			org := newOrg(t, db, "org-a")
			cfg, err := pgxpool.ParseConfig(db.AppURL)
			if err != nil {
				t.Fatal(err)
			}
			tr := &countTracer{}
			cfg.ConnConfig.Tracer = tr
			pool, err := pgxpool.NewWithConfig(itestCtx(t), cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			d := &Db{pool: pool}
			seedContactPoint(t, openApp(t, db), org, "cp-a")
			storetest.Exec(t, db.SuperURL, "UPDATE contact_points SET is_default = true")
			var got RouteSnapshot
			var stmts int64
			err = d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error {
				before := tr.n.Load()
				var err error
				got, err = tx.RouteSnapshot(ctx)
				stmts = tr.n.Load() - before
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if stmts != 1 {
				t.Errorf("RouteSnapshot ran %d statements, want 1", stmts)
			}
			if !got.Found || got.Name != "cp-a" || got.Revision < 1 {
				t.Errorf("snapshot %+v, want cp-a with a revision", got)
			}
		})
	}
}
