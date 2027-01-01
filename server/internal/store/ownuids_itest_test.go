//go:build itest

package store

import (
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Migration 52 beside a server that works: a transaction that has written a rule, a board or a link and stays open keeps the migration
// waiting, and nobody else for more than a moment.
func TestMigration52BesideWriter(t *testing.T) {
	migrateBesideWriter(t, 52, "alert_rules", "boards", "alert_rule_links")
}

// TestMigration55BesideWriter: the same of the columns of a board's history.
func TestMigration55BesideWriter(t *testing.T) {
	migrateBesideWriter(t, 55, "boards", "board_versions", "alert_rule_links")
}

// migrateBesideWriter is besideWriter with the order of the rule list's options, which starts at the links.
func migrateBesideWriter(t *testing.T, to int64, tables ...string) {
	t.Helper()
	besideWriter(t, to, "SELECT count(*) FROM alert_rule_links l JOIN alert_rules r ON r.id = l.rule_id JOIN boards b ON b.uid = l.board_uid; SELECT pg_sleep(0.02)", tables...)
}

// besideWriter migrates to to while a transaction that has written to one of the tables stays open, and somebody else runs others.
func besideWriter(t *testing.T, to int64, others string, tables ...string) {
	t.Helper()
	const most = 2500 * time.Millisecond
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			for _, table := range tables {
				db := storetest.NewDB(t, c)
				migrateTo(t, db, to-1)
				commit := storetest.InTx(t, db.SuperURL, "LOCK TABLE "+table+" IN ROW EXCLUSIVE MODE")
				done := make(chan error, 1)
				go func() {
					_, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: storetest.AheadFS(t, to), Seed: testSeed})
					done <- err
				}()
				stop := make(chan struct{})
				waits := make(chan time.Duration, 1)
				go func() {
					l, err := storetest.Reader(db.SuperURL, others, stop)
					if err != nil {
						t.Errorf("%s: a reader: %v", table, err)
					}
					waits <- l
				}()
				time.Sleep(5 * time.Second)
				select {
				case err := <-done:
					t.Fatalf("%s: the migration didn't wait: %v", table, err)
				default:
				}
				commit()
				if err := <-done; err != nil {
					t.Errorf("%s: after it ended: %v", table, err)
				}
				close(stop)
				if l := <-waits; l > most {
					t.Errorf("%s: a reader waited %v, want %v at most", table, l, most)
				}
			}
		})
	}
}
