//go:build itest

package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/feed/feedtest"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// feedMigration is the schema version of the episodes and the alert feed triggers (#640).
const feedMigration = 23

// itest:feed-old-binary (TestFeedOldBinary, T11-015, #640 §3.4): on schema 23 the previous
// release leads (its /readyz 200) and its evaluator moves an instance normal → firing → error;
// its upserts fire this release's triggers: a socket on a replica of this release gets both
// changes as upserts, and the row's episode moved by 2.
func TestFeedOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= feedMigration {
		t.Skip("the alert feed needs a previous release before migration 23")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			var phase atomic.Int64 // 0: value 0, 1: value 1, 2: failing
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case strings.HasSuffix(r.URL.Path, "/metadata"):
					_, _ = w.Write([]byte(`{"status":"success","data":{}}`))
					return
				case strings.HasSuffix(r.URL.Path, "/query_range"):
					_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[]}}`))
					return
				}
				p := phase.Load()
				if p == 2 {
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"status":"error","errorType":"internal","error":"down"}`))
					return
				}
				now := strconv.FormatInt(time.Now().Unix(), 10)
				_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[` + now + `,"` +
					strconv.FormatInt(p, 10) + `"]}]}}`))
			}))
			t.Cleanup(up.Close)
			db := storetest.NewDB(t, c)
			seed := func() (core.BootstrapSeed, error) {
				return core.BootstrapSeed{OrgSlug: "default", OrgName: "Default organisation",
					Binding: core.BindingSeed{Slug: "default", DatasourceURL: up.URL}}, nil
			}
			if _, err := store.Migrate(itestCtx(t), db.OwnerURL, store.MigrateOptions{Seed: seed}); err != nil {
				t.Fatalf("migrate: %v", err)
			}
			kek, _ := kekFile(t, t.TempDir(), "kek")
			extra := "kek:\n  provider: file\n  key_ref: file:" + kek + "\n"
			old := startOldWithDatasource(t, bin, db, up.URL, extra)
			rule := []byte(`{"spec":{"title":"feed","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],
				"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"30s","for":"0","severity":"SEV2"}}`)
			if code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", rule); code != 201 {
				t.Fatalf("old create rule = %d %s", code, b)
			}
			waitUntil(t, 90*time.Second, "the normal instance", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_instances WHERE state = 'normal'") == 1
			})
			ep0 := storetest.QueryInt(t, db.SuperURL, "SELECT episode FROM alert_instances")

			// This release's replica (a standby: the previous release holds the lease) and its socket.
			cfg, env := dbConfig(t, db, "datasource:\n  url: "+up.URL+"\n"+extra)
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
			go func() {
				s.done <- run(ctx, runEnv{Args: []string{"serve", "--api-only", "--config", cfg}, Environ: env, Stdout: s.stdout, Stderr: s.stderr,
					Listener: ln, Ready: s.ready})
			}()
			t.Cleanup(func() { cancel(); _ = ln.Close() })
			s.waitReady(t)
			defer s.stop(t)
			conn, err := feedtest.Dial("ws://"+s.addr+"/api/dash/v1/alerting/feed", "http://"+s.addr)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer func() { _ = conn.Close() }()
			if err := conn.Send([]byte(`{"type":"alerts.subscribe","id":"o","filter":{}}`)); err != nil {
				t.Fatal(err)
			}
			// The client's pings (at least one every 60 s, else close 1008).
			pingCtx, stopPing := context.WithCancel(context.Background())
			defer stopPing()
			go func() {
				tk := time.NewTicker(20 * time.Second)
				defer tk.Stop()
				for {
					select {
					case <-pingCtx.Done():
						return
					case <-tk.C:
						_ = conn.Send([]byte(`{"type":"ping"}`))
					}
				}
			}()
			var states []string
			read := func(until string) {
				t.Helper()
				end := time.Now().Add(2 * time.Minute)
				for !slices.Contains(states, until) {
					if time.Now().After(end) {
						t.Fatalf("no %s upsert within 2 min; got %v", until, states)
					}
					m, err := conn.Read(time.Until(end))
					if err != nil {
						t.Fatalf("read: %v (got %v)", err, states)
					}
					var f struct {
						Type   string `json:"type"`
						Upsert []struct {
							State string `json:"state"`
						} `json:"upsert"`
					}
					_ = json.Unmarshal(m, &f)
					for _, u := range f.Upsert {
						states = append(states, u.State)
					}
				}
			}
			phase.Store(1)
			read("firing")
			phase.Store(2)
			read("error")
			if ep := storetest.QueryInt(t, db.SuperURL, "SELECT episode FROM alert_instances"); ep != ep0+2 {
				t.Errorf("episode %d, want %d (two state changes by the previous release)", ep, ep0+2)
			}
		})
	}
}

// startOldWithDatasource starts the previous release's serve on db with the datasource URL and the
// extra config, and returns its address once /readyz answers 200.
func startOldWithDatasource(t *testing.T, bin string, db *storetest.TestDB, dsURL, extra string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	cfg, env := dbConfig(t, db, "datasource:\n  url: "+dsURL+"\nserver:\n  listen: "+addr+"\n  admin_listen: \"\"\n"+extra)
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, bin, "serve", "--api-only", "--config", cfg) //nolint:gosec // the test's own build of the previous release
	cmd.Env = slices.DeleteFunc(env, func(v string) bool { return v == deliveryOff || v == adminOff })
	var out lockedBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start the previous release: %v", err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Signal(os.Interrupt)
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(20 * time.Second):
		}
		cancel()
		if t.Failed() {
			t.Logf("previous release output:\n%s", out.String())
		}
	})
	c := http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(30 * time.Second)
	for {
		resp, err := c.Get("http://" + addr + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return addr
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the previous release is not ready after 30 s; output %q", out.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}
