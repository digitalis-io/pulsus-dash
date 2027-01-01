//go:build itest

package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static/statictest"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/notifytest"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// served is a serve process running in-process on a loopback listener.
type served struct {
	cancel         context.CancelFunc
	ready          chan string
	done           chan int
	addr           string
	stdout, stderr *lockedBuffer
}

// startServe runs serve with the signed test asset tree (statictest.Default).
func startServe(t *testing.T, cfg string, env []string) *served {
	t.Helper()
	return startServeArgs(t, env, true, "serve", "--config", cfg)
}

// startServeArgs runs the CLI with args; assets selects the signed test tree or none.
func startServeArgs(t *testing.T, env []string, assets bool, args ...string) *served {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
	go func() {
		e := runEnv{Args: args, Environ: env, Stdout: s.stdout, Stderr: s.stderr, Listener: ln, Ready: s.ready}
		if assets {
			e.Assets = statictest.Default()
			e.AssetKeys = []ed25519.PublicKey{statictest.Public(statictest.Key())}
		}
		s.done <- run(ctx, e)
	}()
	t.Cleanup(func() {
		cancel()
		_ = ln.Close()
	})
	return s
}

func (s *served) waitReady(t *testing.T) {
	t.Helper()
	select {
	case s.addr = <-s.ready:
	case code := <-s.done:
		s.done <- code
		t.Fatalf("serve exited %d before Ready; stderr %q", code, s.stderr.String())
	case <-time.After(30 * time.Second):
		t.Fatal("serve not ready after 30s")
	}
}

// exit waits for serve to exit by itself.
func (s *served) exit(t *testing.T) int {
	t.Helper()
	select {
	case code := <-s.done:
		select {
		case <-s.ready:
			t.Error("serve sent Ready before failing")
		default:
		}
		return code
	case <-time.After(30 * time.Second):
		t.Fatal("serve still running after 30s")
		return -1
	}
}

func (s *served) stop(t *testing.T) {
	t.Helper()
	s.cancel()
	select {
	case code := <-s.done:
		if code != 0 {
			t.Errorf("serve exit %d after cancel; stderr %q", code, s.stderr.String())
		}
	case <-time.After(20 * time.Second):
		t.Fatal("serve did not stop")
	}
}

func (s *served) get(t *testing.T, path string, hdr ...string) (int, map[string]any) {
	t.Helper()
	c := http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest(http.MethodGet, "http://"+s.addr+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("GET %s body %q: %v", path, b, err)
	}
	return resp.StatusCode, m
}

func checks(m map[string]any) string {
	c, _ := m["checks"].(map[string]any)
	return m["status"].(string) + " postgres=" + c["postgres"].(string) + " schema=" + c["schema"].(string)
}

// migratedDB returns a migrated, seeded database and a config for it.
func migratedDB(t *testing.T, c storetest.Cluster, extra string) (*storetest.TestDB, string, []string) {
	t.Helper()
	db := storetest.NewDB(t, c)
	cfg, env := dbConfig(t, db, seedYAML+extra)
	if r := migrateCLI(t, cfg, env); r.code != 0 {
		t.Fatalf("migrate: exit %d stderr %q", r.code, r.stderr)
	}
	return db, cfg, env
}

func TestServeRefusesOlderSchema(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db := storetest.NewDB(t, c)
			cfg, env := dbConfig(t, db, "")
			s := startServe(t, cfg, env)
			want := fmt.Sprintf("pulsus-dash: database schema version 0 is older than this binary requires (%d); run pulsus-dash migrate\n", store.SchemaLatest())
			if code := s.exit(t); code != 1 || !strings.HasSuffix(s.stderr.String(), want) {
				t.Errorf("exit %d stderr %q, want 1 ending %q", code, s.stderr.String(), want)
			}
		})
	}
}

func TestServeRefusesBypassRole(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, _ := migratedDB(t, c, "")
			s := startServe(t, cfg, []string{"PG_OWNER=" + db.OwnerURL, "PG_APP=" + db.SuperURL, deliveryOff, adminOff})
			want := "pulsus-dash: postgres role \"postgres\" bypasses row-level security; serve must connect as pulsus_app\n"
			if code := s.exit(t); code != 1 || !strings.HasSuffix(s.stderr.String(), want) {
				t.Errorf("exit %d stderr %q, want 1 ending %q", code, s.stderr.String(), want)
			}
		})
	}
}

// TestServeWithoutDigestIndex: a server whose database lacks the index that the check before each send needs starts, and says what that means and what to do.
func TestServeWithoutDigestIndex(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			for _, missing := range []bool{false, true} {
				if missing {
					storetest.Exec(t, db.SuperURL, "DROP INDEX delivery_jobs_digests")
				}
				s := startServe(t, cfg, env)
				s.waitReady(t)
				s.stop(t)
				log := s.stdout.String() + s.stderr.String()
				if got := strings.Contains(log, `"level":"ERROR","msg":"alerting_delivery_index_missing"`) && strings.Contains(log, "pulsus-dash migrate"); got != missing {
					t.Errorf("index missing %v: said so %v; log %s", missing, got, log)
				}
			}
		})
	}
}

func TestReadyzIgnoresPulsusDB(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			if code, m := s.get(t, "/readyz"); code != 200 || checks(m) != "ready postgres=ok schema=ok" {
				t.Errorf("/readyz %d %v", code, m)
			}
			if code, _ := s.get(t, "/healthz"); code != 200 {
				t.Errorf("/healthz %d", code)
			}
			s.stop(t)
		})
	}
}

func TestReadyzPostgresStopped(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, _ := migratedDB(t, c, "")
			proxied, stop := storetest.NewProxy(t, db.AppURL)
			s := startServe(t, cfg, []string{"PG_OWNER=" + db.OwnerURL, "PG_APP=" + proxied, deliveryOff, adminOff})
			s.waitReady(t)
			stop()
			deadline := time.Now().Add(3 * time.Second)
			for {
				code, m := s.get(t, "/readyz")
				if code == 503 && checks(m) == "not_ready postgres=unreachable schema=unknown" {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("/readyz still %d %v after 3s", code, m)
				}
				time.Sleep(100 * time.Millisecond)
			}
			if code, _ := s.get(t, "/healthz"); code != 200 {
				t.Errorf("/healthz %d with Postgres stopped", code)
			}
			s.stop(t)
		})
	}
}

func TestServeRefusesUnseeded(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			storetest.Exec(t, db.SuperURL, "DELETE FROM install_state")
			s := startServe(t, cfg, env)
			want := "pulsus-dash: database is not initialised; run pulsus-dash migrate\n"
			if code := s.exit(t); code != 1 || !strings.HasSuffix(s.stderr.String(), want) {
				t.Errorf("exit %d stderr %q, want 1 ending %q", code, s.stderr.String(), want)
			}
		})
	}
}

func TestServeGracefulShutdown(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			start := time.Now()
			s.stop(t)
			if d := time.Since(start); d >= 15*time.Second {
				t.Errorf("shutdown took %v, want < shutdown_grace (15s)", d)
			}
		})
	}
}

// An export of the audit log whose caller reads nothing holds no roll up (#992): it is cut at once, and serve exits 0.
func TestServeStopsBesideExport(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			storetest.Exec(t, db.SuperURL, `INSERT INTO audit_events (org_id, rclass, at, id, actor_kind, action, resource_kind, resource_id, diff, hash)
				SELECT o.id, 13, now() - g * interval '1 microsecond', gen_random_uuid(), 'system', 'alert_rule.create', 'alert_rule', 'big',
					jsonb_build_object('text', (SELECT string_agg(md5(g || ' ' || i), '') FROM generate_series(1, 32768) i)), sha256('x') FROM orgs o, generate_series(1, 40) g`)
			conn, err := net.Dial("tcp", s.addr)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Close() }()
			if _, err := io.WriteString(conn, "GET /api/dash/v1/audit/export?format=csv HTTP/1.1\r\nHost: "+s.addr+"\r\n\r\n"); err != nil {
				t.Fatal(err)
			}
			if b := make([]byte, 15); second(io.ReadFull(conn, b)) != nil || string(b) != "HTTP/1.1 200 OK" {
				t.Fatalf("the export begins with %q", b)
			}
			time.Sleep(time.Second) // it fills what is between, and waits
			start := time.Now()
			s.stop(t)
			if d := time.Since(start); d > 10*time.Second {
				t.Errorf("serve took %v to stop", d)
			}
			if log := s.stdout.String() + s.stderr.String(); !strings.Contains(log, `"msg":"audit_export_cut","reason":"server_stopping"`) {
				t.Errorf("not in the log: %s", log)
			}
		})
	}
}

func second[A, B any](_ A, b B) B { return b }

// S3
func TestServeAPIOnlyFlag(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "")
			s := startServeArgs(t, env, false, "serve", "--config", cfg, "--api-only")
			s.waitReady(t)
			if code, m := s.get(t, "/readyz"); code != 200 {
				t.Errorf("/readyz %d %v", code, m)
			}
			code, m := s.get(t, "/", "Accept", "text/html")
			if e, _ := m["error"].(map[string]any); code != 404 || e["code"] != "not_found" {
				t.Errorf("GET / = %d %v, want the 404 envelope", code, m)
			}
			s.stop(t)
			n := 0
			for _, line := range strings.Split(s.stderr.String(), "\n") {
				if strings.Contains(line, `"level":"WARN"`) && strings.Contains(line, `"msg":"serving the API only (development); no client assets are served"`) {
					n++
				}
			}
			if n != 1 {
				t.Errorf("%d warn records 'serving the API only', want 1; stderr %q", n, s.stderr.String())
			}
		})
	}
}

// M4
func TestBootstrapItest(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "  slug: demo\n")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			code, m := s.get(t, "/api/dash/v1/bootstrap")
			org, _ := m["org"].(map[string]any)
			tenants, _ := m["tenants"].([]any)
			if code != 200 || org["slug"] != "default" || org["name"] != "Default organisation" || len(tenants) != 1 {
				t.Fatalf("bootstrap = %d %v", code, m)
			}
			if tn, _ := tenants[0].(map[string]any); tn["slug"] != "demo" || m["default_tenant"] != "demo" {
				t.Errorf("tenants = %v default_tenant = %v, want demo", tenants, m["default_tenant"])
			}
			s.stop(t)
		})
	}
}

// SC4
func TestServeRunsSelfCheck(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			var hits atomic.Int32
			target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				hits.Add(1)
				w.WriteHeader(http.StatusOK)
			}))
			t.Cleanup(target.Close)
			_, cfg, env := migratedDB(t, c, "")

			s := startServe(t, cfg, append(env, "PULSUS_DASH_SERVER_PUBLIC_URL="+target.URL))
			s.waitReady(t)
			deadline := time.Now().Add(5 * time.Second)
			for hits.Load() == 0 && time.Now().Before(deadline) {
				time.Sleep(20 * time.Millisecond)
			}
			time.Sleep(200 * time.Millisecond)
			if n := hits.Load(); n != 1 {
				t.Errorf("with public_url: %d requests to the target, want 1", n)
			}
			s.stop(t)

			hits.Store(0)
			s = startServe(t, cfg, env)
			s.waitReady(t)
			time.Sleep(time.Second)
			if n := hits.Load(); n != 0 {
				t.Errorf("without public_url: %d requests, want 0", n)
			}
			s.stop(t)
		})
	}
}

// TestWorkerShutdownRecords (ADR-0073 §9 step 4): SIGTERM during a 2 s send lets the send finish
// and record its outcome inside the shutdown grace.
func TestWorkerShutdownRecords(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, _, _ := migratedDB(t, c, "")
			org := storetest.QueryString(t, db.SuperURL, "SELECT bootstrap_org_id::text FROM install_state")
			kek, key := kekFile(t, t.TempDir(), "kek")
			cfg, env := dbConfig(t, db, seedYAML+"kek:\n  provider: file\n  key_ref: file:"+kek+"\n"+
				"egress:\n  allow_http: true\n  exceptions: [{org: "+org+", cidr: 127.0.0.0/8}]\n")
			env = append(env, deliveryOn)
			started := make(chan struct{}, 1)
			rc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				started <- struct{}{}
				time.Sleep(2 * time.Second)
				w.WriteHeader(http.StatusOK)
			}))
			defer rc.Close()
			app, err := store.Open(itestCtx(t), db.AppURL, 4)
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			ring, err := secrets.NewKeyring(key, nil)
			if err != nil {
				t.Fatal(err)
			}
			o, _ := uuid.Parse(org)
			cp := notifytest.SeedContactPoint(t, app, secrets.New(app, ring, nil), core.OrgID(o), notifytest.ContactPoint{Retries: 5,
				Hook: notifytest.Hook{URL: rc.URL + "/hook"}})
			id, _ := notifytest.Enqueue(t, app, core.OrgID(o), cp, notifytest.Job{Notification: notifytest.Fixture(1)})
			s := startServe(t, cfg, env)
			s.waitReady(t)
			select {
			case <-started:
			case <-time.After(30 * time.Second):
				t.Fatal("the delivery did not start")
			}
			stopAt := time.Now()
			s.cancel()
			select {
			case code := <-s.done:
				if code != 0 {
					t.Errorf("exit %d; stderr %q", code, s.stderr.String())
				}
			case <-time.After(15 * time.Second):
				t.Fatal("serve did not exit inside the 15 s grace")
			}
			if d := time.Since(stopAt); d > 15*time.Second {
				t.Errorf("exit %v after SIGTERM, want inside the grace", d)
			}
			if st := storetest.QueryString(t, db.SuperURL, "SELECT status FROM notification_deliveries WHERE job_id = $1", id); st != "delivered" {
				t.Errorf("attempt row %q, want delivered", st)
			}
		})
	}
}
