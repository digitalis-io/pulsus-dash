//go:build itest

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"path"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// serverLoops are the packages whose loops in serve open transactions (#60 part E).
var serverLoops = []string{"alerting/backlog", "alerting/dispatch", "alerting/eval", "alerting/feed", "alerting/incidents", "alerting/leader",
	"alerting/provision", "alerting/watchdog", "linkstate", "notify", "rca", "retention"}

// bindings notes who each transaction is for, by the packages that opened it.
type bindings struct {
	mu sync.Mutex
	by map[string]map[string]bool
}

const ourPackages = "github.com/digitalis-io/pulsus-dash/server/internal/"

func (b *bindings) note(viewer *string) {
	who := "nobody"
	if viewer != nil {
		who = *viewer
	}
	pcs := make([]uintptr, 64)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(2, pcs)])
	var pkgs []string
	for {
		f, more := frames.Next()
		if p, ok := strings.CutPrefix(f.Function, ourPackages); ok {
			dir, name := path.Split(p)
			p = dir + strings.SplitN(name, ".", 2)[0]
			if p != "store" && !slices.Contains(pkgs, p) {
				pkgs = append(pkgs, p)
			}
		}
		if !more {
			break
		}
	}
	if slices.Contains(pkgs, "gateway") {
		return // a request
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, p := range pkgs {
		if b.by[p] == nil {
			b.by[p] = map[string]bool{}
		}
		b.by[p][who] = true
	}
}

func (b *bindings) of(pkg string) string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.Join(slices.Sorted(maps.Keys(b.by[pkg])), ", ")
}

func (b *bindings) others() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []string
	for p, who := range b.by {
		if len(who) != 1 || !who["system"] {
			out = append(out, p)
		}
	}
	return strings.Join(out, ", ")
}

// itest:alerting-without-session (#60, T06-023): with sign-in on, alert rules are evaluated and notifications sent
// whoever is there and whatever they may do. An editor makes a rule; then every user is disabled and every session
// ended, and only after that the series crosses the threshold: the firing and the resolved notification arrive, so
// does the deployment's heartbeat, and no request to PulsusDB says anything about a user.
func TestAlertingWithoutSession(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			kek, _ := kekFile(t, t.TempDir(), "kek")
			hook, beat := notifytest.NewReceiver(t), notifytest.NewHeartbeatReceiver(t, 0)

			var value atomic.Int64
			var mu sync.Mutex
			var asked []string
			var answered atomic.Int64
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				mu.Lock()
				asked = append(asked, fmt.Sprint(r.Method, " ", r.URL, " ", r.Header, " ", string(b)))
				mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				switch r.URL.Path {
				case "/api/v1/query":
					answered.Add(1)
					_, _ = fmt.Fprintf(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"api"},"value":[%d,"%d"]}]}}`, time.Now().Unix(), value.Load())
				default:
					_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
				}
			}))
			t.Cleanup(up.Close)
			storetest.Exec(t, db.SuperURL, "UPDATE tenant_bindings SET datasource_url = $1", up.URL)

			cfg, env := dbConfig(t, db, "datasource:\n  url: "+up.URL+"\nserver:\n  trusted_proxies: []\nkek:\n  provider: file\n  key_ref: file:"+kek+"\n"+
				"alerting:\n  heartbeat:\n    receiver_url_ref: env:HEARTBEAT_URL\n"+
				"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
			env = append(env, deliveryOn, "HEARTBEAT_URL="+beat.URL+"/beat")
			for mail, role := range map[string]string{adaMail: "admin", "edie@example.org": "editor"} {
				var out, errb lockedBuffer
				if code := run(itestCtx(t), runEnv{Args: []string{"users", "add", "--email", mail, "--name", "Some " + role, "--role", role, "--password-stdin", "--config", cfg},
					Environ: env, Stdout: &out, Stderr: &errb, Stdin: strings.NewReader(benPass + "\n")}); code != 0 {
					t.Fatalf("add %s: %s", role, errb.String())
				}
			}
			storetest.Exec(t, db.SuperURL, "UPDATE install_state SET sign_in_since = now()")

			// Work for the loops that run at the start: a retention class, and a link that nobody has looked at, of a paused rule.
			for _, sql := range []string{
				`INSERT INTO folders (org_id, id, uid, title, path) VALUES ($1, gen_random_uuid(), 'root', 'Root', '/') ON CONFLICT DO NOTHING`,
				`INSERT INTO retention_policies (org_id, domain, rclass, changed_at) VALUES ($1, 'alert_history', 13, now())`,
				`INSERT INTO alert_rules (org_id, id, uid, folder_id, owner_sa_id, title, kind, head_version, etag, shard, paused)
					SELECT $1, gen_random_uuid(), 'gone', f.id, gen_random_uuid(), 'Gone', 'threshold', 1, 1, 0, true FROM folders f WHERE f.org_id = $1`,
				`INSERT INTO alert_rule_versions (org_id, rule_id, version, spec, schema_version, content_hash, author_kind, source)
					SELECT $1, r.id, 1, '{}', 1, sha256('x'), 'local', 'ui' FROM alert_rules r WHERE r.org_id = $1`,
				`INSERT INTO alert_rule_links (org_id, rule_id, board_uid, panel_id, refs, origin, source_board_version, source_query_hash, rule_query_hash)
					SELECT $1, r.id, 'b', 'p', '{A}', true, 1, sha256('x'), sha256('x') FROM alert_rules r WHERE r.org_id = $1`,
			} {
				storetest.Exec(t, db.SuperURL, sql, org)
			}
			bound := &bindings{by: map[string]map[string]bool{}}
			store.SetBindHook(bound.note)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
			go func() {
				s.done <- run(ctx, runEnv{Args: []string{"serve", "--api-only", "--config", cfg}, Environ: env, Stdout: s.stdout, Stderr: s.stderr, Listener: ln, Ready: s.ready})
			}()
			t.Cleanup(func() {
				cancel()
				_ = ln.Close()
			})
			s.waitReady(t)
			defer store.SetBindHook(nil)
			defer s.stop(t)

			var cookies []string
			signIn := func(mail string) string {
				t.Helper()
				body, _ := json.Marshal(map[string]string{"email": mail, "password": benPass})
				code, h, _ := do(t, s, "POST", "/auth/password", body)
				if code != 200 {
					t.Fatalf("sign in: %d", code)
				}
				c := strings.SplitN(h.Get("Set-Cookie"), ";", 2)[0]
				_, id, _ := strings.Cut(c, "=")
				cookies = append(cookies, id)
				return c
			}
			ada, edie := signIn(adaMail), signIn("edie@example.org")
			cp := []byte(`{"name":"cp-a","isDefault":true,"delivery":{"retries":2,"timeoutSeconds":5,"sendResolved":true},
				"integrations":[{"uid":"hook","kind":"webhook","settings":{"url":{"value":"` + hook.URL + `/hook"}}}]}`)
			if code, _, b := do(t, s, "POST", "/api/dash/v1/alerting/contact-points", cp, "Cookie", edie); code != 403 {
				t.Errorf("a contact point by an editor: %d %s", code, b)
			}
			if code, _, b := do(t, s, "POST", "/api/dash/v1/alerting/contact-points", cp, "Cookie", ada); code != 201 {
				t.Fatalf("a contact point by an administrator: %d %s", code, b)
			}
			if code, _, b := do(t, s, "PUT", "/api/dash/v1/alerting/notification-policy", []byte(`{"groupWait":"1s","groupInterval":"5s","repeatInterval":"1h","routes":[]}`),
				"Cookie", ada, "If-Match", `"0"`); code != 200 {
				t.Fatalf("a policy by an administrator: %d %s", code, b)
			}
			rule := []byte(`{"spec":{"title":"API up","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
				"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`)
			if code, _, b := do(t, s, "POST", "/api/dash/v1/alerting/rules", rule, "Cookie", edie); code != 201 {
				t.Fatalf("a rule by an editor: %d %s", code, b)
			}

			// Nobody is left who could do anything.
			ids := storetest.QueryRows(t, db.SuperURL, "SELECT id::text, email, display_name FROM users")
			storetest.Exec(t, db.SuperURL, "DELETE FROM sessions")
			storetest.Exec(t, db.SuperURL, "UPDATE users SET active = false, role = 'viewer'")
			waitUntil(t, 10*time.Second, "the end of the sessions", func() bool {
				code, _, _ := do(t, s, "GET", "/api/dash/v1/alerting/rules", nil, "Cookie", edie)
				return code == 401
			})
			since, n := time.Now(), answered.Load()
			waitUntil(t, 60*time.Second, "an evaluation without users", func() bool { return answered.Load() > n })
			if hook.Count() != 0 {
				t.Error("a notification before the threshold was crossed")
			}
			status := func(p notifytest.Post) string {
				var body map[string]any
				_ = json.Unmarshal(p.Body, &body)
				s, _ := body["status"].(string)
				return s
			}
			value.Store(1)
			if ps := hook.Wait(t, 1, 90*time.Second); status(ps[0]) != "firing" {
				t.Errorf("the first notification: %s", ps[0].Body)
			}
			value.Store(0)
			waitUntil(t, 2*time.Minute, "the resolved notification", func() bool { ps := hook.Posts(); return status(ps[len(ps)-1]) == "resolved" })
			beat.WaitArrival(t, since, 90*time.Second)

			for _, l := range serverLoops {
				if got := bound.of(l); got != "system" {
					t.Errorf("%s opens transactions for %q, want system alone", l, got)
				}
			}
			if got := bound.others(); got != "" {
				t.Errorf("transactions for nobody or a person outside a request: %s", got)
			}
			mu.Lock()
			defer mu.Unlock()
			for _, r := range asked {
				for _, u := range ids {
					for _, v := range u {
						if strings.Contains(r, v) {
							t.Fatal("PulsusDB is told about a user")
						}
					}
				}
				for _, id := range cookies {
					if strings.Contains(r, id) {
						t.Fatal("PulsusDB is sent a session")
					}
				}
			}
			// What Edie was refused above is written within a minute, so maybe after she is gone.
			if s := storetest.QueryString(t, db.SuperURL, "SELECT count(*)::text FROM audit_events WHERE actor_kind = 'user' AND at > $1 AND NOT (action = 'access.refused' AND (diff->>'from')::bigint < $2)", since, since.UnixMilli()); s != "0" {
				t.Errorf("%s events by users who are gone", s)
			}
			t.Log(strconv.Itoa(len(asked)) + " requests to PulsusDB")
		})
	}
}
