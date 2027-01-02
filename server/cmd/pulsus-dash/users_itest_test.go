//go:build itest

package main

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// Only these throwaway databases have these users.
const (
	adaMail = "ada@example.org"
	adaPass = "correct horse battery"
	benPass = "zebra teich 41 lampe" // #nosec G101 -- a password of a throwaway database
)

// typed stands for a terminal: its lines, in order.
type typed struct{ lines []string }

func (p *typed) Ask(_ context.Context, _ string) (string, bool, error) {
	if len(p.lines) == 0 {
		return "", true, errors.New("nothing is typed")
	}
	l := p.lines[0]
	p.lines = p.lines[1:]
	return l, true, nil
}

// stoppedTyping is Ctrl-C at the prompt.
type stoppedTyping struct{}

func (stoppedTyping) Ask(context.Context, string) (string, bool, error) {
	return "", true, context.Canceled
}

// The commands for people, sign-in and tokens say that the database's schema is older than theirs, and change nothing.
func TestUsersCommandOldSchema(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation", Binding: core.BindingSeed{Slug: "default", DatasourceURL: "http://localhost:9"}}, nil
			}
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{FS: storetest.AheadFS(t, store.SchemaLatest()-1), Seed: seed}); err != nil {
				t.Fatal(err)
			}
			for _, args := range [][]string{{"users", "add", "--email", adaMail, "--name", "Ada", "--role", "admin", "--password-stdin"}, {"sign-in", "status"},
				{"service-accounts", "add", "--name", "terraform", "--role", "admin"}} {
				var out, errb lockedBuffer
				code := run(itestCtx(t), runEnv{Args: append(args, "--config", cfg), Environ: env, Stdout: &out, Stderr: &errb, Stdin: strings.NewReader(adaPass + "\n")})
				if code != 1 || !strings.Contains(errb.String(), "is older than this binary requires") || !strings.Contains(errb.String(), "run pulsus-dash migrate") {
					t.Errorf("%v: exit %d, %q", args, code, errb.String())
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM service_accounts)"); n != 0 {
				t.Errorf("%d people and accounts", n)
			}
		})
	}
}

// itest:users-command (#60 §4).
func TestUsersCommand(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			var all strings.Builder // everything printed and logged
			cmd := func(stdin string, asked passwordReader, args ...string) result {
				t.Helper()
				var out, errb lockedBuffer
				e := runEnv{Args: append(args, "--config", cfg), Environ: append([]string{"PULSUS_DASH_LOG_LEVEL=debug"}, env...), Stdout: &out, Stderr: &errb, Stdin: strings.NewReader(stdin)}
				if asked != nil {
					e.Passwords = asked
				}
				code := run(itestCtx(t), e)
				all.WriteString(out.String() + errb.String())
				return result{code, out.String(), errb.String()}
			}
			want := func(what string, r result, code int, stdout, stderr string) {
				t.Helper()
				if r.code != code || !strings.Contains(r.stdout, stdout) || !strings.Contains(r.stderr, stderr) {
					t.Errorf("%s: exit %d, stdout %q, stderr %q; want %d, %q, %q", what, r.code, r.stdout, r.stderr, code, stdout, stderr)
				}
			}
			if r := cmd("", nil, "users", "list"); r.code == 0 {
				t.Error("users list on an empty database succeeds")
			}
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatal(r.stderr)
			}
			ada := []string{"users", "add", "--email", " ADA@example.org", "--name", "Ada Okafor", "--role", "admin"}
			// Go's tests have no terminal on standard input.
			want("without a terminal", cmd("", nil, ada...), 2, "", "use --password-stdin")
			want("two different ones", cmd("", &typed{[]string{adaPass, adaPass + "."}}, ada...), 1, "", "not the same")
			want("Ctrl-C", cmd("", stoppedTyping{}, ada...), 1, "", "pulsus-dash: stopped; nothing was changed")
			want("a weak one", cmd("", &typed{[]string{"short", "short"}}, ada...), 1, "", "12 to 128 characters")
			want("no role", cmd("", nil, "users", "add", "--email", adaMail, "--name", "Ada"), 2, "", "viewer responder editor admin")
			want("no e-mail", cmd("", nil, "users", "add", "--email", "ada", "--name", "Ada", "--role", "admin"), 2, "", "name@domain")
			want("status", cmd("", nil, "sign-in", "status"), 0, "sign-in is off", "")
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM users"); n != 0 {
				t.Fatalf("%d users after refusals", n)
			}
			// No password is ever an argument.
			want("a password as an argument", cmd("", nil, append(ada, "--password", "x")...), 2, "", "flag provided but not defined")

			want("the first administrator", cmd("", &typed{[]string{adaPass, adaPass}}, ada...), 0, "added ada@example.org (admin)", "")
			id := uuid.MustParse(storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM users"))
			if id == core.LocalPrincipalID || id == uuid.Nil {
				t.Errorf("the first administrator's id is %s", id)
			}
			want("the same again", cmd(adaPass+"\n", nil, append(ada, "--password-stdin")...), 1, "", "a user with this e-mail exists")
			// The same letters, composed differently by two keyboards, are the same password.
			want("composed differently", cmd("", &typed{[]string{"caf\u00e9 41 lampe zebra", "cafe\u0301 41 lampe zebra"}}, "users", "add", "--email", "zoe@example.org", "--name", "Zo Marsh", "--role", "viewer"), 0, "added zoe@example.org", "")
			storetest.Exec(t, db.SuperURL, "DELETE FROM user_passwords WHERE user_id = (SELECT id FROM users WHERE email = 'zoe@example.org')")
			storetest.Exec(t, db.SuperURL, "DELETE FROM users WHERE email = 'zoe@example.org'")
			want("the second", cmd(benPass+"\r\n", nil, "users", "add", "--email", "ben@example.org", "--name", "Ben Ito", "--role", "admin", "--password-stdin"), 0, "added ben@example.org", "")
			want("a role", cmd("", nil, "users", "set-role", "--email", "BEN@example.org", "--role", "viewer"), 0, "ben@example.org is now viewer", "")
			want("the last administrator", cmd("", nil, "users", "set-role", "--email", adaMail, "--role", "viewer"), 1, "", "no other active administrator")
			want("an unknown role", cmd("", nil, "users", "set-role", "--email", adaMail, "--role", "root"), 1, "", "unknown role")
			want("nobody", cmd("", nil, "users", "set-password", "--email", "x@example.org", "--password-stdin"), 1, "", "no such user")
			want("a new password", cmd("a quite other sentence", nil, "users", "set-password", "--email", adaMail, "--password-stdin"), 0, "set the password of ada@example.org", "")
			want("nobody to unlock", cmd("", nil, "users", "unlock", "--email", "x@example.org"), 1, "", "no such user")
			want("unlock without an e-mail", cmd("", nil, "users", "unlock"), 2, "", "--email is required")
			want("unlock", cmd("", nil, "users", "unlock", "--email", "ADA@example.org"), 0, "forgot the wrong passwords for ada@example.org", "")
			want("status", cmd("", nil, "sign-in", "status"), 0, "active administrators with a password of their own: 1", "")
			r := cmd("", nil, "users", "list")
			lines := strings.Split(strings.TrimSpace(r.stdout), "\n")
			if len(lines) != 3 || !strings.HasPrefix(lines[1], "ada@example.org  Ada Okafor  admin   active  own") || !strings.HasPrefix(lines[2], "ben@example.org  Ben Ito     viewer") {
				t.Errorf("the list:\n%s", r.stdout)
			}
			if got := storetest.QueryString(t, db.SuperURL, "SELECT string_agg(action || ' ' || actor_kind, ', ' ORDER BY at) FROM audit_events WHERE resource_kind = 'user'"); got != "user.create system, user.create system, user.create system, user.update system, user.password_reset system, user.unlock system" {
				t.Errorf("audit: %s", got)
			}
			for what, secret := range map[string]string{"a password": adaPass, "Ben's": benPass, "a new password": "quite other", "a hash": "argon2id", "the database's password": "password="} {
				if strings.Contains(all.String(), secret) {
					t.Errorf("the output holds %s", what)
				}
			}
		})
	}
}

// sign-in status names a live node behind a proxy that doesn't pass on Host, whose boards would stop with sign-in.
func TestStatusNamesHostMismatch(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatal(r.stderr)
			}
			s := startServe(t, cfg, env)
			s.waitReady(t)
			status := func() string {
				var out, errb lockedBuffer
				if code := run(itestCtx(t), runEnv{Args: []string{"sign-in", "status", "--config", cfg}, Environ: env, Stdout: &out, Stderr: &errb}); code != 0 {
					t.Fatalf("exit %d: %s", code, errb.String())
				}
				return out.String()
			}
			waitUntil(t, 20e9, "the member's row", func() bool { return strings.Contains(status(), "server.trusted_proxies is not set on") })
			if got := status(); strings.Contains(got, "Origin") {
				t.Errorf("without such a request: %s", got)
			}
			if code, b := s.send(t, "/api/dash/v1/boards", "{}", "Origin", "http://boards.example.org"); code == 403 {
				t.Errorf("refused while sign-in is off: %s", b)
			}
			name := storetest.QueryString(t, db.SuperURL, "SELECT name FROM members")
			waitUntil(t, 20e9, "the node in the status", func() bool { return strings.Contains(status(), "would refuse: "+name+";") })
			s.stop(t)
			for hours, want := range map[int]bool{23: true, 25: false} {
				storetest.Exec(t, db.SuperURL, "DELETE FROM members")
				storetest.Exec(t, db.SuperURL, `INSERT INTO members (instance, name, roles, version, started_at, heartbeat, stats)
					VALUES (gen_random_uuid(), 'n', '{all}', 'x', now(), now(), jsonb_build_object('hostMismatchAtMs', (extract(epoch FROM now() - $1 * interval '1 hour') * 1000)::bigint))`, hours)
				if got := status(); strings.Contains(got, "Origin") != want {
					t.Errorf("%d hours later: %s", hours, got)
				}
			}
		})
	}
}

// Row 1 of the second plan review: where sign-in is on, the first administrator is refused while a live node has
// no server.trusted_proxies, and the message names it. serve declares the setting, also as an empty list.
func TestTrustedProxiesOnEveryNode(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, seedYAML)
			if r := migrateCLI(t, cfg, env); r.code != 0 {
				t.Fatal(r.stderr)
			}
			caps := func() string {
				return storetest.QueryString(t, db.SuperURL, "SELECT coalesce(string_agg(array_to_string(capabilities, ','), ';'), '') FROM members WHERE heartbeat > now() - interval '1 minute'")
			}
			add := func(mail string) result {
				var out, errb lockedBuffer
				code := run(itestCtx(t), runEnv{Args: []string{"users", "add", "--email", mail, "--name", "Ada", "--role", "admin", "--password-stdin", "--config", cfg},
					Environ: env, Stdout: &out, Stderr: &errb, Stdin: strings.NewReader(adaPass)})
				return result{code, out.String(), errb.String()}
			}
			storetest.Exec(t, db.SuperURL, "UPDATE install_state SET sign_in_since = now()")
			without := startServe(t, cfg, env)
			without.waitReady(t)
			waitUntil(t, 20e9, "the member's row", func() bool { return caps() != "" })
			if got := caps(); got != "rate_limits_v1,webhook_auth_v1,sessions_v1,sign_in_v1,api_tokens_v1" {
				t.Errorf("capabilities without the setting: %s", got)
			}
			if !strings.Contains(without.stderr.String()+without.stdout.String(), "server.trusted_proxies is not set") {
				t.Error("serve says nothing of the missing setting")
			}
			name := storetest.QueryString(t, db.SuperURL, "SELECT name FROM members")
			if r := add(adaMail); r.code != 1 || !strings.Contains(r.stderr, "server.trusted_proxies is not set on "+name) {
				t.Errorf("the first administrator: exit %d, %q", r.code, r.stderr)
			}
			without.stop(t)
			storetest.Exec(t, db.SuperURL, "DELETE FROM members")
			with := startServe(t, cfg, append([]string{"PULSUS_DASH_SERVER_TRUSTED_PROXIES="}, env...))
			with.waitReady(t)
			waitUntil(t, 20e9, "the member's row", func() bool { return caps() != "" })
			if got := caps(); got != "rate_limits_v1,webhook_auth_v1,sessions_v1,sign_in_v1,api_tokens_v1,trusted_proxies" {
				t.Errorf("capabilities with an empty list: %s", got)
			}
			if r := add(adaMail); r.code != 0 {
				t.Errorf("the first administrator: exit %d, %q", r.code, r.stderr)
			}
			with.stop(t)
		})
	}
}
