//go:build itest

package store

import (
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:saved-queries-migration (SRF-083): migration 58 lets a saved query be one for traces. It changes no row and no file, reads no row under
// its lock, and what the release before writes and reads goes on beside it.
func TestMigration58(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			migrateTo(t, db, 57)
			str := func(sql string) string {
				t.Helper()
				return storetest.QueryString(t, db.SuperURL, sql)
			}
			org := uuid.MustParse(str("SELECT bootstrap_org_id::text FROM install_state"))
			insert := func(uid, lang string) string {
				return `INSERT INTO saved_queries (org_id, id, uid, title, lang, spec, etag, created_by_kind, updated_by_kind) SELECT id, gen_random_uuid(), '` + uid + `', 'T', '` + lang +
					`', '{"lang":"` + lang + `","queries":[{"ref":"A","text":"x"}]}', 1, 'local', 'local' FROM orgs WHERE id = pulsus_org() OR pulsus_org() IS NULL`
			}
			storetest.OrgExec(t, db.AppURL, org, insert("m", "promql"))
			storetest.OrgExec(t, db.AppURL, org, insert("l", "logql"))
			state := func() string {
				return str("SELECT string_agg(q::text, ',' ORDER BY uid) || pg_relation_filenode('saved_queries') FROM saved_queries q")
			}
			validated := func() string {
				return str("SELECT convalidated::text FROM pg_constraint WHERE conname = 'saved_queries_lang_check'")
			}
			before := state()
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: storetest.AheadFS(t, 58), Seed: testSeed, SkipFollowUps: true}); err != nil {
				t.Fatal(err)
			}
			if got := validated(); got != "false" {
				t.Errorf("right after the migration: validated %s; it read the rows under its lock", got)
			}
			migrateTo(t, db, 58)
			if got := validated(); got != "true" {
				t.Errorf("after the follow-ups: validated %s", got)
			}
			if after := state(); after != before {
				t.Errorf("rows or the file changed:\n%s\n%s", before, after)
			}
			storetest.OrgExec(t, db.AppURL, org, insert("t", "traceql"))
			storetest.OrgExec(t, db.AppURL, org, insert("m2", "promql"))
			if got := storetest.ExecCode(t, db.SuperURL, insert("s", "sql")); got != "23514" {
				t.Errorf("another language: SQLSTATE %q, want 23514", got)
			}
		})
	}
}
