//go:build itest

package main

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// usersMigration is the migration of the users and sessions (#60).
const usersMigration = 48

const oldBoard = `{"spec":{"title":"%s","panels":[],"sections":[]}}`

func skipUnlessBeforeUsers(t *testing.T) string {
	t.Helper()
	bin := oldBinary(t)
	if s := oldSchema(t); s != usersMigration-1 {
		t.Skipf("the previous release has schema %d; this test needs 47", s)
	}
	return bin
}

// leaseCaps is the capabilities of the alerting lease's holder, "" while nobody holds it.
func leaseCaps(t *testing.T, db *storetest.TestDB) string {
	t.Helper()
	return storetest.QueryString(t, db.SuperURL, `SELECT coalesce((SELECT array_to_string(m.capabilities, ',') FROM job_leases l JOIN members m ON m.instance = l.holder
		WHERE l.job_key = 'alerting/leader' AND l.expires_at > now()), '')`)
}

// itest:users-old-binary (T11-012, #60): 47 to 48 leaves every row as it was, and the schema-47 release
// serves 48.
func TestUsersOldBinary(t *testing.T) {
	bin := skipUnlessBeforeUsers(t)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, usersMigration-1), Seed: staticSeed}.BindDefaultsForTest()); err != nil {
				t.Fatal(err)
			}
			create := func(addr, title string) {
				t.Helper()
				if code, _, b := doAt(t, addr, "POST", boardsURL, fmt.Appendf(nil, oldBoard, title)); code != 201 {
					t.Fatalf("old create = %d %s", code, b)
				}
			}
			old, stop := startOldStoppable(t, bin, db, "alerting:\n  delivery:\n    enabled: false\n")
			create(old, "Before")
			waitUntil(t, 30*time.Second, "the old release's lease", func() bool { return leaseCaps(t, db) != "" })
			stop()
			tables := storetest.QueryRows(t, db.SuperURL, `SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
				AND NOT c.relispartition AND c.relname <> 'goose_db_version' ORDER BY 1`)
			rows := func() string {
				var out []string
				for _, x := range tables {
					out = append(out, x[0]+" "+storetest.QueryString(t, db.SuperURL, "SELECT count(*) || ' ' || coalesce(md5(string_agg((to_jsonb(r) - 'sign_in_since')::text, ',' ORDER BY to_jsonb(r)::text)), '') FROM "+x[0]+" r"))
				}
				return strings.Join(out, "\n")
			}
			before := rows()
			if len(tables) < 50 {
				t.Fatalf("only %d tables compared", len(tables))
			}
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatal(err)
			}
			if after := rows(); after != before {
				t.Errorf("rows changed:\n%s\n%s", before, after)
			}
			old, _ = startOldStoppable(t, bin, db, "alerting:\n  delivery:\n    enabled: false\n")
			create(old, "After")
			if code, _, b := doAt(t, old, "GET", boardsURL, nil); code != 200 || len(obj(t, b)["items"].([]any)) != 2 {
				t.Errorf("old list = %d %s", code, b)
			}
			waitUntil(t, 30*time.Second, "the old release's lease on the new schema", func() bool { return leaseCaps(t, db) != "" })
		})
	}
}

// itest:bind-org-switch (#60 §2, row 2 of the second plan review): a schema-47 process that is still running when
// sign-in is turned on gets no transaction and loses the alerting lease to a new node, for good; while the
// switch is off it works as ever.
func TestSignInSwitchOldBinary(t *testing.T) {
	bin := skipUnlessBeforeUsers(t)
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatal(err)
			}
			turn := func(on bool) {
				storetest.Exec(t, db.SuperURL, "UPDATE install_state SET sign_in_since = CASE WHEN $1 THEN now() END", on)
			}
			old := startOld(t, bin, db)
			works := func(what string) {
				t.Helper()
				for _, p := range []string{"/api/dash/v1/bootstrap", boardsURL} {
					if code, _, b := doAt(t, old, "GET", p, nil); code != 200 {
						t.Errorf("%s: old GET %s = %d %s", what, p, code, b)
					}
				}
				if code, _, b := doAt(t, old, "POST", boardsURL, fmt.Appendf(nil, oldBoard, what)); code != 201 {
					t.Errorf("%s: old create = %d %s", what, code, b)
				}
				waitUntil(t, 40*time.Second, what+": the old release's lease", func() bool {
					caps := leaseCaps(t, db)
					return caps != "" && !strings.Contains(caps, "sessions_v1")
				})
			}
			works("off")

			turn(true)
			written := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT (SELECT count(*) FROM boards) || ' ' || (SELECT count(*) FROM board_versions) || ' ' || (SELECT count(*) FROM audit_events)
					|| ' ' || (SELECT count(*) FROM recent_views) || ' ' || (SELECT count(*) FROM folders)`)
			}
			before := written()
			for _, x := range [][3]string{{"GET", "/api/dash/v1/bootstrap", ""}, {"GET", boardsURL, ""}, {"GET", "/api/dash/v1/board-tree", ""}, {"POST", boardsURL, fmt.Sprintf(oldBoard, "On")},
				{"POST", "/api/dash/v1/folders", `{"title":"On","parent":"root"}`},
				{"POST", "/api/dash/v1/query/promql/range?tenant=default", rangeBody("up", "")}} {
				var body []byte
				if x[2] != "" {
					body = []byte(x[2])
				}
				if code, _, b := doAt(t, old, x[0], x[1], body); code != 503 {
					t.Errorf("on: old %s %s = %d %s, want 503", x[0], x[1], code, b)
				}
			}
			cfg, env := dbConfig(t, db, seedYAML)
			n := startServe(t, cfg, env)
			n.waitReady(t)
			if code, _, b := do(t, n, "GET", "/api/dash/v1/bootstrap", nil); code != 401 {
				t.Errorf("on: the new release without a session = %d %s, want 401", code, b)
			}
			mine := func() bool { return strings.Contains(leaseCaps(t, db), "sessions_v1") }
			waitUntil(t, 60*time.Second, "the new release's lease", mine)
			for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
				if !mine() {
					t.Fatal("the old release took the lease back")
				}
			}
			n.stop(t)
			for end := time.Now().Add(20 * time.Second); time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
				if caps := leaseCaps(t, db); caps != "" && !strings.Contains(caps, "sessions_v1") {
					t.Fatal("the old release took the lease the new one left")
				}
			}
			if after := written(); after != before {
				t.Errorf("boards, versions, events, views and folders %s, before %s", after, before)
			}

			turn(false)
			works("off again")
			if titles := storetest.QueryRows(t, db.SuperURL, "SELECT title FROM boards ORDER BY title"); !slices.EqualFunc(titles, [][]string{{"off"}, {"off again"}}, slices.Equal) {
				t.Errorf("boards %v", titles)
			}
		})
	}
}
