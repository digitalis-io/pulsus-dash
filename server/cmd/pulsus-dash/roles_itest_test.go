//go:build itest

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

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
			// From here on nobody signs in, so whatever opens a transaction is a loop of the server, and says so (part E).
			storetest.Exec(t, db.SuperURL, `CREATE OR REPLACE FUNCTION public.pulsus_bind_org(org uuid, audit_floor timestamptz, caps text, viewer text) RETURNS void
				LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$ BEGIN
				IF viewer IS DISTINCT FROM 'system' THEN RAISE EXCEPTION 'a transaction for nobody'; END IF;
				PERFORM public.pulsus_bind_settings(org, audit_floor);
				PERFORM set_config('pulsus.caps', coalesce(caps, ''), true), set_config('pulsus.viewer', viewer, true); END $$`)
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

			if log := s.stdout.String() + s.stderr.String(); strings.Contains(log, "a transaction for nobody") {
				t.Errorf("a loop doesn't say that it is the server's own work: %.2000s", log[strings.Index(log, "a transaction for nobody"):])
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
			if s := storetest.QueryString(t, db.SuperURL, "SELECT count(*)::text FROM audit_events WHERE actor_kind = 'user' AND at > $1", since); s != "0" {
				t.Errorf("%s events by users who are gone", s)
			}
			t.Log(strconv.Itoa(len(asked)) + " requests to PulsusDB")
		})
	}
}
