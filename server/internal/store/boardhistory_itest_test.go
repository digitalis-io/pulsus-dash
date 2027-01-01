//go:build itest

package store

import (
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:board-history-migration (#990): 54 to 55 changes no row and no file of the tables, names nobody for what came before, and the
// statements of a release of schema 54 still run beside it. What is written of a board's history stays as it was written.
func TestMigration55(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{FS: storetest.AheadFS(t, 54), Seed: testSeed}); err != nil {
				t.Fatalf("migrate to 54: %v", err)
			}
			str := func(sql string, args ...any) string {
				t.Helper()
				return storetest.QueryString(t, db.SuperURL, sql, args...)
			}
			org := uuid.MustParse(str("SELECT bootstrap_org_id::text FROM install_state"))
			storetest.Exec(t, db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag, deleted_at, shared_version)
				SELECT org_id, gen_random_uuid(), 'b-' || g, id, 'B ' || g, 2, 3, CASE WHEN g % 5 = 0 THEN now() END, CASE WHEN g % 3 = 0 THEN 1 END FROM folders, generate_series(1, 50) g WHERE uid = 'root'`)
			storetest.Exec(t, db.SuperURL, `INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, author_id, source)
				SELECT org_id, id, v, '{"title":"B","panels":[],"sections":[]}', 46, sha256(uid::bytea), 'user', gen_random_uuid(), 'ui' FROM boards, generate_series(1, 2) v`)
			state := func() string {
				return str(`SELECT (SELECT md5(string_agg((to_jsonb(b) - 'delete_event')::text, ',' ORDER BY id)) FROM boards b)
					|| (SELECT md5(string_agg((to_jsonb(v) - 'changes' - 'restored_from' - 'private')::text, ',' ORDER BY board_id, version)) FROM board_versions v)
					|| (SELECT string_agg(relname || relfilenode, ',' ORDER BY relname) FROM pg_class WHERE relkind = 'r' AND relname IN ('boards', 'board_versions', 'alert_rule_links'))`)
			}
			before := state()
			if _, err := Migrate(itestCtx(t), db.OwnerURL, MigrateOptions{Seed: testSeed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			if after := state(); after != before {
				t.Errorf("rows or files changed:\n%s\n%s", before, after)
			}
			if got := str(`SELECT (SELECT count(delete_event) FROM boards) || ' ' || (SELECT count(private) + count(changes) + count(restored_from) FROM board_versions)
				|| ' ' || (SELECT count(*) FROM board_events)`); got != "0 0 0" {
				t.Errorf("deletions, facts and events that nobody wrote: %s", got)
			}
			// Saving, deleting and linking as schema 54 does.
			for _, sql := range []string{
				`INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source) SELECT org_id, id, 3, '{}', 46, sha256('x'), 'local', 'ui' FROM boards WHERE uid = 'b-1'`,
				`UPDATE boards SET head_version = 3, etag = etag + 1 WHERE uid = 'b-1'`,
				`UPDATE boards SET deleted_at = now(), etag = etag + 1, links_gone = true WHERE uid = 'b-1'`,
				`INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash, board_gone)
					SELECT org_id, id, 'b-1', 'p', '{A}', true, 1, sha256('x'), sha256('x'), true FROM alert_rules`,
			} {
				storetest.OrgExec(t, db.AppURL, org, sql)
			}
			if got := str("SELECT (deleted_at IS NOT NULL) || ' ' || coalesce(delete_event::text, 'null') || ' ' || (SELECT coalesce(private::text, 'null') FROM board_versions v WHERE v.board_id = b.id AND v.version = 3) FROM boards b WHERE uid = 'b-1'"); got != "true null null" {
				t.Errorf("what schema 54 wrote: %s", got)
			}
			insert := `INSERT INTO board_events (org_id, board_id, id, kind, version, uid, author_kind, private, live) SELECT org_id, id, gen_random_uuid(), 'delete', head_version, uid, 'local', false, true FROM boards WHERE uid = 'b-2'`
			storetest.OrgExec(t, db.AppURL, org, insert)
			for _, sql := range []string{"UPDATE board_events SET private = false", "DELETE FROM board_events", "TRUNCATE board_events", "UPDATE board_versions SET private = false"} {
				if got := storetest.ExecCode(t, db.AppURL, sql); got != "42501" {
					t.Errorf("%s: SQLSTATE %q, want 42501", sql, got)
				}
			}
			for _, kind := range []string{"'purge'", "NULL"} {
				if got := storetest.ExecCode(t, db.SuperURL, strings.Replace(insert, "'delete'", kind, 1)); got != "23514" && got != "23502" {
					t.Errorf("an event of the kind %s: SQLSTATE %q", kind, got)
				}
			}
		})
	}
}
