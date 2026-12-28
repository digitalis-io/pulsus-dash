//go:build itest

package gateway

import (
	"os"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// bench:bff, with a database (lab gate, #60): the board list and the tree of an installation with 2,000 shared boards and as many of
// other people, under row security by viewer, signed in: p95 ≤ 60 ms and ≤ 40 ms; and what a session from memory adds, by the version
// route, p95 ≤ 1 ms with the whole request.
func TestBudgetBoardList(t *testing.T) {
	if os.Getenv("REFERENCE_LAB") != "1" {
		t.Skip("reference lab only (T05-006)")
	}
	authClusters(t, func(e *authEnv) {
		org := uuid.UUID(e.org)
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path, parent_id) SELECT $1, gen_random_uuid(), 'f' || g, 'F ' || g, '/f' || g || '/', r.id FROM folders r, generate_series(1, 100) g WHERE r.uid = 'root'", org)
		storetest.Exec(t, e.tdb.SuperURL, "INSERT INTO folders (org_id, id, uid, title, path, owner_id, managed_by) SELECT $1, gen_random_uuid(), 'p' || g, 'Personal', '/p' || g || '/', gen_random_uuid(), 'system' FROM generate_series(1, 100) g", org)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO boards (org_id, id, uid, folder_id, title, head_version, etag, tags, tags_version)
			SELECT $1, gen_random_uuid(), f.uid || '-' || g, f.id, 'Board ' || f.uid || ' ' || g, 1, 1, '{a}', 1 FROM folders f, generate_series(1, 20) g WHERE f.uid <> 'root'`, org)
		storetest.Exec(t, e.tdb.SuperURL, `INSERT INTO board_versions (org_id, board_id, version, spec, schema_version, content_hash, author_kind, source)
			SELECT org_id, id, 1, jsonb_build_object('title', title, 'panels', '[]'::jsonb, 'sections', '[]'::jsonb, 'x', repeat(md5(uid), 200)), 3, sha256(uid::bytea), 'local', 'ui' FROM boards`)
		storetest.Exec(t, e.tdb.SuperURL, "ANALYZE")
		e.turn(true)
		ada := map[string]string{}
		e.want("Ada signs in", e.send(ada, "POST", authPasswordPath, signInBody(adaMail, adaPass)), 200, "")
		for path, budget := range map[string]time.Duration{"/api/dash/v1/boards": 60 * time.Millisecond, "/api/dash/v1/board-tree": 40 * time.Millisecond, "/api/dash/v1/version": time.Millisecond} {
			d := make([]time.Duration, 0, 200)
			for range 200 {
				start := time.Now()
				a := e.send(ada, "GET", path, "")
				d = append(d, time.Since(start))
				if a.status != 200 {
					t.Fatalf("GET %s: %d", path, a.status)
				}
			}
			slices.Sort(d)
			p50, p95 := d[len(d)/2], d[len(d)*95/100]
			t.Logf("GET %s: p50 %v p95 %v", path, p50, p95)
			if p95 > budget {
				t.Errorf("GET %s: p95 %v, budget %v", path, p95, budget)
			}
		}
	})
}
