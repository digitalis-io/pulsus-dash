package gateway

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

// itest:trace-guards (T06-031): what keeps a server with several users up while large traces are read. A real server and real
// connections; only the times are shorter.

// guarded is a gateway of tenants a, b and c, each a binding of its own with source as its data source.
func guarded(t *testing.T, source http.HandlerFunc, o pulsusdb.Options, times traceTimes, who func(*http.Request) (core.Principal, core.Actor)) (http.Handler, *syncBuffer) {
	t.Helper()
	up := httptest.NewServer(source)
	t.Cleanup(func() { up.CloseClientConnections(); up.Close() })
	view := core.BootstrapView{Org: core.Org{ID: pdbOrg, Slug: "default", Name: "Default organisation"}}
	for _, slug := range []string{"a", "b", "c"} {
		view.Bindings = append(view.Bindings, core.TenantBinding{OrgID: pdbOrg, ID: uuid.New(), Slug: slug, DatasourceURL: up.URL, ScopeOrgID: "org-" + slug, Kind: "pulsusdb"})
	}
	logs := &syncBuffer{}
	logger := slog.New(slog.NewJSONHandler(logs, nil))
	o.Logger = logger
	return New(Deps{Logger: logger, Probe: &fakeProbe{version: 1}, SchemaLatest: 1, Bootstrap: func(context.Context) (core.BootstrapView, error) { return view, nil },
		PulsusDB: pulsusdb.New(o), traces: times, Identify: who}), logs
}

func traceOf(h http.Handler, tenant string) *httptest.ResponseRecorder {
	return do(h, "GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant="+tenant)
}

func reasonOf(rec *httptest.ResponseRecorder) string {
	var e errEnvelope
	_ = json.Unmarshal(rec.Body.Bytes(), &e)
	s, _ := e.Error.Hint["reason"].(string)
	return s
}

// batch writes a trace of steps with textBytes each; before the end it waits for hold, if there is one.
func batch(w io.Writer, steps, textBytes int, hold <-chan struct{}) {
	n := 0
	tr := tracegen.Batches(tracegen.ID("wide"), steps, textBytes)
	_ = tracegen.WriteOTLP(w, tracegen.Trace{ID: tr.ID, Spans: func(yield func(*tracegen.Span) bool) {
		for sp := range tr.Spans {
			if n++; n == steps && hold != nil {
				<-hold
			}
			if !yield(sp) {
				return
			}
		}
	}})
}

func jsonOf(w http.ResponseWriter) http.ResponseWriter {
	w.Header().Set("Content-Type", "application/json")
	return w
}

// A browser that stops reading holds its place for as long as a line may take, and no longer.
func TestTraceGuardReader(t *testing.T) {
	h, logs := guarded(t, func(w http.ResponseWriter, _ *http.Request) { batch(jsonOf(w), 25_000, 800, nil) }, pulsusdb.Options{},
		traceTimes{line: 700 * time.Millisecond}, nil)
	srv := httptest.NewServer(h)
	defer srv.Close()
	addr := strings.TrimPrefix(srv.URL, "http://")
	for range 2 {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Close() }()
		_ = c.(*net.TCPConn).SetReadBuffer(4096)
		_, _ = fmt.Fprintf(c, "GET /api/dash/v1/traces/trace/%s?tenant=a HTTP/1.1\r\nHost: x\r\n\r\n", tracegen.ID("wide"))
		if l, err := bufio.NewReaderSize(c, 64).ReadString('\n'); err != nil || !strings.Contains(l, "200") { // and reads no more
			t.Fatalf("%q %v", l, err)
		}
	}
	start := time.Now()
	resp, err := http.Get(srv.URL + "/api/dash/v1/traces/trace/" + tracegen.ID("wide") + "?tenant=a") //nolint:noctx // a test
	if err != nil {
		t.Fatal(err)
	}
	o := readLines(t, resp.Body)
	_ = resp.Body.Close()
	if !o.whole() || o.Spans != 25_000 {
		t.Errorf("the third: %v", o.kinds)
	}
	if took := time.Since(start); took < 300*time.Millisecond {
		t.Errorf("the third had a large place at once, after %v: the first two held none", took)
	}
	for range 100 {
		if strings.Count(logs.String(), "trace_reader_stopped") == 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if n := strings.Count(logs.String(), "trace_reader_stopped"); n != 2 || strings.Contains(logs.String(), tracegen.ID("wide")) {
		t.Errorf("%d readers were cut off: %.500s", n, logs.String())
	}
	// The connection that was read to its end can be used again, and its deadline isn't that of the next request.
	time.Sleep(800 * time.Millisecond)
	resp, err = http.Get(srv.URL + "/api/dash/v1/version") //nolint:noctx // a test
	if err != nil || resp.StatusCode != 200 {
		t.Errorf("the same connection later: %v", err)
	}
	_ = resp.Body.Close()
}

// Eight traces that keep just under 8 MB and eight that keep more, at once: two large ones are read, four wait, two are refused
// at once, and all others are answered. What is held stays within what the server has set aside.
func TestTraceGuardMemory(t *testing.T) {
	small, large := make(chan struct{}), make(chan struct{})
	h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Scope-OrgID") == "org-a" {
			batch(jsonOf(w), 7_000, 800, small)
		} else {
			batch(jsonOf(w), 60_000, 1100, large)
		}
	}, pulsusdb.Options{}, traceTimes{}, nil)
	var m runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&m)
	before, most := m.HeapAlloc, uint64(0)
	watch := func() {
		runtime.GC()
		runtime.ReadMemStats(&m)
		most = max(most, m.HeapAlloc-min(before, m.HeapAlloc))
	}
	type answer struct {
		tenant string
		rec    *httptest.ResponseRecorder
		after  time.Duration
	}
	answers := make(chan answer, 16)
	start := time.Now()
	for i := range 16 {
		tenant := "a"
		if i >= 8 {
			tenant = "b"
		}
		go func() {
			rec := &httptest.ResponseRecorder{Body: nil, HeaderMap: http.Header{}, Code: 200}
			keep := traceTo(h, tenant, rec)
			answers <- answer{tenant, keep, time.Since(start)}
		}()
	}
	for range 2 {
		var a answer
		for a.rec == nil {
			select {
			case a = <-answers:
			case <-time.After(50 * time.Millisecond):
				watch()
			}
		}
		if a.tenant != "b" || a.rec.Code != 429 || a.after > 8*time.Second {
			t.Fatalf("tenant %s: %d after %v, want two large ones refused at once", a.tenant, a.rec.Code, a.after)
		}
	}
	for range 10 { // the two that have a place read on
		watch()
		time.Sleep(50 * time.Millisecond)
	}
	select {
	case a := <-answers:
		t.Fatalf("a third answer: tenant %s, %d", a.tenant, a.rec.Code)
	default:
	}
	close(small)
	close(large)
	ok := map[string]int{}
	for n := 0; n < 14; {
		select {
		case a := <-answers:
			n++
			if a.rec.Code == 200 {
				ok[a.tenant]++
			} else {
				t.Errorf("tenant %s: %d %s", a.tenant, a.rec.Code, reasonOf(a.rec))
			}
		case <-time.After(20 * time.Millisecond):
			watch()
		}
	}
	t.Logf("at most %d bytes held", most)
	if ok["a"] != 8 || ok["b"] != 6 || most > 320_000_000 {
		t.Errorf("answered %v, at most %d bytes held", ok, most)
	}
}

// traceTo asks for a trace and keeps the answer's status and, of an error, its body.
func traceTo(h http.Handler, tenant string, rec *httptest.ResponseRecorder) *httptest.ResponseRecorder {
	w := &dropped{ResponseRecorder: rec}
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant="+tenant, nil))
	return rec
}

// dropped is a reader that keeps nothing.
type dropped struct {
	*httptest.ResponseRecorder
	each func(n int) // before each write
}

func (d *dropped) Write(b []byte) (int, error) {
	if d.each != nil {
		d.each(len(b))
	}
	return len(b), nil
}

// Traces that hang keep a tenant's boards from nothing, nor another tenant's traces.
func TestTraceGuardTenant(t *testing.T) {
	for _, c := range []struct{ calls, traces int }{{16, 8}, {8, 4}, {1, 1}} {
		var hanging atomic.Int32
		free := make(chan struct{})
		h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) {
			if !strings.Contains(r.URL.Path, "/trace/") {
				writeJSONBody(w, `{"scopes":[]}`)
				return
			}
			if r.Header.Get("X-Scope-OrgID") == "org-b" {
				batch(jsonOf(w), 10, 0, nil)
				return
			}
			hanging.Add(1)
			defer hanging.Add(-1)
			select {
			case <-r.Context().Done():
			case <-free:
			}
		}, pulsusdb.Options{TenantConcurrency: c.calls}, traceTimes{wait: 200 * time.Millisecond}, nil)
		ctx, cancel := context.WithCancel(context.Background())
		var wg sync.WaitGroup
		for range c.traces {
			wg.Go(func() {
				h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant=a", nil).WithContext(ctx))
			})
		}
		for i := 0; int(hanging.Load()) < c.traces; i++ {
			if i > 500 {
				t.Fatalf("%d calls: %d hang", c.calls, hanging.Load())
			}
			time.Sleep(10 * time.Millisecond)
		}
		start := time.Now()
		if rec := traceOf(h, "a"); rec.Code != 429 || reasonOf(rec) != "read_places" || rec.Header().Get("Retry-After") == "" || time.Since(start) < 150*time.Millisecond {
			t.Errorf("%d calls: one more is %d %s after %v", c.calls, rec.Code, rec.Body.String(), time.Since(start))
		}
		for range 5 {
			if rec := do(h, "GET", "/api/dash/v1/traces/tags?tenant=a"); c.calls > 1 && rec.Code != 200 {
				t.Errorf("%d calls: another read of the tenant: %d", c.calls, rec.Code)
			}
		}
		if rec := traceOf(h, "b"); rec.Code != 200 {
			t.Errorf("%d calls: another tenant's trace: %d", c.calls, rec.Code)
		}
		cancel() // the browsers go away
		wg.Wait()
		for i := 0; hanging.Load() > 0; i++ {
			if i > 500 {
				t.Fatal("the calls at the source go on")
			}
			time.Sleep(10 * time.Millisecond)
		}
		close(free)
		if rec := traceOf(h, "a"); rec.Code != 502 { // a place is free: the source was asked, and answers nothing now
			t.Errorf("%d calls: afterwards %d", c.calls, rec.Code)
		}
	}
}

// Programs with access tokens together have half of a tenant's places for traces.
func TestTraceGuardTokens(t *testing.T) {
	began := make(chan struct{}, 10)
	h, _ := guarded(t, func(_ http.ResponseWriter, r *http.Request) { began <- struct{}{}; <-r.Context().Done() }, pulsusdb.Options{TenantConcurrency: 4},
		traceTimes{wait: 100 * time.Millisecond}, func(r *http.Request) (core.Principal, core.Actor) {
			a := core.Actor{}
			if r.Header.Get("X-Program") != "" {
				a.Token = uuid.New()
			}
			return core.LocalPrincipal, a
		})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ask := func(program bool, c context.Context) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant=a", nil).WithContext(c)
		if program {
			req.Header.Set("X-Program", "1")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	go ask(true, ctx)
	waitFor(t, began, "a program")
	if rec := ask(true, ctx); rec.Code != 429 || reasonOf(rec) != "read_places" {
		t.Errorf("a second program: %d", rec.Code)
	}
	go ask(false, ctx)
	waitFor(t, began, "a person beside it")
}

// Whatever ends an answer early gives its place back: a browser that goes away while it is written to, and a fault of our own.
func TestTraceGuardEnds(t *testing.T) {
	h, logs := guarded(t, func(w http.ResponseWriter, _ *http.Request) { batch(jsonOf(w), 9_000, 1000, nil) }, pulsusdb.Options{TenantConcurrency: 1},
		traceTimes{wait: 100 * time.Millisecond, waitLarge: 100 * time.Millisecond}, nil)
	ask := func(ctx context.Context, each func(int)) (ended any) {
		defer func() { ended = recover() }()
		h.ServeHTTP(&dropped{httptest.NewRecorder(), each}, httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant=a", nil).WithContext(ctx))
		return nil
	}
	for range 3 {
		ctx, cancel := context.WithCancel(context.Background())
		after := 0
		if p := ask(ctx, func(int) { after++; cancel() }); p != nil || after > 3 {
			t.Errorf("gone: %v, written to %d times", p, after)
		}
		cancel()
		if p := ask(context.Background(), func(int) { panic("a fault") }); p != http.ErrAbortHandler {
			t.Errorf("a panic ends the answer with %v", p)
		}
	}
	if !strings.Contains(logs.String(), `"msg":"panic"`) {
		t.Error("the panic isn't in the log")
	}
	if rec := traceOf(h, "a"); rec.Code != 200 || !readLines(t, rec.Body).whole() {
		t.Errorf("afterwards: %d", rec.Code)
	}
}

// When the time for the whole request is over while lines are written, the last one says so, and there is no end.
func TestTraceGuardDeadline(t *testing.T) {
	h, _ := guarded(t, func(w http.ResponseWriter, _ *http.Request) { batch(jsonOf(w), 9_000, 1000, nil) }, pulsusdb.Options{TenantConcurrency: 1},
		traceTimes{all: 1500 * time.Millisecond}, nil)
	rec := httptest.NewRecorder()
	w := &lateWriter{rec}
	start := time.Now()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant=a", nil))
	o := readLines(t, rec.Body)
	if took := time.Since(start); o.whole() || o.failed == nil || o.kinds[len(o.kinds)-1] != "error" || !strings.Contains(string(o.failed), "timed out") || took > 5*time.Second {
		t.Errorf("after %v: %v %s", took, o.kinds[len(o.kinds)-1], o.failed)
	}
}

// lateWriter takes its time for each line.
type lateWriter struct{ *httptest.ResponseRecorder }

func (s *lateWriter) Write(b []byte) (int, error) {
	time.Sleep(150 * time.Millisecond)
	return s.ResponseRecorder.Write(b)
}

// A source that says nothing or never ends is given up, and its place is free.
func TestTraceGuardSource(t *testing.T) {
	for name, more := range map[string]bool{"nothing": false, "a byte now and then": true} {
		h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) {
			for r.Context().Err() == nil {
				if more {
					_, _ = io.WriteString(jsonOf(w), " ")
					_ = http.NewResponseController(w).Flush()
				}
				time.Sleep(20 * time.Millisecond)
			}
		}, pulsusdb.Options{TenantConcurrency: 1, Timeouts: pulsusdb.Timeouts{TraceFirst: 200 * time.Millisecond, TraceRead: 500 * time.Millisecond}}, traceTimes{wait: 50 * time.Millisecond}, nil)
		for range 2 {
			start := time.Now()
			rec := traceOf(h, "a")
			took := time.Since(start)
			wantError(t, name, rec, 504, "unavailable", "-", "")
			if more != (took > 450*time.Millisecond) || took > 2*time.Second {
				t.Errorf("%s: after %v", name, took)
			}
		}
	}
}
