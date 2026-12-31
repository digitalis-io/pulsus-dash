//go:build itest

package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// cli runs a command against the configuration; answers are what is typed where it asks, nil for no terminal.
func cli(t *testing.T, cfg string, env, answers []string, stdin string, args ...string) result {
	t.Helper()
	var out, errb lockedBuffer
	e := runEnv{Args: append(args, "--config", cfg), Environ: env, Stdout: &out, Stderr: &errb, Stdin: strings.NewReader(stdin)}
	if answers != nil {
		e.Answers = func(prompt string) (string, bool, error) {
			_, _ = fmt.Fprint(&out, prompt)
			a := answers[0]
			answers = answers[1:]
			return a, true, nil
		}
	}
	code := run(itestCtx(t), e)
	return result{code, out.String(), errb.String()}
}

func addPerson(t *testing.T, cfg string, env []string, mail, role string) {
	t.Helper()
	if r := cli(t, cfg, env, nil, benPass+"\n", "users", "add", "--email", mail, "--name", "Some "+role, "--role", role, "--password-stdin"); r.code != 0 {
		t.Fatalf("add %s: %s", mail, r.stderr)
	}
}

// signInAt signs in on one server and returns the cookie.
func signInAt(t *testing.T, addr, mail string) string {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"email": mail, "password": benPass})
	code, h, b := doAt(t, addr, "POST", "/auth/password", body)
	if code != 200 {
		t.Fatalf("sign in: %d %s", code, b)
	}
	return strings.SplitN(h.Get("Set-Cookie"), ";", 2)[0]
}

// itest:sign-in-command (#60 §4): what an operator types, with two servers: refused with every reason, asked, turned on, and off again.
func TestSignInCommand(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			good, env := dbConfig(t, db, seedYAML+"server:\n  trusted_proxies: [192.0.2.7/32]\nkek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			bare, _ := dbConfig(t, db, seedYAML)
			want := func(what string, r result, code int, stdout, stderr string) {
				t.Helper()
				if r.code != code || !strings.Contains(r.stdout, stdout) || !strings.Contains(r.stderr, stderr) {
					t.Errorf("%s: exit %d\n%s\n%s\nwant %d, %q, %q", what, r.code, r.stdout, r.stderr, code, stdout, stderr)
				}
			}
			on := func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM install_state WHERE sign_in_since IS NOT NULL") == 1
			}
			members := func(n int64) {
				t.Helper()
				waitUntil(t, 20*time.Second, "the servers' heartbeats", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == n })
			}
			a := startServe(t, good, env)
			a.waitReady(t)
			if log := a.stdout.String() + a.stderr.String(); !strings.Contains(log, "sign_in_off: everyone who can reach this server is an administrator") {
				t.Errorf("serve doesn't warn that sign-in is off: %s", log)
			}
			faulty := startServe(t, bare, env)
			faulty.waitReady(t)
			members(2)
			r := cli(t, good, env, []string{"yes"}, "", "sign-in", "on")
			want("all that is wrong", r, 1, "", "refused, nothing was changed")
			for _, w := range []string{"no active administrator has a password of their own", "server.trusted_proxies is not set on ", "no key-encryption key (KEK) on ", "openssl rand -base64 32"} {
				if !strings.Contains(r.stderr, w) {
					t.Errorf("the refusal lacks %q: %s", w, r.stderr)
				}
			}
			want("status names them too", cli(t, good, env, nil, "", "sign-in", "status"), 0, "sign-in can't be turned on yet:\n- no active administrator", "")
			faulty.stop(t)
			members(1)
			addPerson(t, good, env, adaMail, "admin")
			addPerson(t, good, env, "edie@example.org", "editor")
			b := startServe(t, good, env)
			b.waitReady(t)
			members(2)

			if code, _, x := do(t, a, "POST", "/api/dash/v1/boards", []byte(`{"spec":{"title":"Ours","panels":[],"sections":[]},"folder":"personal"}`)); code != 201 {
				t.Fatalf("a board in Personal: %d %s", code, x)
			}
			storetest.Exec(t, db.SuperURL, `INSERT INTO saved_queries (org_id, id, uid, owner_id, title, lang, spec, etag, created_by_kind, updated_by_kind)
				SELECT id, gen_random_uuid(), 'ours', '00000000-0000-0000-0000-000000000001', 'Ours', 'promql', '{"lang":"promql","queries":[{"ref":"A","text":"up"}]}', 1, 'local', 'local' FROM orgs`)
			want("nothing in the way", cli(t, good, env, nil, "", "sign-in", "status"), 0, "nothing stands in the way", "")
			plain, _ := dbConfig(t, db, seedYAML+"server:\n  public_url: http://dash.example.org\n")
			want("plain http", cli(t, plain, env, nil, "", "sign-in", "on", "--yes"), 1, "", "nobody can sign in over plain http")
			want("HTTPS is named", cli(t, good, env, []string{"no"}, "", "sign-in", "on"), 1, "People have to open the site with https://.", "not confirmed")
			want("no terminal", cli(t, good, env, nil, "", "sign-in", "on"), 2, "", "use --yes")
			want("no", cli(t, good, env, []string{"y"}, "", "sign-in", "on"), 1, "(1 board) becomes a folder in Shared", "not confirmed; nothing was changed")
			want("no, about saved queries", cli(t, good, env, []string{"y"}, "", "sign-in", "on"), 1, "- Saved queries in Personal become Shared: 1.", "not confirmed; nothing was changed")
			// A proxy that sends its own Host, and one that isn't listed.
			do(t, a, "POST", "/api/dash/v1/boards", []byte("{}"), "Origin", "http://boards.example.org", "X-Forwarded-For", "198.51.100.4")
			waitUntil(t, 20*time.Second, "the marks", func() bool {
				return strings.Count(cli(t, good, env, nil, "", "sign-in", "status").stdout, "in the last 24 hours") == 2
			})
			want("a script beside warnings", cli(t, good, env, nil, "", "sign-in", "on", "--yes"), 1, "WARNING: live nodes that got requests whose Origin", "add --despite-warnings")
			if on() {
				t.Fatal("turned on by a refusal")
			}
			want("on", cli(t, good, env, []string{"yes"}, "", "sign-in", "on"), 0, "sign-in is on\nthe Personal area of before is the folder \"Personal, before sign-in\" in Shared, with 1 board\nsaved queries that went from Personal to Shared: 1\n", "")
			want("on again", cli(t, good, env, nil, "", "sign-in", "on", "--yes"), 0, "sign-in is on already", "")
			for _, s := range []*served{a, b} {
				waitUntil(t, 3*time.Second, "the switch on every server", func() bool { code, _, _ := do(t, s, "GET", "/api/dash/v1/bootstrap", nil); return code == 401 })
			}
			ada, edie := signInAt(t, a.addr, adaMail), signInAt(t, b.addr, "edie@example.org")
			code, _, x := do(t, b, "POST", "/api/dash/v1/boards", []byte(`{"spec":{"title":"Hers","panels":[],"sections":[]},"folder":"personal"}`), "Cookie", edie)
			hers, _ := obj(t, x)["uid"].(string)
			if code != 201 {
				t.Fatalf("Edie's board: %d %s", code, x)
			}
			if code, _, x := do(t, a, "GET", "/api/dash/v1/board-tree", nil, "Cookie", ada); code != 200 || !strings.Contains(string(x), "Personal, before sign-in") || !strings.Contains(string(x), `"private":true`) ||
				!strings.Contains(string(x), "Ours") || strings.Contains(string(x), "Hers") {
				t.Errorf("Ada's tree: %d %s", code, x)
			}
			if code, _, _ := do(t, a, "GET", "/api/dash/v1/boards/"+hers, nil, "Cookie", ada); code != 404 {
				t.Errorf("Ada opens Edie's board: %d", code)
			}
			// A node that starts without a KEK while sign-in is on says so, and so does the status.
			faulty = startServe(t, bare, env)
			faulty.waitReady(t)
			if log := faulty.stdout.String() + faulty.stderr.String(); !strings.Contains(log, `"level":"ERROR","msg":"sign_in_without_kek`) || strings.Contains(log, "sign_in_off") {
				t.Errorf("a node without a KEK: %s", log)
			}
			members(3)
			want("status without a KEK", cli(t, good, env, nil, "", "sign-in", "status"), 0, "sign-in is on, but people may be kept out:\n- server.trusted_proxies is not set on ", "")
			faulty.stop(t)

			want("off, no terminal", cli(t, good, env, nil, "", "sign-in", "off"), 2, "Everyone who can reach this site becomes an administrator", "use --confirm")
			want("off, a wrong slug", cli(t, good, env, []string{"yes"}, "", "sign-in", "off"), 1, "Personal boards (1 board) stay, and so do personal saved queries, but nobody sees either", "not the organisation's slug")
			if !on() {
				t.Fatal("turned off by a refusal")
			}
			want("off", cli(t, good, env, nil, "", "sign-in", "off", "--confirm", "default"), 0, "sign-in is off: everyone", "")
			want("off again", cli(t, good, env, nil, "", "sign-in", "off"), 0, "sign-in is off already", "")
			for _, s := range []*served{a, b} {
				waitUntil(t, 3*time.Second, "the switch on every server", func() bool { code, _, _ := do(t, s, "GET", "/api/dash/v1/bootstrap", nil); return code == 200 })
			}
			if code, _, x := do(t, a, "GET", "/api/dash/v1/boards", nil); code != 200 || strings.Contains(string(x), "Hers") {
				t.Errorf("the local user's boards: %d %s", code, x)
			}
			do(t, a, "POST", "/api/dash/v1/boards", []byte("{}"), "Origin", "http://boards.example.org") // the mark again
			want("on, by a script that knows", cli(t, good, env, nil, "", "sign-in", "on", "--yes", "--despite-warnings"), 0, "that people had in Personal when sign-in was on before are theirs again", "")
			waitUntil(t, 3*time.Second, "the switch", func() bool { code, _, _ := do(t, b, "GET", "/api/dash/v1/bootstrap", nil); return code == 401 })
			edie = signInAt(t, b.addr, "edie@example.org")
			if code, _, _ := do(t, b, "GET", "/api/dash/v1/boards/"+hers, nil, "Cookie", edie); code != 200 {
				t.Errorf("Edie's board after off and on: %d", code)
			}
			for _, s := range []*served{a, b} {
				if log := s.stdout.String() + s.stderr.String(); strings.Contains(log, benPass) || strings.Contains(log, strings.TrimPrefix(edie, "__Host-dash_session=")) {
					t.Error("a log holds a password or a session")
				}
				s.stop(t)
			}
		})
	}
}

// Part of itest:sign-in-on-refuses: a new installation starts with sign-in on, with bootstrap.sign_in: false without, and one that
// exists stays as it is whatever the setting says.
func TestSignInNewInstallation(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			state := func(db *storetest.TestDB) string {
				return storetest.QueryString(t, db.SuperURL, "SELECT CASE WHEN sign_in_since IS NULL THEN 'off' ELSE 'on' END FROM install_state")
			}
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML+"server:\n  trusted_proxies: []\n")
			if r := cli(t, cfg, env, nil, "", "migrate", "--dry-run"); r.code != 0 || !strings.Contains(r.stdout, "sign-in would be on") {
				t.Errorf("dry run: %d %s %s", r.code, r.stdout, r.stderr)
			}
			if r := cli(t, cfg, env, nil, "", "migrate"); r.code != 0 || !strings.Contains(r.stdout, "sign-in is on. Add the first administrator") || state(db) != "on" {
				t.Fatalf("a new installation: %d %s %s", r.code, r.stdout, r.stderr)
			}
			s := startServe(t, cfg, env)
			s.waitReady(t)
			if code, _, b := do(t, s, "GET", "/auth/options", nil); code != 200 || !strings.Contains(string(b), `"sign_in":true,"ready":false`) {
				t.Errorf("before the first administrator: %d %s", code, b)
			}
			addPerson(t, cfg, env, adaMail, "admin")
			if code, _, b := do(t, s, "GET", "/api/dash/v1/board-tree", nil, "Cookie", signInAt(t, s.addr, adaMail)); code != 200 || !strings.Contains(string(b), `"private":true`) {
				t.Errorf("the first administrator: %d %s", code, b)
			}
			s.stop(t)

			without := storetest.NewDB(t, c)
			cfg, env = dbConfig(t, without, seedYAML+"bootstrap:\n  sign_in: false\n")
			if r := cli(t, cfg, env, nil, "", "migrate"); r.code != 0 || strings.Contains(r.stdout, "sign-in") || state(without) != "off" {
				t.Errorf("without: %d %s %s", r.code, r.stdout, r.stderr)
			}
			cfg, env = dbConfig(t, without, seedYAML)
			if r := cli(t, cfg, env, nil, "", "migrate"); r.code != 0 || strings.Contains(r.stdout, "sign-in") || state(without) != "off" {
				t.Errorf("migrated again without the setting: %d %s %s", r.code, r.stdout, r.stderr)
			}
			// An installation of the release before, updated.
			before := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), before.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 49), Seed: staticSeed}); err != nil {
				t.Fatal(err)
			}
			cfg, env = dbConfig(t, before, seedYAML)
			if r := cli(t, cfg, env, nil, "", "migrate"); r.code != 0 || !strings.Contains(r.stdout, "applied 00050_") || state(before) != "off" {
				t.Errorf("an update: %d %s %s", r.code, r.stdout, r.stderr)
			}
		})
	}
}

// itest:sign-in-old-binary (T11-012, #60 part E): the release before beside this one on the new schema, one Personal area for both; it
// keeps sign-in from being turned on for as long as it lives. Started afterwards it shows nobody's Personal boards to anyone.
func TestSignInOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if s := oldSchema(t); s != 49 {
		t.Skipf("the previous release has schema %d; this test needs 49", s)
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, 49), Seed: staticSeed}); err != nil {
				t.Fatal(err)
			}
			kek, _ := kekFile(t, t.TempDir(), "kek")
			both := "kek:\n  provider: file\n  key_ref: file:" + kek + "\n"
			start := func() (string, func()) {
				t.Helper()
				return startOldStoppable(t, bin, db, "  trusted_proxies: []\n"+both+"alerting:\n  delivery:\n    enabled: false\n")
			}
			create := func(addr, title string, hdr ...string) (int, string) {
				t.Helper()
				code, _, b := doAt(t, addr, "POST", boardsURL, []byte(`{"spec":{"title":"`+title+`","panels":[],"sections":[]},"folder":"personal"}`), hdr...)
				uid, _ := obj(t, b)["uid"].(string)
				return code, uid
			}
			old, stop := start()
			if code, _ := create(old, "Before"); code != 201 {
				t.Fatalf("old create: %d", code)
			}
			cfg, env := dbConfig(t, db, seedYAML+"server:\n  trusted_proxies: []\n"+both)
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatal(r.stderr)
			}
			n := startServe(t, cfg, env)
			n.waitReady(t)
			_, one := create(old, "Old")
			_, two := create(n.addr, "New")
			for _, addr := range []string{old, n.addr} {
				for _, uid := range []string{one, two} {
					if code, _, b := doAt(t, addr, "GET", boardsURL+"/"+uid, nil); code != 200 || uid == "" {
						t.Errorf("beside each other: %d %s", code, b)
					}
				}
			}
			addPerson(t, cfg, env, adaMail, "admin")
			addPerson(t, cfg, env, "edie@example.org", "editor")
			waitUntil(t, 20*time.Second, "both heartbeats", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 2 })
			if r := cli(t, cfg, env, nil, "", "sign-in", "on", "--yes"); r.code != 1 || !strings.Contains(r.stderr, "these nodes run an older release") {
				t.Errorf("beside the old release: %d %s", r.code, r.stderr)
			}
			stop()
			waitUntil(t, 20*time.Second, "the old node's end", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 1 })
			if r := cli(t, cfg, env, nil, "", "sign-in", "on", "--yes"); r.code != 0 || !strings.Contains(r.stdout, "with 3 boards") {
				t.Fatalf("on: %d %s %s", r.code, r.stdout, r.stderr)
			}
			waitUntil(t, 3*time.Second, "the switch", func() bool { code, _, _ := do(t, n, "GET", "/api/dash/v1/bootstrap", nil); return code == 401 })
			edie := signInAt(t, n.addr, "edie@example.org")
			code, hers := create(n.addr, "Hers", "Cookie", edie)
			if code != 201 {
				t.Fatalf("Edie's board: %d", code)
			}

			old, _ = start()
			ada := signInAt(t, old, adaMail)
			for who, cookie := range map[string]string{"Ada": ada, "Edie": edie} {
				code, _, b := doAt(t, old, "GET", "/api/dash/v1/board-tree", nil, "Cookie", cookie)
				if code != 200 || strings.Contains(string(b), "Hers") || !strings.Contains(string(b), "Before") {
					t.Errorf("%s on the old release: %d %s", who, code, b)
				}
				if code, _, _ := doAt(t, old, "GET", boardsURL+"/"+hers, nil, "Cookie", cookie); code != 404 {
					t.Errorf("%s opens Edie's board on the old release: %d", who, code)
				}
			}
			if code, _ := create(old, "Lost?", "Cookie", edie); code == 201 {
				t.Error("the old release writes into a Personal area it can't show")
			}
			if code, _, _ := do(t, n, "GET", boardsURL+"/"+hers, nil, "Cookie", edie); code != 200 {
				t.Errorf("Edie's board afterwards: %d", code)
			}
			n.stop(t)
		})
	}
}
