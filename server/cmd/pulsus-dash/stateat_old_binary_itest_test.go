//go:build itest

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// replayMigration is the schema version that added the state-at history (#666).
const replayMigration = 30

// cloneDB copies db (no session may be connected to it) into a new database of the same roles,
// dropped at the test's end.
func cloneDB(t *testing.T, db *storetest.TestDB, suffix string) *storetest.TestDB {
	t.Helper()
	name := db.Name + suffix
	storetest.Exec(t, db.SuperURL, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", db.Name)
	storetest.Exec(t, db.SuperURL, "CREATE DATABASE "+name+" TEMPLATE "+db.Name+" OWNER pulsus_owner")
	t.Cleanup(func() { storetest.Exec(t, db.SuperURL, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)") })
	with := func(s string) string {
		u, err := url.Parse(s)
		if err != nil {
			t.Fatal(err)
		}
		u.Path = "/" + name
		return u.String()
	}
	return &storetest.TestDB{Name: name, SuperURL: with(db.SuperURL), OwnerURL: with(db.OwnerURL), AppURL: with(db.AppURL), MaintURL: with(db.MaintURL)}
}

// itest:state-at-old-binary (TestStateAtOldBinary, T11-015, #666 r1 #3): on schema 30, (a) the
// previous release leads (its /readyz 200) and fires three instances; this release takes over and
// writes one rule carry per live instance (their rows have no history_version), then a rule-edit
// carry each; its state-at answers 422 beforeCoverage (its coverage starts now). (b) The previous
// release serves again: its rule history and instance list read byte-equal to a control database
// with the same ticks and no carries.
func TestStateAtOldBinary(t *testing.T) {
	bin := oldBinary(t)
	if oldSchema(t) >= replayMigration {
		t.Skip("the state-at history needs a previous release before migration 30")
	}
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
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
				now := strconv.FormatInt(time.Now().Unix(), 10)
				var res []string
				for _, j := range []string{"a", "b", "c"} {
					res = append(res, `{"metric":{"job":"`+j+`"},"value":[`+now+`,"1"]}`)
				}
				_, _ = w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[` + strings.Join(res, ",") + `]}}`))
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

			// (a) The previous release leads and fires three instances.
			old, stopOld := startOldDatasourceStoppable(t, bin, db, up.URL, extra)
			spec := `{"title":"replay","ownerTeam":"sre","kind":"threshold","queries":[{"ref":"A","lang":"promql","text":"up"}],` +
				`"condition":{"type":"threshold","ref":"A","op":"above","value":0.5},"interval":"10s","for":"0","severity":"SEV2"}`
			code, _, b := doAt(t, old, "POST", "/api/dash/v1/alerting/rules", []byte(`{"spec":`+spec+`}`))
			if code != 201 {
				t.Fatalf("the previous release's rule create: %d %s", code, b)
			}
			var rule struct {
				UID string `json:"uid"`
			}
			if err := json.Unmarshal(b, &rule); err != nil {
				t.Fatal(err)
			}
			waitUntil(t, 90*time.Second, "three firing instances", func() bool {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_instances WHERE state = 'firing'") == 3
			})
			stopOld()
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_transitions WHERE state_since IS NOT NULL"); n != 0 {
				t.Errorf("%d of the previous release's transitions with a state_since, want none", n)
			}

			// This release takes over: one rule carry per live instance, then the edit's.
			cfg, env := dbConfig(t, db, "datasource:\n  url: "+up.URL+"\n"+extra)
			s := startServeArgs(t, env, false, "serve", "--api-only", "--config", cfg)
			s.waitReady(t)
			carries := func(version int) int64 {
				return storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_transition_carries WHERE reason = 'rule' AND rule_version = $1", version)
			}
			waitUntil(t, 90*time.Second, "a rule carry per instance", func() bool { return carries(1) == 3 })
			code, hdr, b := doAt(t, s.addr, "GET", "/api/dash/v1/alerting/rules/"+rule.UID, nil)
			if code != 200 {
				t.Fatalf("rule read: %d %s", code, b)
			}
			edited := strings.Replace(spec, `"SEV2"`, `"SEV1"`, 1)
			if code, _, b := doAt(t, s.addr, "PUT", "/api/dash/v1/alerting/rules/"+rule.UID, []byte(`{"spec":`+edited+`}`), "If-Match", hdr.Get("ETag")); code != 200 {
				t.Fatalf("rule edit: %d %s", code, b)
			}
			waitUntil(t, 90*time.Second, "a rule-edit carry per instance", func() bool { return carries(2) == 3 })
			if n := carries(1); n != 3 {
				t.Errorf("%d rule carries of version 1, want one per instance", n)
			}
			code, _, b = doAt(t, s.addr, "GET", "/api/dash/v1/alerting/state-at?t="+strconv.FormatInt(time.Now().UnixMilli(), 10), nil)
			if code != 422 || !strings.Contains(string(b), `"beforeCoverage"`) || !strings.Contains(string(b), "alerts.stateAt.incomplete") {
				t.Errorf("state-at now: %d %s, want 422 incomplete beforeCoverage", code, b)
			}
			s.stop(t)

			// (b) No leader evaluates while the previous release reads (the lease is held), so the
			// database and its control (a copy without the carries) hold the same ticks.
			storetest.Exec(t, db.SuperURL, `UPDATE job_leases SET holder = gen_random_uuid(), fencing = fencing + 1, acquired_at = now(), renewed_at = now(),
				expires_at = now() + interval '1 hour' WHERE job_key = 'alerting/leader'`)
			ctl := cloneDB(t, db, "_ctl")
			storetest.Exec(t, ctl.SuperURL, "DELETE FROM alert_transition_carries")
			window := "?from=" + strconv.FormatInt(time.Now().Add(-time.Hour).UnixMilli(), 10) + "&to=" + strconv.FormatInt(time.Now().UnixMilli(), 10) + "&limit=1000"
			read := func(d *storetest.TestDB) [][]byte {
				addr, stop := startOldDatasourceStoppable(t, bin, d, up.URL, extra)
				defer stop()
				var out [][]byte
				for _, p := range []string{"/api/dash/v1/alerting/rules/" + rule.UID + "/history" + window,
					"/api/dash/v1/alerting/instances?state=" + strings.Join(core.InstanceStates, ",")} {
					code, _, b := doAt(t, addr, "GET", p, nil)
					if code != 200 {
						t.Fatalf("the previous release's %s: %d %s", p, code, b)
					}
					out = append(out, b)
				}
				return out
			}
			got, want := read(db), read(ctl)
			for i := range got {
				if !bytes.Equal(got[i], want[i]) {
					t.Errorf("read %d differs from the control's:\n%s\n%s", i, got[i], want[i])
				}
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM alert_transition_carries"); n != 6 {
				t.Errorf("%d carries, want 6 (the previous release writes and deletes none)", n)
			}
		})
	}
}

// startOldDatasourceStoppable starts the previous release's serve on db with the datasource URL and
// the extra config, and returns its address once /readyz answers 200 and a stop function (also run
// at the test's end).
func startOldDatasourceStoppable(t *testing.T, bin string, db *storetest.TestDB, dsURL, extra string) (string, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatal(err)
	}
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
	var stopped atomic.Bool
	stop := func() {
		if stopped.Swap(true) {
			return
		}
		_ = cmd.Process.Signal(os.Interrupt)
		done := make(chan struct{})
		go func() { _ = cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(20 * time.Second):
			cancel()
			<-done
		}
		cancel()
		if t.Failed() {
			t.Logf("previous release output:\n%s", out.String())
		}
	}
	t.Cleanup(stop)
	c := http.Client{Timeout: 2 * time.Second}
	deadline := time.Now().Add(30 * time.Second)
	for {
		resp, err := c.Get("http://" + addr + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return addr, stop
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("the previous release is not ready after 30 s; output %q", out.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
}
