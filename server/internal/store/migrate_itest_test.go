//go:build itest

package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// templateColumns are migration 15's columns (#573): table.column.
var templateColumns = [][2]string{{"contact_points", "templates"}, {"delivery_jobs", "template_fallback"},
	{"notification_deliveries", "template_fallback"}}

// TestMigration15 (T11-012, #573): the three columns are nullable without a default (no
// rewrite); dropping the trigger, its function and the columns (the documented reverse, there is
// no Down section) leaves a schema migration 15 applies to again.
func TestMigration15(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			migrate := func() {
				t.Helper()
				if _, err := store.Migrate(ctx, db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
					t.Fatalf("migrate: %v", err)
				}
			}
			check := func(present bool) {
				t.Helper()
				for _, tc := range templateColumns {
					n := storetest.QueryInt(t, db.SuperURL, `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
						AND table_name = $1 AND column_name = $2 AND is_nullable = 'YES' AND column_default IS NULL`, tc[0], tc[1])
					if (n == 1) != present {
						t.Errorf("%s.%s: %d nullable columns without a default, want present %v", tc[0], tc[1], n, present)
					}
				}
			}
			migrate()
			check(true)
			storetest.Exec(t, db.SuperURL, "DROP TRIGGER notification_deliveries_template_fallback ON notification_deliveries")
			storetest.Exec(t, db.SuperURL, "DROP FUNCTION pulsus_delivery_template_fallback()")
			for i := len(templateColumns) - 1; i >= 0; i-- {
				storetest.Exec(t, db.SuperURL, "ALTER TABLE "+templateColumns[i][0]+" DROP COLUMN "+templateColumns[i][1])
			}
			storetest.Exec(t, db.SuperURL, "DELETE FROM goose_db_version WHERE version_id = 15")
			check(false)
			migrate()
			check(true)
			if v := storetest.QueryInt(t, db.SuperURL, "SELECT max(version_id) FROM goose_db_version WHERE is_applied"); v != 15 {
				t.Errorf("version %d, want 15", v)
			}
		})
	}
}
