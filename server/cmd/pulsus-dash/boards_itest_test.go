//go:build itest

package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/static/statictest"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

var requestSeq atomic.Int64

// do sends one request to s with X-Request-Id itest-<n> and returns the status, headers and body.
func do(t *testing.T, s *served, method, path string, body []byte, hdr ...string) (int, http.Header, []byte) {
	t.Helper()
	return doAt(t, s.addr, method, path, body, hdr...)
}

// doAt is do against a server at addr (host:port).
func doAt(t *testing.T, addr, method, path string, body []byte, hdr ...string) (int, http.Header, []byte) {
	t.Helper()
	var r io.Reader
	if body != nil {
		r = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, "http://"+addr+path, r)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("X-Request-Id", fmt.Sprintf("itest-%d", requestSeq.Add(1)))
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	c := http.Client{Timeout: 10 * time.Second}
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	resp.Header.Set("X-Request-Id", req.Header.Get("X-Request-Id"))
	return resp.StatusCode, resp.Header, b
}

func obj(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("body %q: %v", b, err)
	}
	return m
}

func specFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "api", "fixtures", "board-spec", name)) //nolint:gosec // fixture names are constants of the tests
	if err != nil {
		t.Fatal(err)
	}
	return bytes.TrimSpace(b)
}

func sameJSON(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return false
	}
	xa, _ := json.Marshal(x)
	ya, _ := json.Marshal(y)
	return bytes.Equal(xa, ya)
}

// raw is a member as canonical JSON has it: `<`, `>` and `&` as they are.
func raw(m map[string]any, key string) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	_ = e.Encode(m[key])
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}

func boardCounts(t *testing.T, db *storetest.TestDB) string {
	t.Helper()
	return fmt.Sprintf("versions %d audit %d",
		storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM board_versions"),
		storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_events"))
}

const boardsURL = "/api/dash/v1/boards"

// boardCRUD is the create, read, save, conflict and delete round trip of the boards API against a
// server at addr (plan #61 §5; plan #215: also run against the previous release). at, when not
// nil, runs after each numbered step, for the checks that need a database of this board only. It
// returns the board's uid and the request IDs of its writes.
func boardCRUD(t *testing.T, addr string, at func(step int, uid string)) (string, []string) {
	t.Helper()
	step := func(n int, uid string) {
		if at != nil {
			at(n, uid)
		}
	}
	minimal, full := specFixture(t, "v1-minimal.json"), specFixture(t, "v1-full.json")
	canonMinimal := []byte(`{"panels":[],"sections":[],"title":"New board"}`)
	var reqIDs []string

	// 1 create
	code, hdr, b := doAt(t, addr, "POST", boardsURL, []byte(`{"spec":`+string(minimal)+`}`))
	reqIDs = append(reqIDs, hdr.Get("X-Request-Id"))
	m := obj(t, b)
	uid, _ := m["uid"].(string)
	if code != 201 || hdr.Get("ETag") != `"1"` || !regexp.MustCompile(`^[0-9a-z]{14}$`).MatchString(uid) {
		t.Fatalf("1 create = %d ETag %q %s", code, hdr.Get("ETag"), b)
	}
	step(1, uid)
	path := boardsURL + "/" + uid
	// 2 get
	code, hdr, b = doAt(t, addr, "GET", path, nil)
	if m = obj(t, b); code != 200 || hdr.Get("ETag") != `"1"` || string(raw(m, "spec")) != string(canonMinimal) {
		t.Errorf("2 get = %d ETag %q %s", code, hdr.Get("ETag"), b)
	}
	// 3 save full
	code, hdr, b = doAt(t, addr, "PUT", path, []byte(`{"spec":`+string(full)+`}`), "If-Match", `"1"`)
	reqIDs = append(reqIDs, hdr.Get("X-Request-Id"))
	m = obj(t, b)
	board, _ := m["board"].(map[string]any)
	if code != 200 || m["changed"] != true || board["version"] != float64(2) || hdr.Get("ETag") != `"2"` || !sameJSON(t, raw(board, "spec"), full) {
		t.Errorf("3 save = %d ETag %q %s", code, hdr.Get("ETag"), b)
	}
	step(3, uid)
	// 4 same body: no-op
	code, hdr, b = doAt(t, addr, "PUT", path, []byte(`{"spec":`+string(full)+`}`), "If-Match", `"2"`)
	m = obj(t, b)
	board, _ = m["board"].(map[string]any)
	if code != 200 || m["changed"] != false || board["version"] != float64(2) || hdr.Get("ETag") != `"2"` {
		t.Errorf("4 unchanged save = %d ETag %q %s", code, hdr.Get("ETag"), b)
	}
	step(4, uid)
	// 5 stale If-Match
	code, _, b = doAt(t, addr, "PUT", path, []byte(`{"spec":`+string(minimal)+`}`), "If-Match", `"1"`)
	m = obj(t, b)
	e, _ := m["error"].(map[string]any)
	cur, _ := m["current"].(map[string]any)
	if code != 409 || e["code"] != "conflict" || cur["version"] != float64(2) || !sameJSON(t, raw(cur, "spec"), full) || !sameJSON(t, raw(m, "submitted"), minimal) {
		t.Errorf("5 conflict = %d %s", code, b)
	}
	step(5, uid)
	// 6 no If-Match
	if code, _, b = doAt(t, addr, "PUT", path, []byte(`{"spec":`+string(minimal)+`}`)); code != 428 {
		t.Errorf("6 = %d %s, want 428", code, b)
	}
	// 7 list (the caller's checks)
	step(7, uid)
	// 8 delete
	code, hdr, b = doAt(t, addr, "DELETE", path, nil, "If-Match", `"2"`)
	reqIDs = append(reqIDs, hdr.Get("X-Request-Id"))
	if code != 204 {
		t.Errorf("8 delete = %d %s", code, b)
	}
	if code, _, _ = doAt(t, addr, "GET", path, nil); code != 404 {
		t.Errorf("8 get after delete = %d, want 404", code)
	}
	step(8, uid)
	return uid, reqIDs
}

func TestBoardCRUD(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			counts := map[int]string{1: "versions 1 audit 1", 3: "versions 2 audit 2", 4: "versions 2 audit 2", 5: "versions 2 audit 2", 8: "versions 2 audit 3"}
			uid, reqIDs := boardCRUD(t, s.addr, func(step int, uid string) {
				if want, ok := counts[step]; ok {
					if got := boardCounts(t, db); got != want {
						t.Errorf("%d: %s, want %s", step, got, want)
					}
				}
				switch step {
				case 7:
					code, _, b := do(t, s, "GET", boardsURL, nil)
					items, _ := obj(t, b)["items"].([]any)
					if code != 200 || len(items) != 1 {
						t.Fatalf("7 list = %d %s", code, b)
					}
					it, _ := items[0].(map[string]any)
					if it["title"] != "Service overview" || string(raw(it, "updated_by")) != `{"kind":"local","name":"Local user"}` || string(raw(it, "tags")) != "[]" {
						t.Errorf("7 item = %v", it)
					}
				case 8:
					if _, _, b := do(t, s, "GET", boardsURL, nil); string(raw(obj(t, b), "items")) != "[]" {
						t.Errorf("8 list after delete = %s", b)
					}
				}
			})
			rows := storetest.QueryRows(t, db.SuperURL, "SELECT actor_kind, actor_id::text, resource_id, request_id, action FROM audit_events ORDER BY at, id")
			wantActions := []string{"board.create", "board.update", "board.delete"}
			if len(rows) != len(wantActions) {
				t.Fatalf("%d audit rows, want %d", len(rows), len(wantActions))
			}
			for i, r := range rows {
				want := []string{"local", core.LocalPrincipalID.String(), uid, reqIDs[i], wantActions[i]}
				if strings.Join(r, " ") != strings.Join(want, " ") {
					t.Errorf("audit row %d = %v, want %v", i, r, want)
				}
			}
			s.stop(t)
		})
	}
}

// TestBoardFindParams: q and tag of GET /boards over HTTP (T24-021).
func TestBoardFindParams(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			if code, _, b := do(t, s, "POST", boardsURL, []byte(`{"spec":{"title":"Checkout","panels":[],"sections":[]}}`)); code != 201 {
				t.Fatalf("create = %d %s", code, b)
			}
			if code, _, b := do(t, s, "POST", boardsURL, []byte(`{"spec":{"title":"Other","panels":[],"sections":[]}}`)); code != 201 {
				t.Fatalf("create = %d %s", code, b)
			}
			code, _, b := do(t, s, "GET", boardsURL+"?q=check", nil)
			m := obj(t, b)
			items, _ := m["items"].([]any)
			if code != 200 || len(items) != 1 || string(raw(m, "applied")) != `{"q":"check"}` || m["tagsStale"] != float64(0) {
				t.Errorf("?q=check = %d %s, want 200, 1 item, applied {\"q\":\"check\"}", code, b)
			}
			fieldKey := func(b []byte) string {
				e, _ := obj(t, b)["error"].(map[string]any)
				fs, _ := e["fields"].([]any)
				if len(fs) != 1 {
					return ""
				}
				f, _ := fs[0].(map[string]any)
				k, _ := f["message_key"].(string)
				return k
			}
			if code, _, b := do(t, s, "GET", boardsURL+"?q="+strings.Repeat("a", 101), nil); code != 400 || fieldKey(b) != "boards.q.invalid" {
				t.Errorf("101-character q = %d %s, want 400 boards.q.invalid", code, b)
			}
			if code, _, b := do(t, s, "GET", boardsURL+"?tag=Bad%20Tag", nil); code != 400 || fieldKey(b) != "boards.tag.invalid" {
				t.Errorf("tag=Bad Tag = %d %s, want 400 boards.tag.invalid", code, b)
			}
			s.stop(t)
		})
	}
}

func TestBoardInvalidWritesNothing(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			code, _, b := do(t, s, "POST", boardsURL, []byte(`{"spec":{"title":"","panels":[],"sections":[]}}`))
			e, _ := obj(t, b)["error"].(map[string]any)
			fields, _ := e["fields"].([]any)
			if code != 400 || len(fields) == 0 || !sameJSON(t, raw(map[string]any{"f": fields[0]}, "f"), []byte(`{"pointer":"/title","message_key":"board.title.required"}`)) {
				t.Errorf("invalid create = %d %s", code, b)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM boards"); n != 0 {
				t.Errorf("%d boards, want 0", n)
			}
			if n := storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM audit_events"); n != 0 {
				t.Errorf("%d audit rows, want 0", n)
			}

			// Review r1 #1: envelope problems are refused before dispatch, for create and update.
			minimal := string(specFixture(t, "v1-minimal.json"))
			full := string(specFixture(t, "v1-full.json"))
			code, _, b = do(t, s, "POST", boardsURL, []byte(`{"spec":`+minimal+`}`))
			if code != 201 {
				t.Fatalf("create = %d %s", code, b)
			}
			path := boardsURL + "/" + obj(t, b)["uid"].(string)
			counts := func() string {
				return fmt.Sprintf("boards %d %s", storetest.QueryInt(t, db.SuperURL, "SELECT count(*) FROM boards"), boardCounts(t, db))
			}
			before := counts()
			if before != "boards 1 versions 1 audit 1" {
				t.Fatalf("after create: %s", before)
			}
			for _, tc := range []struct {
				name, method, path, body string
				status                   int
			}{
				{"create unknown key", "POST", boardsURL, `{"spec":` + full + `,"extra":true}`, 400},
				{"create wrong case", "POST", boardsURL, `{"Spec":` + full + `}`, 400},
				{"create duplicate spec", "POST", boardsURL, `{"spec":` + minimal + `,"spec":` + full + `}`, 400},
				{"create trailing value", "POST", boardsURL, `{"spec":` + full + `}{"spec":` + full + `}`, 400},
				{"create oversized trailer", "POST", boardsURL, `{"spec":` + full + `}` + strings.Repeat(" ", 2<<20), 413},
				{"update unknown key", "PUT", path, `{"spec":` + full + `,"msg":"x"}`, 400},
				{"update duplicate spec", "PUT", path, `{"spec":` + minimal + `,"spec":` + full + `}`, 400},
				{"update trailing data", "PUT", path, `{"spec":` + full + `} trailing`, 400},
				{"update oversized trailer", "PUT", path, `{"spec":` + full + `}` + strings.Repeat(" ", 2<<20), 413},
			} {
				code, _, b := do(t, s, tc.method, tc.path, []byte(tc.body), "If-Match", `"1"`)
				e, _ := obj(t, b)["error"].(map[string]any)
				if code != tc.status || e["code"] != "invalid" {
					t.Errorf("%s = %d %s, want %d invalid", tc.name, code, b, tc.status)
				}
				if got := counts(); got != before {
					t.Errorf("%s wrote rows: %s, want %s", tc.name, got, before)
				}
			}
			if code, hdr, b := do(t, s, "GET", path, nil); code != 200 || hdr.Get("ETag") != `"1"` {
				t.Errorf("board after refused writes = %d ETag %q %s, want unchanged at \"1\"", code, hdr.Get("ETag"), b)
			}
			s.stop(t)
		})
	}
}

func refUIDs(t *testing.T, b []byte) string {
	t.Helper()
	items, _ := obj(t, b)["items"].([]any)
	var out []string
	for _, it := range items {
		out = append(out, it.(map[string]any)["uid"].(string))
	}
	return strings.Join(out, ",")
}

func TestBoardPrefs(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			_, cfg, env := migratedDB(t, c, "")
			s := startServe(t, cfg, env)
			s.waitReady(t)
			uids := map[string]string{}
			for _, name := range []string{"A", "B", "C"} {
				code, _, b := do(t, s, "POST", boardsURL, []byte(`{"spec":{"title":"`+name+`","panels":[],"sections":[]}}`))
				if code != 201 {
					t.Fatalf("create %s = %d %s", name, code, b)
				}
				uids[name] = obj(t, b)["uid"].(string)
			}
			const starred, recent = "/api/dash/v1/me/starred-boards", "/api/dash/v1/me/recent-boards"
			for range 2 {
				if code, _, b := do(t, s, "PUT", starred+"/"+uids["A"], nil); code != 204 {
					t.Errorf("star A = %d %s", code, b)
				}
			}
			if _, _, b := do(t, s, "GET", starred, nil); refUIDs(t, b) != uids["A"] {
				t.Errorf("starred = %s, want [A]", b)
			}
			if code, _, _ := do(t, s, "DELETE", starred+"/"+uids["A"], nil); code != 204 {
				t.Errorf("unstar A = %d", code)
			}
			if _, _, b := do(t, s, "GET", starred, nil); refUIDs(t, b) != "" {
				t.Errorf("starred after unstar = %s, want []", b)
			}
			if code, _, _ := do(t, s, "PUT", starred+"/zzz", nil); code != 404 {
				t.Errorf("star zzz = %d, want 404", code)
			}
			for _, name := range []string{"A", "B", "C"} {
				if code, _, b := do(t, s, "PUT", recent+"/"+uids[name], nil); code != 204 {
					t.Errorf("view %s = %d %s", name, code, b)
				}
			}
			list := func(name ...string) string {
				var out []string
				for _, n := range name {
					out = append(out, uids[n])
				}
				return strings.Join(out, ",")
			}
			if _, _, b := do(t, s, "GET", recent, nil); refUIDs(t, b) != list("C", "B", "A") {
				t.Errorf("recent = %s, want [C B A]", b)
			}
			if _, _, b := do(t, s, "GET", recent+"?limit=2", nil); refUIDs(t, b) != list("C", "B") {
				t.Errorf("recent?limit=2 = %s, want [C B]", b)
			}
			// Plan #61 Part C §3.9: in-window navigation times of one client order Recent, whatever
			// the commit order (D-RECENT-window; clamped views order by transaction start, best effort).
			now := time.Now()
			for _, v := range []struct {
				name string
				at   time.Time
			}{{"B", now.Add(2 * time.Second)}, {"A", now.Add(time.Second)}} {
				if code, _, b := do(t, s, "PUT", fmt.Sprintf("%s/%s?at=%d", recent, uids[v.name], v.at.UnixMilli()), nil); code != 204 {
					t.Errorf("view %s at %v = %d %s", v.name, v.at, code, b)
				}
			}
			if _, _, b := do(t, s, "GET", recent, nil); refUIDs(t, b) != list("B", "A", "C") {
				t.Errorf("recent after B(now+2s), A(now+1s) = %s, want [B A C]", b)
			}
			if code, _, _ := do(t, s, "DELETE", boardsURL+"/"+uids["B"], nil, "If-Match", `"1"`); code != 204 {
				t.Errorf("delete B = %d", code)
			}
			if _, _, b := do(t, s, "GET", recent, nil); refUIDs(t, b) != list("A", "C") {
				t.Errorf("recent after deleting B = %s, want [A C]", b)
			}
			do(t, s, "PUT", starred+"/"+uids["A"], nil)
			if code, _, _ := do(t, s, "DELETE", boardsURL+"/"+uids["A"], nil, "If-Match", `"1"`); code != 204 {
				t.Errorf("delete A = %d", code)
			}
			if _, _, b := do(t, s, "GET", starred, nil); refUIDs(t, b) != "" {
				t.Errorf("starred after deleting A = %s, want []", b)
			}

			// T24-021: starred stops at 200 and recent at limit, each with truncated and applied {}.
			var many []string
			for i := range 201 {
				code, _, b := do(t, s, "POST", boardsURL, []byte(fmt.Sprintf(`{"spec":{"title":"S%03d","panels":[],"sections":[]}}`, i)))
				if code != 201 {
					t.Fatalf("create S%03d = %d %s", i, code, b)
				}
				many = append(many, obj(t, b)["uid"].(string))
				if code, _, b := do(t, s, "PUT", starred+"/"+many[i], nil); code != 204 {
					t.Fatalf("star S%03d = %d %s", i, code, b)
				}
			}
			refList := func(path string) (int, bool, string) {
				t.Helper()
				_, _, b := do(t, s, "GET", path, nil)
				m := obj(t, b)
				items, _ := m["items"].([]any)
				tr, _ := m["truncated"].(bool)
				return len(items), tr, string(raw(m, "applied"))
			}
			if n, tr, applied := refList(starred); n != 200 || !tr || applied != "{}" {
				t.Errorf("201 starred: %d items, truncated %v, applied %s; want 200, true, {}", n, tr, applied)
			}
			if code, _, _ := do(t, s, "DELETE", starred+"/"+many[0], nil); code != 204 {
				t.Errorf("unstar = %d", code)
			}
			if n, tr, _ := refList(starred); n != 200 || tr {
				t.Errorf("200 starred: %d items, truncated %v; want 200, false", n, tr)
			}
			for i := range 51 {
				if code, _, b := do(t, s, "PUT", recent+"/"+many[i], nil); code != 204 {
					t.Fatalf("view S%03d = %d %s", i, code, b)
				}
			}
			if n, tr, applied := refList(recent + "?limit=50"); n != 50 || !tr || applied != "{}" {
				t.Errorf("recent?limit=50 after 51 views: %d items, truncated %v, applied %s; want 50, true, {}", n, tr, applied)
			}
			s.stop(t)
		})
	}
}

// startServeHooked runs serve with the audit maintenance hooks set.
func startServeHooked(t *testing.T, cfg string, env []string, every time.Duration, ran func(error)) *served {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	s := &served{cancel: cancel, ready: make(chan string, 1), done: make(chan int, 1), stdout: &lockedBuffer{}, stderr: &lockedBuffer{}}
	go func() {
		s.done <- run(ctx, runEnv{Args: []string{"serve", "--config", cfg}, Environ: env, Stdout: s.stdout, Stderr: s.stderr,
			Listener: ln, Ready: s.ready, Assets: statictest.Default(), AssetKeys: []ed25519.PublicKey{statictest.Public(statictest.Key())},
			AuditEvery: every, AuditRetry: every, AuditRan: ran})
	}()
	t.Cleanup(func() {
		cancel()
		_ = ln.Close()
	})
	return s
}

func TestServeMaintainsAuditPartitions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			leaf3, _, _ := storetest.Leaf(3)
			storetest.Exec(t, db.SuperURL, "DROP TABLE public."+leaf3)
			old := storetest.CreateLeaf(t, db.OwnerURL, -15)
			ran := make(chan error, 16)
			s := startServeHooked(t, cfg, env, 0, func(err error) { ran <- err })
			s.waitReady(t)
			select {
			case err := <-ran:
				if err != nil {
					t.Fatalf("run 1: %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("no maintenance run within 5 s")
			}
			if v := storetest.QueryString(t, db.SuperURL, "SELECT to_regclass('public."+leaf3+"')::text"); v == "" {
				t.Errorf("the +3 leaf was not created")
			}
			if v := storetest.QueryString(t, db.SuperURL, "SELECT to_regclass('public."+old+"')::text"); v != "" {
				t.Errorf("the 15-month leaf was not dropped")
			}
			found := false
			for _, line := range strings.Split(s.stderr.String(), "\n") {
				if strings.Contains(line, `"msg":"audit partitions"`) && strings.Contains(line, `"created":1`) && strings.Contains(line, `"dropped":1`) {
					found = true
				}
			}
			if !found {
				t.Errorf("no audit partitions record with created 1 and dropped 1; stderr %q", s.stderr.String())
			}
			s.stop(t)
		})
	}
}

func TestServeReadyzAuditPartitions(t *testing.T) {
	for _, c := range storetest.Clusters(t) {
		t.Run(c.Name, func(t *testing.T) {
			db, cfg, env := migratedDB(t, c, "")
			ran, proceed, done := make(chan error), make(chan struct{}), make(chan struct{})
			s := startServeHooked(t, cfg, env, 100*time.Millisecond, func(err error) {
				select {
				case ran <- err:
				case <-done:
					return
				}
				select {
				case <-proceed:
				case <-done:
				}
			})
			var once sync.Once
			finish := func() { once.Do(func() { close(done) }) }
			defer finish()
			s.waitReady(t)
			leaf2, _, _ := storetest.Leaf(2)
			step := func(n int, wantErr bool, status int, state string) {
				t.Helper()
				select {
				case err := <-ran:
					if (err != nil) != wantErr {
						t.Fatalf("run %d: err %v, want error %v", n, err, wantErr)
					}
				case <-time.After(5 * time.Second):
					t.Fatalf("run %d did not happen within 5 s", n)
				}
				deadline := time.Now().Add(5 * time.Second)
				for {
					code, m := s.get(t, "/readyz")
					c, _ := m["checks"].(map[string]any)
					if code == status && c["audit_partitions"] == state {
						return
					}
					if time.Now().After(deadline) {
						t.Fatalf("run %d: /readyz %d %v, want %d audit_partitions=%s", n, code, m, status, state)
					}
					time.Sleep(20 * time.Millisecond)
				}
			}
			step(1, false, 200, "ok")
			storetest.Exec(t, db.SuperURL, "DROP TABLE public."+leaf2)
			storetest.Exec(t, db.SuperURL, "CREATE TABLE public."+leaf2+" (i int)")
			proceed <- struct{}{}
			step(2, true, 200, "low")
			proceed <- struct{}{}
			step(3, true, 200, "low")
			proceed <- struct{}{}
			step(4, true, 503, "error")
			storetest.Exec(t, db.SuperURL, "DROP TABLE public."+leaf2)
			proceed <- struct{}{}
			step(5, false, 200, "ok")
			finish()
			s.stop(t)
		})
	}
}
