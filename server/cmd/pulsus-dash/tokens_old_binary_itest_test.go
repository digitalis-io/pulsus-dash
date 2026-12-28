//go:build itest

package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// tokensMigration is the migration of service accounts and access tokens (#60).
const tokensMigration = 51

// itest:token-old-binary (T11-012, #60 §3): the release before on the new schema serves as ever, beside this one, sign-in off and on.
// No token is made while it lives. One that comes back ignores tokens: a program that sends its owner's id is refused there, and what
// it disables or resets ends tokens all the same.
func TestTokensOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if s := oldSchema(t); s != tokensMigration-1 {
		t.Skipf("the previous release has schema %d; this test needs %d", s, tokensMigration-1)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, tokensMigration-1), Seed: staticSeed}); err != nil {
				t.Fatal(err)
			}
			kek, _ := kekFile(t, t.TempDir(), "kek")
			both := "kek:\n  provider: file\n  key_ref: file:" + kek + "\n"
			start := func() (string, func()) {
				t.Helper()
				return startOldStoppable(t, bin, db, "  trusted_proxies: []\n"+both+"alerting:\n  delivery:\n    enabled: false\n")
			}
			works := func(what, addr, cookie string) {
				t.Helper()
				hdr := []string{}
				if cookie != "" {
					hdr = []string{"Cookie", cookie}
				}
				code, h, b := doAt(t, addr, "POST", boardsURL, fmt.Appendf(nil, oldBoard, what), hdr...)
				if code != 201 {
					t.Fatalf("%s: create = %d %s", what, code, b)
				}
				if code, _, b := doAt(t, addr, "PUT", h.Get("Location"), fmt.Appendf(nil, oldBoard, what+" 2"), append(hdr, "If-Match", h.Get("ETag"))...); code != 200 {
					t.Errorf("%s: save = %d %s", what, code, b)
				}
				for _, p := range []string{"/api/dash/v1/bootstrap", "/api/dash/v1/board-tree", boardsURL} {
					if code, _, b := doAt(t, addr, "GET", p, nil, hdr...); code != 200 {
						t.Errorf("%s: GET %s = %d %s", what, p, code, b)
					}
				}
			}
			old, stop := start()
			works("before", old, "")
			rows := func() string {
				var out []string
				for _, x := range []string{"boards", "board_versions", "audit_events", "audit_chain_heads", "users", "user_passwords", "folders", "install_state"} {
					out = append(out, x+" "+storetest.QueryString(t, db.SuperURL, "SELECT count(*) || ' ' || coalesce(md5(string_agg((to_jsonb(r) - 'token_id')::text, ',' ORDER BY to_jsonb(r)::text)), '') FROM "+x+" r"))
				}
				return strings.Join(out, "\n")
			}
			cfg, env := dbConfig(t, db, seedYAML+"server:\n  trusted_proxies: []\n"+both)
			before := rows()
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatal(r.stderr)
			}
			if after := rows(); after != before {
				t.Errorf("rows changed:\n%s\n%s", before, after)
			}
			works("on the new schema", old, "")
			n := startServe(t, cfg, env)
			n.waitReady(t)
			waitUntil(t, 20*time.Second, "both heartbeats", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 2 })
			works("beside it", old, "")
			works("the new one", n.addr, "")

			if r := cli(t, cfg, env, nil, "", "service-accounts", "add", "--name", "terraform", "--role", "editor"); r.code != 0 {
				t.Fatal(r.stderr)
			}
			if r := cli(t, cfg, env, nil, "", "tokens", "add", "--service-account", "terraform", "--name", "production", "--role", "editor"); r.code != 1 || r.stdout != "" || !strings.Contains(r.stderr, "run a release that doesn't check tokens") {
				t.Errorf("a token beside the old release: %d %s", r.code, r.stderr)
			}
			stop()
			waitUntil(t, 20*time.Second, "the old node's end", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 1 })
			token, _ := tokenAdd(t, cfg, env, "--service-account", "terraform", "--name", "production", "--role", "editor")
			id := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM service_accounts")
			program := []string{"Authorization", "Bearer " + token, "X-Pulsus-User", id}

			old, stop = start()
			works("back, after a token was made", old, "")
			written := func() int64 { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM board_versions") }
			refused := func(reason string) {
				t.Helper()
				was := written()
				if code, _, b := doAt(t, old, "POST", boardsURL, fmt.Appendf(nil, oldBoard, "program"), program...); code != 401 || !strings.Contains(string(b), reason) || written() != was {
					t.Errorf("a program at the old release: %d %s, want 401 %s", code, b, reason)
				}
				if code, _, b := doAt(t, n.addr, "POST", boardsURL, fmt.Appendf(nil, oldBoard, "program"), program...); code != 201 {
					t.Errorf("a program at the new one: %d %s", code, b)
				}
			}
			refused("user_changed")
			stop()

			addPerson(t, cfg, env, adaMail, "admin")
			addPerson(t, cfg, env, "edie@example.org", "editor")
			addPerson(t, cfg, env, "zoe@example.org", "editor")
			waitUntil(t, 20*time.Second, "the old node's end", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 1 })
			if r := cli(t, cfg, env, nil, "", "sign-in", "on", "--yes"); r.code != 0 {
				t.Fatal(r.stderr)
			}
			old, _ = start()
			ada := signInAt(t, old, adaMail)
			works("signed in", old, ada)
			refused("signed_out")
			// Edie is disabled and Zoe gets a new password, on the old release.
			storetest.Exec(t, db.SuperURL, `INSERT INTO api_tokens (org_id, id, secret_hash, user_id, name, role, last4, created_by_kind, expires_at)
				SELECT org_id, gen_random_uuid(), sha256(email::bytea), id, 'laptop', 'viewer', 'abcd', 'user', now() + interval '1 day' FROM users WHERE email <> $1`, adaMail)
			_, _, b := doAt(t, old, "GET", "/api/dash/v1/users", nil, "Cookie", ada)
			for _, x := range obj(t, b)["items"].([]any) {
				u := x.(map[string]any)
				etag, method, path, body := fmt.Sprint(u["etag"]), "PATCH", "/api/dash/v1/users/"+u["id"].(string), `{"active":false}`
				switch u["email"] {
				case adaMail:
					continue
				case "zoe@example.org":
					method, path, body = "POST", path+"/password", ""
				}
				if !strings.HasPrefix(etag, `"`) {
					etag = `"` + etag + `"`
				}
				if code, _, b := doAt(t, old, method, path, []byte(body), "Cookie", ada, "If-Match", etag); code != 200 {
					t.Errorf("the old release: %s %s = %d %s", method, u["email"], code, b)
				}
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT string_agg(coalesce(u.email, 'account') || ' ' || (t.revoked_at IS NOT NULL), ', ' ORDER BY u.email) FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id"); got != "edie@example.org true, zoe@example.org true, account false" {
				t.Errorf("the tokens afterwards: %s", got)
			}
			n.stop(t)
		})
	}
}
