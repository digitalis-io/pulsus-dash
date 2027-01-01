//go:build itest

package store

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// itest:board-history-cost (T11-030): a page of a history reads the same of a board of 1,000 versions of 5 KB as of one of 500 KB, at its top as in its middle:
// no spec is opened.
func TestBoardHistoryCost(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := migrated(t, c)
			d := openApp(t, db)
			org := newOrg(t, db, "org-h")
			viewer := uuid.New()
			if err := d.Tx(itestCtx(t), org, func(ctx context.Context, tx *OrgTx) error { _, err := tx.EnsureRootFolder(ctx); return err }); err != nil {
				t.Fatal(err)
			}
			for uid, size := range map[string]int{"small": 5_000, "large": 500_000} {
				storetest.Exec(t, db.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag) SELECT org_id, gen_random_uuid(), $2, id, $2, 1000, 1000 FROM folders WHERE org_id = $1 AND uid = 'root'`, uuid.UUID(org), uid)
				storetest.Exec(t, db.SuperURL, `INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source, changes, private)
					SELECT b.org_id, b.id, v, jsonb_build_object('title', v, 'text', repeat(md5(v::text), $3::int / 32)), 46, sha256(int8send(v)), 'local', 'ui', '{"v": 2, "items": [], "more": 0}', false
					FROM boards b, generate_series(1, 1000) v WHERE b.org_id = $1 AND b.uid = $2`, uuid.UUID(org), uid, size)
			}
			storetest.Exec(t, db.SuperURL, "VACUUM ANALYZE board_versions")
			page := func(uid string, before int64) int64 {
				t.Helper()
				var blocks int64
				// The counters of a connection go on from one transaction to the next.
				fetched := func(ctx context.Context, tx *OrgTx) (n int64, err error) {
					err = tx.tx.QueryRow(ctx, `SELECT sum(pg_stat_get_xact_blocks_fetched(x.oid))::bigint FROM (
						SELECT unnest(ARRAY[c.oid, c.reltoastrelid]) AS oid FROM pg_class c WHERE c.oid = 'public.board_versions'::regclass
						UNION ALL SELECT i.indexrelid FROM pg_index i JOIN pg_class c ON i.indrelid IN (c.oid, c.reltoastrelid) WHERE c.oid = 'public.board_versions'::regclass) x`).Scan(&n)
					return n, err
				}
				if err := d.Tx(WithViewer(itestCtx(t), viewer), org, func(ctx context.Context, tx *OrgTx) error {
					was, err := fetched(ctx, tx)
					if err != nil {
						return err
					}
					b, err := tx.HistoryBoard(ctx, viewer, uid, true)
					if err != nil {
						return err
					}
					vs, more, err := tx.BoardVersions(ctx, viewer, b.ID, before, 50)
					if err != nil || len(vs) != 50 || !more || !vs[49].AfterShown {
						t.Errorf("%s before %d: %d versions, more %v, %v", uid, before, len(vs), more, err)
					}
					now, err := fetched(ctx, tx)
					blocks = now - was
					return err
				}); err != nil {
					t.Fatal(err)
				}
				return blocks
			}
			base := page("small", 0)
			if base == 0 || base > 300 {
				t.Errorf("the first page of the small board reads %d blocks", base)
			}
			for _, x := range []struct {
				uid    string
				before int64
			}{{"small", 551}, {"large", 0}, {"large", 551}} {
				if n := page(x.uid, x.before); n < base-10 || n > base+10 {
					t.Errorf("a page of %s before %d reads %d blocks, the first of the small one %d", x.uid, x.before, n, base)
				}
			}
		})
	}
}
