//go:build itest

package main

import (
	"fmt"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// ownUIDsMigration is the migration of the ids that callers choose.
const ownUIDsMigration = 52

// itest:own-uid-old-binary (T11-012): the release before on the new schema, beside this one. It reads, saves and deletes what has the uid of
// something deleted as anything else, and refuses a uid in a create.
func TestOwnUIDsOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if s := oldSchema(t); s != ownUIDsMigration-1 {
		t.Skipf("the previous release has schema %d; this test needs %d", s, ownUIDsMigration-1)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, ownUIDsMigration-1), Seed: staticSeed}); err != nil {
				t.Fatal(err)
			}
			kek, _ := kekFile(t, t.TempDir(), "kek")
			both := "kek:\n  provider: file\n  key_ref: file:" + kek + "\n"
			old, _ := startOldStoppable(t, bin, db, both+"alerting:\n  delivery:\n    enabled: false\n")
			const foldersURL, pointsURL, rulesURL = "/api/dash/v1/folders", "/api/dash/v1/alerting/contact-points", "/api/dash/v1/alerting/rules"
			send := func(addr string, want int, method, path, body string, hdr ...string) string {
				t.Helper()
				code, h, b := doAt(t, addr, method, path, []byte(body), hdr...)
				if code != want {
					t.Fatalf("%s %s %s = %d %s, want %d", method, path, body, code, b, want)
				}
				return h.Get("ETag")
			}
			const panel = `{"spec":{"title":%q,"panels":[{"id":"p-1","title":"Up","grid":{"x":0,"y":0,"w":6,"h":8},"query":{"lang":"promql","text":"up"},"vis":{"kind":"line"}}],"sections":[]}}`
			board := func(uid, title string) string { return `{"uid":"` + uid + `",` + fmt.Sprintf(panel, title)[1:] }
			ruleOnBoard := func(uid string) string {
				return `{"spec":{"title":"R","ownerTeam":"a","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],"condition":{"type":"threshold","ref":"A","op":"above","value":1},` +
					`"interval":"1m","for":"0","severity":"SEV2","links":[{"board":"` + uid + `","panel":"p-1","refs":["A"],"origin":true,"source":{"boardVersion":1,"queryHash":"sha256:` + strings.Repeat("ab", 32) + `"}}]}}`
			}
			_, h, _ := doAt(t, old, "POST", boardsURL, fmt.Appendf(nil, panel, "Before"))
			_, before, _ := strings.Cut(h.Get("Location"), "/boards/")
			send(old, 201, "POST", rulesURL, ruleOnBoard(before))

			cfg, env := dbConfig(t, db, seedYAML+both+"alerting:\n  delivery:\n    enabled: false\n")
			rows := func() string {
				return storetest.QueryString(t, db.SuperURL, `SELECT (SELECT md5(string_agg((to_jsonb(l) - 'board_gone')::text, ',' ORDER BY l.rule_id)) FROM alert_rule_links l)
					|| (SELECT md5(string_agg(b::text, ',' ORDER BY b.id)) FROM boards b) || (SELECT md5(string_agg(f::text, ',' ORDER BY f.id)) FROM folders f)`)
			}
			was := rows()
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatal(r.stderr)
			}
			if now := rows(); now != was {
				t.Errorf("the migration changed rows: %s, then %s", was, now)
			}
			n := startServe(t, cfg, env)
			n.waitReady(t)

			// The old release knows no uid in a create, and writes links on the new schema.
			send(old, 400, "POST", boardsURL, board("mine", "Mine"))
			send(old, 201, "POST", rulesURL, ruleOnBoard(before))

			// The board is deleted there and its uid used again here.
			send(old, 204, "DELETE", boardsURL+"/"+before, "", "If-Match", send(old, 200, "GET", boardsURL+"/"+before, ""))
			tag := send(n.addr, 201, "POST", boardsURL, board(before, "After"))
			gone := func(when string) {
				t.Helper()
				if got := storetest.QueryString(t, db.SuperURL, "SELECT string_agg(link_state || ' ' || unlinked_reason || ' ' || board_gone, ', ') FROM alert_rule_links"); got != "unlinked boardDeleted true, unlinked boardDeleted true" {
					t.Errorf("%s: the links are %s", when, got)
				}
			}
			gone("the uid used again")
			if got := send(old, 200, "GET", boardsURL+"/"+before, ""); got != tag {
				t.Errorf("the old release reads ETag %s, want %s", got, tag)
			}
			send(old, 409, "PUT", boardsURL+"/"+before, fmt.Sprintf(panel, "Old tab"), "If-Match", `"1"`)
			// A save there may bind the old links; the next one here takes them off again.
			tag = send(old, 200, "PUT", boardsURL+"/"+before, fmt.Sprintf(panel, "After 2"), "If-Match", tag)
			send(n.addr, 200, "PUT", boardsURL+"/"+before, fmt.Sprintf(panel, "After 3"), "If-Match", tag)
			gone("saved on both")

			// Folders and contact points, back and forth.
			send(n.addr, 201, "POST", foldersURL, `{"uid":"shop","title":"Shop","parent":"root"}`)
			tag = send(n.addr, 200, "GET", foldersURL+"/shop", "")
			send(old, 200, "PATCH", foldersURL+"/shop", `{"title":"Shops"}`)
			send(n.addr, 409, "PATCH", foldersURL+"/shop", `{"title":"Mine"}`, "If-Match", tag)
			send(old, 200, "DELETE", foldersURL+"/shop", "")
			send(n.addr, 201, "POST", foldersURL, `{"uid":"shop","title":"Shop","parent":"root"}`)
			const point = `{"uid":"pager","name":"Pager","integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"https://hook.example.test/x"}}}]}`
			send(old, 201, "POST", pointsURL, point)
			send(old, 204, "DELETE", pointsURL+"/pager", "", "If-Match", `"1"`)
			send(old, 409, "POST", pointsURL, point)
			if got := send(n.addr, 201, "POST", pointsURL, point); got != `"3"` {
				t.Errorf("the contact point again has ETag %s, want 3", got)
			}
			send(old, 204, "DELETE", pointsURL+"/pager", "", "If-Match", send(old, 200, "GET", pointsURL+"/pager", ""))
			n.stop(t)
		})
	}
}
