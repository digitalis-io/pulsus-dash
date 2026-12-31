package selfprofile

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/pprof"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

// got is one push as the receiver reads it.
type got struct {
	head   http.Header
	name   string
	config string
	zipped []byte
	prof   *profile
}

type receiver struct {
	mu     sync.Mutex
	all    []got
	status int
	hold   chan struct{} // until it is closed nothing is answered
}

func (r *receiver) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	g := got{head: q.Header.Clone(), name: q.URL.Query().Get("name")}
	if f, _, err := q.FormFile("profile"); err == nil {
		g.zipped, _ = io.ReadAll(f)
		g.prof, _ = decode(g.zipped)
	}
	if f, _, err := q.FormFile("sample_type_config"); err == nil {
		b, _ := io.ReadAll(f)
		g.config = string(b)
	}
	r.mu.Lock()
	r.all = append(r.all, g)
	status, hold := r.status, r.hold
	r.mu.Unlock()
	if hold != nil {
		<-hold
	}
	if q.Method != http.MethodPost || q.URL.Path != "/base/api/profiles/v1/ingest" || q.URL.Query().Get("format") != "" {
		status = http.StatusNotFound
	}
	w.Header().Set("Location", "/elsewhere")
	w.WriteHeader(status)
}

func (r *receiver) set(status int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.status = status
}

// of are the pushes whose first type of value is typ and whose names for the source are config.
func (r *receiver) of(typ, config string) (out []got) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, g := range r.all {
		if g.prof != nil && len(g.prof.types) > 0 && g.prof.types[0].typ == typ && g.config == config {
			out = append(out, g)
		}
	}
	return out
}

func (r *receiver) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.all)
}

// lines is a log that may be read while it is written.
type lines struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lines) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(b)
}

func (l *lines) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func begin(t *testing.T, url string, every time.Duration) (*Profiler, *lines, func()) {
	t.Helper()
	log := &lines{}
	p, err := New(Options{URL: url, Tenant: "self", Database: "db_s", Credentials: "writer:s3cret:word", Version: "1.2.3 {x}", Node: "n-1",
		Interval: every, Logger: slog.New(slog.NewTextHandler(log, nil)), Registerer: prometheus.NewRegistry()})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); p.Run(ctx) }()
	stop := sync.OnceFunc(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("the profiler doesn't stop")
		}
	})
	t.Cleanup(stop)
	return p, log, stop
}

func until(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(20 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("still not: %s", what)
		}
	}
}

var kept [][]byte

// busy uses a little of everything that is watched.
func busy() {
	for range 200 {
		kept = append(kept, make([]byte, 64<<10))
	}
	kept = kept[:0]
	var mu sync.Mutex
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 5 {
				mu.Lock()
				time.Sleep(time.Millisecond)
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	for end := time.Now().Add(20 * time.Millisecond); time.Now().Before(end); {
		_ = fmt.Sprint(end)
	}
}

func TestSendsEachKind(t *testing.T) {
	r := &receiver{status: http.StatusAccepted}
	srv := httptest.NewServer(r)
	defer srv.Close()
	p, log, stop := begin(t, srv.URL+"/base/", 300*time.Millisecond)
	kinds := map[string][2]string{"cpu": {"samples", ""}, "memory": {"alloc_objects", ""}, "goroutine": {"goroutine", ""},
		"mutex": {"contentions", ""}, "block": {"contentions", blockNames}}
	until(t, "two of each kind", func() bool {
		busy()
		for _, k := range kinds {
			if len(r.of(k[0], k[1])) < 2 {
				return false
			}
		}
		return true
	})
	stop()
	for kind, k := range kinds {
		g := r.of(k[0], k[1])[1]
		if g.name != "pulsus-dash{node=n-1,service_version=1.2.3__x_}" {
			t.Errorf("%s: name %q", kind, g.name)
		}
		user, password, _ := (&http.Request{Header: g.head}).BasicAuth()
		if user != "writer" || password != "s3cret:word" || g.head.Get("X-Scope-OrgID") != "self" || g.head.Get("X-Pulsus-Database") != "db_s" || g.head.Get("X-Pulsus-Async") != "1" {
			t.Errorf("%s: headers %v", kind, g.head)
		}
		if at := time.Unix(0, g.prof.timeNanos); time.Since(at) > time.Minute || time.Until(at) > 0 {
			t.Errorf("%s: of %v", kind, at)
		}
		if d := time.Duration(g.prof.duration); kind != "goroutine" && (d < 100*time.Millisecond || d > 10*time.Second) {
			t.Errorf("%s: over %v", kind, d)
		}
		if len(g.prof.samples) == 0 {
			t.Errorf("%s: empty", kind)
		}
	}
	if s := log.String(); s != "" {
		t.Errorf("said: %s", s)
	}
	if n := testutil.ToFloat64(p.done.WithLabelValues("cpu", "sent")); n < 2 {
		t.Errorf("%v sent", n)
	}
	if runtime.SetMutexProfileFraction(-1) != 0 {
		t.Error("locks are still watched")
	}
	n := r.count()
	time.Sleep(400 * time.Millisecond)
	if r.count() != n {
		t.Error("it sends after its end")
	}
}

// What is sent is read by the language's own tool, and holds nothing of the machine.
func TestReadByTheTool(t *testing.T) {
	var b bytes.Buffer
	kept = append(kept, make([]byte, 4<<20))
	pprof.Do(context.Background(), pprof.Labels("person", "somebody"), func(context.Context) {
		hold := make(chan struct{})
		defer close(hold)
		go func() { <-hold }() // a goroutine with the label
		runtime.Gosched()
		if err := pprof.Lookup("goroutine").WriteTo(&b, 0); err != nil {
			t.Fatal(err)
		}
	})
	p, err := decode(b.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	var total int64
	for _, s := range p.samples {
		total += s.values[0]
	}
	zipped, err := p.encode()
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "p.pb.gz")
	if err := os.WriteFile(file, zipped, 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("go", "tool", "pprof", "-symbolize=none", "-raw", file).CombinedOutput() // #nosec G204 -- a file of the test
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	text := string(out)
	if !strings.Contains(text, "goroutine/count") || !strings.Contains(text, "selfprofile.TestReadByTheTool") {
		t.Errorf("the tool reads\n%s", text)
	}
	dir, _ := os.Getwd()
	exe, _ := os.Executable()
	for _, private := range []string{"somebody", dir, exe, runtime.GOROOT()} {
		if strings.Contains(text, private) {
			t.Errorf("it holds %q", private)
		}
	}
	again, err := decode(zipped)
	if err != nil || len(again.samples) != len(p.samples) || again.timeNanos != p.timeNanos || again.periodType != p.periodType || again.period != p.period {
		t.Fatalf("read again: %v", err)
	}
	for _, s := range again.samples {
		total -= s.values[0]
	}
	if total != 0 {
		t.Errorf("%d goroutines are lost", total)
	}
}

func stack(addr uint64) []*location {
	return []*location{{addr: addr, lines: []line{{fn: &function{name: fmt.Sprintf("f%d", addr)}, no: 3}}}}
}

// Allocations count from the start of the process, what is in use doesn't.
func TestOnlyWhatIsNew(t *testing.T) {
	grow := kinds[0].grow
	p := &profile{types: []valueType{{"alloc_space", "bytes"}, {"inuse_space", "bytes"}}, samples: []*sample{
		{stack(1), []int64{100, 7}}, {stack(2), []int64{50, 0}}, {stack(3), []int64{10, 0}}, {stack(4), []int64{5, 5}}}}
	before := totals{(&sample{stack: stack(1)}).key(): {60, 9}, (&sample{stack: stack(2)}).key(): {50, 3}, (&sample{stack: stack(4)}).key(): {6, 1}}
	p.since(before, grow)
	want := map[string][2]int64{"f1": {40, 7}, "f3": {10, 0}, "f4": {0, 5}}
	if len(p.samples) != len(want) {
		t.Errorf("%d stacks, want %d", len(p.samples), len(want))
	}
	for _, s := range p.samples {
		name := s.stack[0].lines[0].fn.name
		if want[name] != [2]int64(s.values) {
			t.Errorf("%s: %v, want %v", name, s.values, want[name])
		}
	}
}

// Past what a source takes the largest stay, and the total is the same.
func TestCut(t *testing.T) {
	p := &profile{types: []valueType{{"samples", "count"}, {"cpu", "nanoseconds"}}}
	var total int64
	for i := range int64(maxSamples + 5000) {
		p.samples = append(p.samples, &sample{stack(uint64(i) + 1), []int64{1, i}}) //nolint:gosec // i >= 0
		total += i
	}
	zipped, err := p.encode()
	if err != nil {
		t.Fatal(err)
	}
	q, err := decode(zipped)
	if err != nil {
		t.Fatal(err)
	}
	if len(q.samples) != maxSamples {
		t.Errorf("%d stacks", len(q.samples))
	}
	names := map[string]int64{}
	for _, s := range q.samples {
		total -= s.values[1]
		names[s.stack[0].lines[0].fn.name] = s.values[1]
	}
	if total != 0 || names[restName] == 0 || names["f21000"] != 20999 || names["f1"] != 0 {
		t.Errorf("%d lost, rest %d, largest %d", total, names[restName], names["f21000"])
	}
	// Few stacks with long names.
	for i, s := range p.samples[:3000] {
		s.stack = stack(uint64(i) + 1) //nolint:gosec // i >= 0
		s.stack[0].lines[0].fn.name = strings.Repeat("x", 4000) + fmt.Sprint(i)
	}
	p.samples = p.samples[:3000]
	if _, err := p.encode(); err != nil || len(p.marshal()) > maxEncoded || len(p.samples) < 700 {
		t.Errorf("%d bytes, %d stacks, %v", len(p.marshal()), len(p.samples), err)
	}
}

func TestBrokenIsRefused(t *testing.T) {
	var b bytes.Buffer
	if err := pprof.Lookup("heap").WriteTo(&b, 0); err != nil {
		t.Fatal(err)
	}
	p, err := decode(b.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	p.cut(20)
	raw := p.marshal()
	for i := range raw {
		_, _ = parse(raw[:i]) // no panic
		bad := bytes.Clone(raw)
		bad[i] ^= 0xff
		_, _ = parse(bad)
	}
	if _, err := decode([]byte("no")); err == nil {
		t.Error("no profile is read as one")
	}
}

// A source in trouble is said once, and once that it is over; never where it is or who asks.
func TestSaidOnce(t *testing.T) {
	for _, status := range []int{http.StatusServiceUnavailable, http.StatusUnauthorized, http.StatusTemporaryRedirect} {
		r := &receiver{status: status}
		srv := httptest.NewServer(r)
		p, log, stop := begin(t, srv.URL+"/base", 200*time.Millisecond)
		until(t, "five rounds", func() bool { return testutil.ToFloat64(p.done.WithLabelValues("goroutine", "dropped")) >= 5 })
		r.set(http.StatusOK)
		until(t, "two good ones", func() bool { return testutil.ToFloat64(p.done.WithLabelValues("goroutine", "sent")) >= 3 })
		r.set(status)
		dropped := testutil.ToFloat64(p.done.WithLabelValues("goroutine", "dropped"))
		until(t, "trouble again", func() bool { return testutil.ToFloat64(p.done.WithLabelValues("goroutine", "dropped")) >= dropped+3 })
		stop()
		srv.Close()
		s := log.String()
		if strings.Count(s, "self_profiles_dropped") != 1 || strings.Count(s, "self_profiles_sent") != 1 || !strings.Contains(s, fmt.Sprint("answers ", status)) {
			t.Errorf("%d: said\n%s", status, s)
		}
		if strings.Contains(s, "127.0.0.1") || strings.Contains(s, "s3cret") {
			t.Errorf("%d: tells too much\n%s", status, s)
		}
	}
}

func TestNobodyThere(t *testing.T) {
	srv := httptest.NewServer(nil)
	srv.Close()
	p, log, stop := begin(t, srv.URL, 200*time.Millisecond)
	until(t, "three rounds", func() bool { return testutil.ToFloat64(p.done.WithLabelValues("goroutine", "dropped")) >= 3 })
	stop()
	if s := log.String(); strings.Count(s, "\n") != 1 || !strings.Contains(s, "can't be reached") || strings.Contains(s, "127.0.0.1") {
		t.Errorf("said\n%s", s)
	}
}

// A source that never answers costs its rounds and no more: one request at a time, and the end comes at once.
func TestSlowSource(t *testing.T) {
	r := &receiver{status: 200, hold: make(chan struct{})}
	srv := httptest.NewServer(r)
	defer srv.Close()
	defer close(r.hold)
	before := runtime.NumGoroutine()
	p, log, stop := begin(t, srv.URL+"/base", 400*time.Millisecond)
	until(t, "three rounds", func() bool { return testutil.ToFloat64(p.done.WithLabelValues("goroutine", "dropped")) >= 3 })
	if n := runtime.NumGoroutine() - before; n > 40 {
		t.Errorf("%d goroutines more", n)
	}
	begun := time.Now()
	stop()
	if d := time.Since(begun); d > 2*time.Second {
		t.Errorf("the end takes %v", d)
	}
	if s := log.String(); strings.Count(s, "\n") != 1 || !strings.Contains(s, "in time") {
		t.Errorf("said\n%s", s)
	}
}

func BenchmarkRound(b *testing.B) {
	r := &receiver{status: 202}
	srv := httptest.NewServer(r)
	defer srv.Close()
	p, err := New(Options{URL: srv.URL + "/base", Interval: time.Minute, Logger: slog.New(slog.DiscardHandler), Registerer: prometheus.NewRegistry()})
	if err != nil {
		b.Fatal(err)
	}
	for b.Loop() {
		w := startCPU()
		w.stop()
		p.round(context.Background(), w, time.Minute)
	}
}
