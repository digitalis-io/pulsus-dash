package gateway

import (
	"bufio"
	"bytes"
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

// noHurry are times that no machine is too slow for: what a test waits for comes, or go test ends it.
var (
	noHurry     = traceTimes{all: never, line: never, wait: never, waitLarge: never}
	patientRead = pulsusdb.Timeouts{TraceFirst: never, TraceRead: never}
)

// A browser that stops reading holds its place for as long as a piece may take, and no longer.
func TestTraceGuardReader(t *testing.T) {
	const line = 2 * time.Second
	times := noHurry
	times.line = line
	h, logs := guarded(t, func(w http.ResponseWriter, _ *http.Request) { batch(jsonOf(w), 25_000, 800, nil) }, pulsusdb.Options{Timeouts: patientRead}, times, nil)
	srv := httptest.NewServer(h)
	defer srv.Close()
	addr := strings.TrimPrefix(srv.URL, "http://")
	for _, tenant := range []string{"a", "b"} { // both large places
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = c.Close() }()
		_ = c.(*net.TCPConn).SetReadBuffer(4096)
		_, _ = fmt.Fprintf(c, "GET /api/dash/v1/traces/trace/%s?tenant=%s HTTP/1.1\r\nHost: x\r\n\r\n", tracegen.ID("wide"), tenant)
		if l, err := bufio.NewReaderSize(c, 64).ReadString('\n'); err != nil || !strings.Contains(l, "200") { // and reads no more
			t.Fatalf("%q %v", l, err)
		}
	}
	resp, err := http.Get(srv.URL + "/api/dash/v1/traces/trace/" + tracegen.ID("wide") + "?tenant=c") //nolint:noctx // a test
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if n := strings.Count(logs.String(), "trace_reader_stopped"); n == 0 {
		t.Error("the third had a large place before one was given back: the first two held none")
	}
	if o := readLines(t, bytes.NewReader(body)); err != nil || !o.whole() || o.Spans != 25_000 {
		t.Errorf("the third: %v, %v", o.kinds, err)
	}
	until(t, "both are cut off", func() bool { return strings.Count(logs.String(), "trace_reader_stopped") == 2 })
	if s := logs.String(); strings.Contains(s, tracegen.ID("wide")) || strings.Contains(s, `"panic"`) {
		t.Errorf("the log has the trace, or takes a caller that stopped for a fault: %.500s", s)
	}
	// The connection that was read to its end can be used again, and its deadline isn't that of the next request.
	time.Sleep(line + 100*time.Millisecond)
	resp, err = http.Get(srv.URL + "/api/dash/v1/version") //nolint:noctx // a test
	if err != nil {
		t.Fatalf("the same connection later: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Errorf("the same connection later: %d", resp.StatusCode)
	}
}

// Eight traces that keep just under 8 MB and eight that keep more, of two tenants, at once: one large one of each is read, two of
// each wait, one of each is refused at once, and all others are answered. What is held stays within what the server has set aside.
func TestTraceGuardMemory(t *testing.T) {
	small, large := make(chan struct{}), make(chan struct{})
	freeSmall, freeLarge := sync.OnceFunc(func() { close(small) }), sync.OnceFunc(func() { close(large) })
	h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Scope-OrgID") == "org-a" {
			batch(jsonOf(w), 7_000, 800, small)
		} else {
			batch(jsonOf(w), 25_000, 1100, large)
		}
	}, pulsusdb.Options{Timeouts: patientRead}, noHurry, nil)
	t.Cleanup(freeSmall) // before the source is closed, whatever happens
	t.Cleanup(freeLarge)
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
	}
	answers := make(chan answer, 16)
	for i := range 16 {
		tenant := []string{"a", "a", "b", "c"}[i%4]
		go func() { answers <- answer{tenant, traceTo(h, tenant)} }()
	}
	next := func() answer {
		for {
			select {
			case a := <-answers:
				return a
			case <-time.After(20 * time.Millisecond):
				watch()
			}
		}
	}
	refused := map[string]int{}
	for range 2 {
		a := next()
		if a.rec.Code != 429 {
			t.Fatalf("tenant %s: %d, want two large ones refused", a.tenant, a.rec.Code)
		}
		refused[a.tenant]++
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
	freeSmall()
	freeLarge()
	ok := map[string]int{}
	for range 14 {
		if a := next(); a.rec.Code == 200 {
			ok[a.tenant]++
		} else {
			t.Errorf("tenant %s: %d", a.tenant, a.rec.Code)
		}
	}
	t.Logf("at most %d bytes held", most)
	if refused["b"] != 1 || refused["c"] != 1 || ok["a"] != 8 || ok["b"] != 3 || ok["c"] != 3 || most > 320_000_000 {
		t.Errorf("answered %v, refused %v, at most %d bytes held", ok, refused, most)
	}
}

// One tenant, or its programs, can't keep the others from large traces.
func TestTraceGuardLargeTenants(t *testing.T) {
	hold := make(chan struct{})
	free := sync.OnceFunc(func() { close(hold) })
	h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Scope-OrgID") == "org-a" {
			batch(jsonOf(w), 12_000, 1000, hold)
		} else {
			batch(jsonOf(w), 12_000, 1000, nil)
		}
	}, pulsusdb.Options{Timeouts: patientRead}, noHurry, func(r *http.Request) (core.Principal, core.Actor) {
		a := core.Actor{}
		if r.URL.Query().Get("tenant") == "a" {
			a.Token = uuid.New()
		}
		return core.LocalPrincipal, a
	})
	t.Cleanup(free)
	answers := make(chan *httptest.ResponseRecorder, 4)
	for range 4 { // all that programs may read at once
		go func() { answers <- traceTo(h, "a") }()
	}
	select {
	case rec := <-answers:
		if rec.Code != 429 {
			t.Fatalf("the first answer is %d", rec.Code)
		}
	case <-time.After(3 * time.Minute): // far more than reading two takes
		t.Fatal("a tenant has four large traces read or waiting")
	}
	for _, tenant := range []string{"b", "c", "b"} {
		if rec := traceTo(h, tenant); rec.Code != 200 {
			t.Errorf("tenant %s: %d", tenant, rec.Code)
		}
	}
	free()
	for range 3 {
		if rec := <-answers; rec.Code != 200 {
			t.Errorf("who waited: %d", rec.Code)
		}
	}
}

// traceTo asks for a trace and keeps the answer's status alone.
func traceTo(h http.Handler, tenant string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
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
		until(t, "all hang", func() bool { return int(hanging.Load()) == c.traces })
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
		until(t, "the calls at the source end", func() bool { return hanging.Load() == 0 })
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
	const all = 4 * time.Second // reading 100 steps takes a moment, on a busy machine too
	h, _ := guarded(t, func(w http.ResponseWriter, _ *http.Request) { batch(jsonOf(w), 100, 100, nil) }, pulsusdb.Options{TenantConcurrency: 1},
		traceTimes{all: all}, nil)
	rec := httptest.NewRecorder()
	w := &lateWriter{ResponseRecorder: rec, until: time.Now().Add(all + 100*time.Millisecond)}
	h.ServeHTTP(w, httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant=a", nil))
	o := readLines(t, rec.Body)
	if o.whole() || o.failed == nil || o.kinds[0] != "head" || o.kinds[len(o.kinds)-1] != "error" || !strings.Contains(string(o.failed), "timed out") {
		t.Errorf("%v %s", o.kinds, o.failed)
	}
}

// lateWriter takes the first line only when the time is over.
type lateWriter struct {
	*httptest.ResponseRecorder
	until time.Time
}

func (s *lateWriter) Write(b []byte) (int, error) {
	time.Sleep(time.Until(s.until))
	return s.ResponseRecorder.Write(b)
}

// The time is over within a line: the line `error` is one of its own all the same.
func TestTraceGuardHalfLine(t *testing.T) {
	const all = 5 * time.Second
	h, _ := guarded(t, func(w http.ResponseWriter, _ *http.Request) {
		_ = tracegen.WriteOTLP(jsonOf(w), tracegen.Trace{ID: tracegen.ID("wide"), Spans: func(yield func(*tracegen.Span) bool) {
			for i := 1; i <= 600; i++ {
				if !yield(&tracegen.Span{ID: fmt.Sprintf("%016x", i), Name: fmt.Sprint(i, strings.Repeat("n", 1000)), Start: 1e18, End: 1e18 + 1e9, Res: &tracegen.Resource{}}) {
					return
				}
			}
		}})
	}, pulsusdb.Options{TenantConcurrency: 1}, traceTimes{all: all}, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(&lateWriter{ResponseRecorder: rec, until: time.Now().Add(all + 100*time.Millisecond)},
		httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant=a", nil))
	lines := strings.Split(strings.TrimSpace(rec.Body.String()), "\n")
	last := lines[len(lines)-1]
	if rec.Code != 200 || len(lines) != 2 || !strings.HasPrefix(lines[0], `{"t":"head"`) || json.Valid([]byte(lines[0])) || !strings.HasPrefix(last, `{"t":"error"`) || !json.Valid([]byte(last)) {
		t.Errorf("%d, %d lines, the last %.80s … %s", rec.Code, len(lines), last, last[max(0, len(last)-200):])
	}
}

// timedWriter notes how long it is given.
type timedWriter struct {
	*httptest.ResponseRecorder
	until []time.Time
}

func (w *timedWriter) SetWriteDeadline(t time.Time) error { w.until = append(w.until, t); return nil }

// Who takes the answer slowly but steadily isn't cut off within a piece because the time of the request ends: each piece has its full time.
func TestTraceGuardPiece(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	w, start := &timedWriter{ResponseRecorder: httptest.NewRecorder()}, time.Now()
	z := newZipped(ctx, w, httptest.NewRequest("GET", "/", nil), "application/x-ndjson", 2*time.Minute)
	if err := z.write([]byte("{}")); err != nil || len(w.until) == 0 {
		t.Fatalf("%v, %d deadlines", err, len(w.until))
	}
	for _, u := range w.until {
		if u.Before(start.Add(2 * time.Minute)) {
			t.Errorf("a piece has %v", u.Sub(start))
		}
	}
}

// A source that says nothing or never ends is given up, each by its own time, and its place is free.
func TestTraceGuardSource(t *testing.T) {
	for name, times := range map[string]pulsusdb.Timeouts{"nothing": {TraceFirst: 200 * time.Millisecond, TraceRead: never}, "a byte now and then": {TraceFirst: never, TraceRead: 500 * time.Millisecond}} {
		h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) {
			for r.Context().Err() == nil {
				if name != "nothing" {
					_, _ = io.WriteString(jsonOf(w), " ")
					_ = http.NewResponseController(w).Flush()
				}
				time.Sleep(20 * time.Millisecond)
			}
		}, pulsusdb.Options{TenantConcurrency: 1, Timeouts: times}, noHurry, nil)
		for range 2 {
			start := time.Now()
			rec := traceOf(h, "a")
			wantError(t, name, rec, 504, "unavailable", "-", "")
			if took := time.Since(start); took < min(times.TraceFirst, times.TraceRead) {
				t.Errorf("%s: after %v", name, took)
			}
		}
	}
}
