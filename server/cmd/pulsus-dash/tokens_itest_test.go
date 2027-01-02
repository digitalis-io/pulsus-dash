//go:build itest

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

var tokenText = regexp.MustCompile(`pulsus_(sa|pat)_[0-9A-Za-z]{49}`)

// tokenAdd runs tokens add and returns the token, which is all that stands on standard output.
func tokenAdd(t *testing.T, cfg string, env []string, args ...string) (token, stderr string) {
	t.Helper()
	r := cli(t, cfg, env, nil, "", append([]string{"tokens", "add"}, args...)...)
	if r.code != 0 || !regexp.MustCompile(`^`+tokenText.String()+`\n$`).MatchString(r.stdout) || tokenText.MatchString(r.stderr) {
		t.Fatalf("tokens add: exit %d, %d bytes on standard output, stderr %s", r.code, len(r.stdout), r.stderr)
	}
	return strings.TrimSpace(r.stdout), r.stderr
}

type brokenPipe struct{}

func (brokenPipe) Write([]byte) (int, error) { return 0, errors.New("broken pipe") }

// itest:tokens-command (#60 §6): what an operator types and sees, with no server running and with one.
func TestTokensCommand(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			cfg, env := dbConfig(t, db, seedYAML+"server:\n  trusted_proxies: []\nkek:\n  provider: file\n  key_ref: file:"+kek+"\n")
			var all strings.Builder
			cmd := func(args ...string) result {
				t.Helper()
				r := cli(t, cfg, env, nil, "", args...)
				all.WriteString(r.stdout + r.stderr)
				return r
			}
			want := func(what string, r result, code int, stdout, stderr string) {
				t.Helper()
				if r.code != code || !strings.Contains(r.stdout, stdout) || !strings.Contains(r.stderr, stderr) {
					t.Errorf("%s: exit %d, stdout %q, stderr %q; want %d, %q, %q", what, r.code, r.stdout, r.stderr, code, stdout, stderr)
				}
			}
			want("an account", cmd("service-accounts", "add", "--name", "terraform", "--role", "admin"), 0, "added terraform (admin), id ", "")
			id := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM service_accounts")
			want("twice", cmd("service-accounts", "add", "--name", "Terraform", "--role", "admin"), 1, "", "a service account with this name exists; nothing was changed")
			want("no role", cmd("service-accounts", "add", "--name", "x"), 1, "", "unknown role")
			want("no name", cmd("service-accounts", "disable"), 2, "", "--name is required")
			want("another word", cmd("service-accounts", "delete"), 2, "", "usage: pulsus-dash <service-accounts add|")
			want("no words", cmd("tokens"), 2, "", "tokens add|list|revoke")
			for _, n := range []string{"0d", "367d", "90", "1y", "-1d"} {
				want("--expires-in "+n, cmd("tokens", "add", "--service-account", "terraform", "--name", "x", "--expires-in", n), 2, "", "from 1d to 366d")
			}
			want("nobody's", cmd("tokens", "add", "--service-account", "ansible", "--name", "x"), 1, "", "no such service account")
			want("a token as an argument", cmd("tokens", "add", "--service-account", "terraform", "--name", "x", "--token", "x"), 2, "", "not defined")
			want("nobody", cmd("tokens", "revoke", "--id", id), 1, "", "no such token; nothing was changed")
			want("no id", cmd("tokens", "revoke", "--id", "terraform"), 2, "", "tokens list")

			token, told := tokenAdd(t, cfg, env, "--service-account", "terraform", "--name", "production", "--role", "admin", "--expires-in", "90d")
			until := time.Now().UTC().Add(90 * 24 * time.Hour).Format("2 January 2006")
			if told != "Shown this once. Valid until "+until+". Send X-Pulsus-User: "+id+"\n" {
				t.Errorf("standard error: %s", told)
			}
			plain, _ := tokenAdd(t, cfg, env, "--service-account", "terraform", "--name", "plan")
			if got := storetest.QueryString(t, db.SuperURL, "SELECT role || ' ' || round(extract(epoch FROM expires_at - created_at) / 86400) FROM api_tokens WHERE name = 'plan'"); got != "viewer 90" {
				t.Errorf("without --role and --expires-in: %s", got)
			}
			r := cmd("tokens", "list")
			if r.code != 0 || !regexp.MustCompile(`(?m)^terraform +production +`+token[len(token)-4:]+` +admin +admin +live +\S+Z +never +- +`+uuidPattern+`$`).MatchString(r.stdout) {
				t.Errorf("the list: %s", r.stdout)
			}

			s := startServe(t, cfg, env)
			s.waitReady(t)
			waitUntil(t, 20*time.Second, "the heartbeat", func() bool { return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM members") == 1 })
			with := func(k string) int {
				t.Helper()
				code, _, _ := do(t, s, "GET", "/api/dash/v1/board-tree", nil, "Authorization", "Bearer "+k, "X-Pulsus-User", id)
				return code
			}
			if with(token) != 200 || with(plain) != 200 {
				t.Error("a token made while no server ran isn't taken")
			}
			tokenAdd(t, cfg, env, "--service-account", "terraform", "--name", "beside a server")
			want("a role", cmd("service-accounts", "set-role", "--name", "TERRAFORM", "--role", "viewer"), 0, "terraform is now viewer", "")
			waitUntil(t, 3*time.Second, "the lower role", func() bool {
				_, _, b := do(t, s, "GET", "/api/dash/v1/bootstrap", nil, "Authorization", "Bearer "+token)
				return strings.Contains(string(b), `"role":"viewer"`)
			})
			want("accounts", cmd("service-accounts", "list"), 0, "terraform  viewer  active  3            20", "")
			tid := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM api_tokens WHERE name = 'production'")
			want("revoke", cmd("tokens", "revoke", "--id", tid), 0, "revoked; that holds on every server within 2 seconds", "")
			waitUntil(t, 3*time.Second, "the revocation", func() bool { return with(token) == 401 })
			want("revoke again", cmd("tokens", "revoke", "--id", tid), 0, "it was revoked already", "")

			// What a person made for programs outlives their password: set-password says so.
			addPerson(t, cfg, env, adaMail, "admin")
			storetest.Exec(t, db.SuperURL, "UPDATE api_tokens SET created_by_kind = 'user', created_by = (SELECT id FROM users) WHERE name = 'plan'")
			r = cli(t, cfg, env, nil, benPass+"\n", "users", "set-password", "--email", adaMail, "--password-stdin")
			plan := storetest.QueryString(t, db.SuperURL, "SELECT id::text FROM api_tokens WHERE name = 'plan'")
			if r.code != 0 || !strings.Contains(r.stdout, "revoked their access tokens") || !strings.Contains(r.stdout, "- terraform, plan, viewer: pulsus-dash tokens revoke --id "+plan) || strings.Count(r.stdout, "--id") != 1 {
				t.Errorf("set-password: %d %s %s", r.code, r.stdout, r.stderr)
			}

			want("status", cmd("sign-in", "status"), 0, "live access tokens of service accounts: 2; programs without one stop when sign-in is turned on", "")
			want("on", cmd("sign-in", "on", "--yes"), 0, "without an access token stop. Live tokens of service accounts, which go on: 2.", "")
			waitUntil(t, 3*time.Second, "sign-in", func() bool { code, _, _ := do(t, s, "GET", "/api/dash/v1/version", nil); return code == 401 })
			if with(plain) != 200 {
				t.Error("the program stops on the day of sign-in")
			}
			want("status", cmd("sign-in", "status"), 0, "live access tokens of service accounts: 2\n", "")

			// An output that is closed: nobody will ever have the token, so it is revoked.
			var errb lockedBuffer
			if code := run(itestCtx(t), runEnv{Args: []string{"tokens", "add", "--config", cfg, "--service-account", "terraform", "--name", "lost"}, Environ: env, Stdout: brokenPipe{}, Stderr: &errb}); code != 1 ||
				!strings.Contains(errb.String(), "so it was revoked") || storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM api_tokens WHERE name = 'lost' AND revoked_at IS NOT NULL") != 1 {
				t.Errorf("a broken pipe: %d %s", code, errb.String())
			}

			want("disable", cmd("service-accounts", "disable", "--name", "terraform"), 0, "disabled terraform and revoked its tokens", "")
			waitUntil(t, 3*time.Second, "the disabling", func() bool { return with(plain) == 401 })
			want("a token for a disabled one", cmd("tokens", "add", "--service-account", "terraform", "--name", "x"), 1, "", "is disabled; nothing was changed")
			want("enable", cmd("service-accounts", "enable", "--name", "terraform"), 0, "the tokens it had before stay revoked", "")
			time.Sleep(2500 * time.Millisecond)
			if with(plain) != 401 {
				t.Error("enabling brings a token back")
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_events WHERE (action LIKE 'token.%' OR action LIKE 'service_account.%') AND action <> 'token.refused'"); n != 10 {
				t.Errorf("%d audit events, want 10", n)
			}
			if tokenText.MatchString(all.String()) || strings.Contains(s.stderr.String(), token[12:40]) || strings.Contains(s.stderr.String(), plain[12:40]) {
				t.Error("a token stands in another output or in the log")
			}
			s.stop(t)

			// A database that this release hasn't migrated.
			storetest.Exec(t, db.SuperURL, "UPDATE goose_db_version SET is_applied = false WHERE version_id >= 51")
			for _, x := range [][]string{{"tokens", "list"}, {"service-accounts", "list"}} {
				want("an older schema", cmd(x...), 1, "", "run pulsus-dash migrate")
			}
		})
	}
}

const uuidPattern = `[0-9a-f]{8}-[0-9a-f-]{27}`

// itest:token-nowhere, itest:sa-token-ack and itest:token-author (#60 §4): a program works for a while, with alerts, boards, rules and queries, sign-in off
// and on. Its writes name it where people look, the audit log has the token's id, and the token itself is nowhere.
func TestTokenProgram(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			var mu sync.Mutex
			var upstream strings.Builder
			fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				_, _ = fmt.Fprintln(&upstream, r.Method, r.URL, r.Header, string(b))
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[]}}`))
			}))
			defer fake.Close()
			p := newPipelineEnv(t, c, "server:\n  trusted_proxies: []\n")
			storetest.Exec(t, p.db.SuperURL, "UPDATE tenant_bindings SET datasource_url = $1", fake.URL)
			s := p.serve(t, firing())
			tokens := map[string]string{}
			for name, role := range map[string]string{"terraform": "editor", "bot": "responder"} {
				if r := cli(t, p.cfg, p.env, nil, "", "service-accounts", "add", "--name", name, "--role", role); r.code != 0 {
					t.Fatal(r.stderr)
				}
				tokens[name], _ = tokenAdd(t, p.cfg, p.env, "--service-account", name, "--name", "production", "--role", role)
			}
			id := func(sql string) string { return storetest.QueryString(t, p.db.SuperURL, sql) }
			bot, botToken := id("SELECT id::text FROM service_accounts WHERE name = 'bot'"), id("SELECT t.id::text FROM api_tokens t JOIN service_accounts a ON a.id = t.service_account_id WHERE a.name = 'bot'")
			tfToken := id("SELECT t.id::text FROM api_tokens t JOIN service_accounts a ON a.id = t.service_account_id WHERE a.name = 'terraform'")
			as := func(who, method, path, body string, status int, hdr ...string) (http.Header, string) {
				t.Helper()
				code, h, b := do(t, s, method, path, []byte(body), append(hdr, "Authorization", "Bearer "+tokens[who])...)
				if code != status {
					t.Fatalf("%s: %s %s = %d %s, want %d", who, method, path, code, b, status)
				}
				return h, string(b)
			}
			has := func(what, got string, parts ...string) {
				t.Helper()
				for _, x := range parts {
					if !strings.Contains(got, x) {
						t.Errorf("%s: %s, want %s", what, got, x)
					}
				}
			}
			const api = "/api/dash/v1"
			for round, on := range []bool{false, true} {
				if on {
					addPerson(t, p.cfg, p.env, adaMail, "admin")
					waitUntil(t, 20*time.Second, "the heartbeat", func() bool { return storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM members") == 1 })
					if r := cli(t, p.cfg, p.env, nil, "", "sign-in", "on", "--yes"); r.code != 0 {
						t.Fatal(r.stderr)
					}
					waitUntil(t, 5*time.Second, "sign-in", func() bool { code, _, _ := do(t, s, "GET", api+"/version", nil); return code == 401 })
				}
				h, b := as("terraform", "POST", api+"/boards", fmt.Sprintf(`{"spec":{"title":"Board %d","panels":[],"sections":[]}}`, round), 201)
				has("the board's author", b, `"kind":"service_account"`, `"name":"terraform"`)
				_, _ = as("terraform", "PUT", h.Get("Location"), `{"spec":{"title":"Board again","panels":[],"sections":[]}}`, 200, "If-Match", h.Get("ETag"))
				_, b = as("terraform", "GET", api+"/boards", "", 200)
				has("the list of boards", b, `"name":"terraform"`)
				rh, b := as("terraform", "POST", api+"/alerting/rules", fmt.Sprintf(`{"spec":{"title":"Rule %d","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
					"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`, round), 201)
				rule, _ := obj(t, []byte(b))["uid"].(string)
				_, b = as("terraform", "GET", rh.Get("Location")+"/versions", "", 200)
				has("the rule's versions", b, `"name":"terraform (production)"`, `"kind":"service_account"`, `"source":"api"`)
				_, _ = as("terraform", "POST", api+"/annotations", fmt.Sprintf(`{"at":%d,"kind":"deploy","text":"v%d"}`, time.Now().UnixMilli(), round), 201)
				_, _ = as("terraform", "POST", api+"/query/promql/range?tenant=default", rangeBody("up", ""), 200)
				_, b = as("terraform", "POST", api+"/users", `{}`, 403)
				has("users", b, "token.not_allowed")

				f, err := feedtest.Dial("ws://"+s.addr+api+"/alerting/feed", "", "Authorization", "Bearer "+tokens["bot"])
				if err != nil {
					t.Fatal(err)
				}
				if err := f.Send([]byte(`{"type":"alerts.subscribe","id":"a","filter":{"ruleUids":["` + rule + `"]}}`)); err != nil {
					t.Fatal(err)
				}
				var inst string
				waitUntil(t, 90*time.Second, "the alert", func() bool {
					_ = f.Send([]byte(`{"type":"ping"}`))
					_, b := as("bot", "GET", api+"/alerting/instances?ruleUid="+rule, "", 200)
					var v struct {
						Items []struct{ State, Instance string }
					}
					_ = json.Unmarshal([]byte(b), &v)
					if len(v.Items) == 1 && v.Items[0].State == "firing" {
						inst = v.Items[0].Instance
					}
					return inst != ""
				})
				_, b = as("bot", "POST", api+"/alerting/rules/"+rule+"/instances/"+inst+"/ack", "", 200)
				has("the answer to the ack", b, `"ackedByName":"bot"`)
				for {
					m, err := f.Read(20 * time.Second)
					if err != nil {
						t.Fatalf("the ack on the feed: %v", err)
					}
					if strings.Contains(string(m), `"type":"alerts.ack"`) {
						has("the ack on the feed", string(m), `{"kind":"service_account","id":"`+bot+`","name":"bot"}`)
						break
					}
				}
				_ = f.Close()
				_, b = as("bot", "GET", api+"/alerting/rules/"+rule+"/instances/"+inst, "", 200)
				has("the instance", b, `"ackedByName":"bot"`)
				_, b = as("bot", "GET", api+"/alerting/rules/"+rule+"/history?from="+fmt.Sprint(time.Now().Add(-time.Hour).UnixMilli())+"&to="+fmt.Sprint(time.Now().UnixMilli()), "", 200)
				has("the history", b, `"name":"bot"`)
				_, _ = as("bot", "PUT", h.Get("Location"), `{}`, 403)
				if code, _, _ := do(t, s, "GET", api+"/boards", nil, "Authorization", "Token "+tokens["bot"]); code != 401 {
					t.Errorf("a wrong form: %d", code)
				}
				as("terraform", "DELETE", rh.Get("Location"), "", 204, "If-Match", rh.Get("ETag"))
			}

			if got := id("SELECT string_agg(DISTINCT source, ',') FROM board_versions"); got != "api" {
				t.Errorf("the boards' sources: %s", got)
			}
			audits := storetest.QueryRows(t, p.db.SuperURL, "SELECT DISTINCT actor_kind, coalesce(token_id::text, '-') FROM audit_events WHERE action NOT LIKE 'token.%' AND action NOT LIKE 'service_account.%' AND actor_kind <> 'system' ORDER BY 2")
			for _, a := range audits {
				if a[0] != "service_account" || a[1] != botToken && a[1] != tfToken {
					t.Errorf("an audit event by %v", a)
				}
			}
			if len(audits) != 2 {
				t.Errorf("audit events of %d tokens, want 2", len(audits))
			}
			if n := storetest.QueryInt(t, p.db.SuperURL, "SELECT count(*) FROM audit_events WHERE token_id IS NOT NULL AND request_id IS NULL AND action <> 'access.refused'"); n != 0 {
				t.Errorf("%d events without a request", n)
			}
			log := s.stderr.String()
			has("the access log", log, `"token_id":"`+tfToken+`"`, `"msg":"token_refused"`, `"permission":"x-token"`)
			s.stop(t)
			log = s.stderr.String() + s.stdout.String()
			// Every table, whole: the token isn't there in any form. The hash is in api_tokens only.
			for _, x := range storetest.QueryRows(t, p.db.SuperURL, `SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY 1`) {
				rows := storetest.QueryString(t, p.db.SuperURL, "SELECT coalesce(string_agg(r::text, ' '), '') FROM "+x[0]+" r")
				for who, k := range tokens {
					if strings.Contains(rows, k[12:50]) {
						t.Errorf("%s holds the token of %s", x[0], who)
					}
					if hash := id("SELECT encode(sha256('" + k + "'), 'hex')"); x[0] != "api_tokens" && strings.Contains(rows, hash) || strings.Contains(log, hash) {
						t.Errorf("%s, or the log, holds the hash of %s", x[0], who)
					}
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if upstream.Len() == 0 {
				t.Error("nothing reached PulsusDB")
			}
			for who, k := range tokens {
				if strings.Contains(log, k[12:50]) || strings.Contains(log, k[len(k)-10:]) {
					t.Errorf("the log holds the token of %s", who)
				}
				if strings.Contains(upstream.String(), k[12:50]) || strings.Contains(upstream.String(), "Bearer") {
					t.Errorf("PulsusDB gets the token of %s", who)
				}
			}
		})
	}
}

// A real pipe that is closed, with the built program: writing into it would end the program before it could revoke the token (review 1). And
// an output that goes nowhere makes none.
func TestTokensAddIntoClosedPipe(t *testing.T) {
	db, cfg, env := migratedDB(t, storetest.Clusters(t)[0], "")
	if r := cli(t, cfg, env, nil, "", "service-accounts", "add", "--name", "terraform", "--role", "viewer"); r.code != 0 {
		t.Fatal(r.stderr)
	}
	bin := filepath.Join(t.TempDir(), "pulsus-dash")
	if out, err := exec.CommandContext(itestCtx(t), "go", "build", "-o", bin, ".").CombinedOutput(); err != nil { // #nosec G204 -- the test's own build
		t.Fatalf("build: %v %s", err, out)
	}
	add := func(name string, to *os.File, same bool) (int, string) {
		t.Helper()
		cmd := exec.CommandContext(itestCtx(t), bin, "tokens", "add", "--config", cfg, "--service-account", "terraform", "--name", name) // #nosec G204 -- the same
		var errb bytes.Buffer
		cmd.Env, cmd.Stdout, cmd.Stderr = env, to, &errb
		if same { // 2>&1
			cmd.Stderr = to
		}
		_ = cmd.Run()
		return cmd.ProcessState.ExitCode(), errb.String()
	}
	tokens := func(name string) string {
		return storetest.QueryString(t, db.SuperURL, "SELECT count(*) || ' ' || count(revoked_at) FROM api_tokens WHERE name = $1", name)
	}
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	_ = r.Close()
	defer func() { _ = w.Close() }()
	if code, said := add("pipe", w, false); code != 1 || !strings.Contains(said, "so it was revoked") || tokens("pipe") != "1 1" {
		t.Errorf("a closed pipe: exit %d, %q, tokens and revoked ones %s", code, said, tokens("pipe"))
	}
	if code, _ := add("both", w, true); code != 1 || tokens("both") != "1 1" {
		t.Errorf("a closed pipe for both: exit %d, tokens and revoked ones %s", code, tokens("both"))
	}
	null, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = null.Close() }()
	if code, said := add("null", null, false); code != 2 || !strings.Contains(said, "nobody would get the token") || tokens("null") != "0 0" {
		t.Errorf("no output at all: exit %d, %q, tokens %s", code, said, tokens("null"))
	}
}
