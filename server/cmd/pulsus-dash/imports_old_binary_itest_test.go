//go:build itest

package main

import (
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// importsMigration is the migration of the import records (#888).
const importsMigration = 49

// TestImportsOldBinary (itest:imports-old-binary, T11-012, #888): beside this release the previous one serves
// the schema with imported boards. It refuses an import and writes nothing, and a board it saves counts as edited.
func TestImportsOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if s := oldSchema(t); s != importsMigration-1 {
		t.Skipf("the previous release has schema %d; this test needs 48", s)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: staticSeed}); err != nil {
				t.Fatal(err)
			}
			old := startOld(t, bin, db)
			cfg, env := dbConfig(t, db, seedYAML)
			n := startServe(t, cfg, env)
			n.waitReady(t)
			body := func(title string) []byte {
				return []byte(`{"spec":{"title":"` + title + `","panels":[],"sections":[]},"import":{"key":"uid:a","hash":"` + strings.Repeat("0a", 32) +
					`","name":"a.json","converter":1,"report":{"panels":[]}}}`)
			}
			if code, _, b := doAt(t, old, "POST", boardsURL, body("Old")); code != 400 || !strings.Contains(string(b), "board.json.unknownKey") {
				t.Errorf("old import = %d %s, want a refusal", code, b)
			}
			if k := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM boards"); k != 0 {
				t.Errorf("%d boards after the refusal", k)
			}
			code, _, b := do(t, n, "POST", boardsURL, body("One"))
			if code != 201 {
				t.Fatalf("import = %d %s", code, b)
			}
			uid, _ := obj(t, b)["uid"].(string)
			edited := func() any {
				code, _, b := do(t, n, "POST", "/api/dash/v1/board-imports/lookup", []byte(`{"keys":["uid:a"]}`))
				items, _ := obj(t, b)["items"].([]any)
				if code != 200 || len(items) != 1 {
					t.Fatalf("lookup = %d %s", code, b)
				}
				return items[0].(map[string]any)["edited"]
			}
			if edited() != false {
				t.Error("a new import counts as edited")
			}
			if code, _, b := doAt(t, old, "GET", boardsURL+"/"+uid, nil); code != 200 {
				t.Errorf("old read = %d %s", code, b)
			}
			if code, _, b := doAt(t, old, "PUT", boardsURL+"/"+uid, []byte(`{"spec":{"title":"Mine","panels":[],"sections":[]}}`), "If-Match", `"1"`); code != 200 {
				t.Fatalf("old save = %d %s", code, b)
			}
			if edited() != true {
				t.Error("a board the old release saved counts as untouched")
			}
			if code, _, b := do(t, n, "PUT", boardsURL+"/"+uid, body("Two"), "If-Match", `"2"`); code != 409 || !strings.Contains(string(b), `"edited"`) {
				t.Errorf("replace = %d %s, want 409", code, b)
			}
			if code, _, b := doAt(t, old, "DELETE", boardsURL+"/"+uid, nil, "If-Match", `"2"`); code != 204 {
				t.Errorf("old delete = %d %s", code, b)
			}
		})
	}
}
