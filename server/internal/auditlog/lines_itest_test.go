//go:build itest

package auditlog

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/storetest"
)

// saidLog is a log that is read while it is written; before, if set, is called with each text first.
type saidLog struct {
	mu     sync.Mutex
	b      bytes.Buffer
	before func()
}

func (l *saidLog) Write(b []byte) (int, error) {
	if l.before != nil {
		l.before()
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(b)
}
func (l *saidLog) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

// writing is a server that writes lines, quicker than a real one.
type writing struct {
	*Lines
	log  *saidLog
	stop func()
}

func (e *gatherEnv) lines(to LineTo, pol redact.Loader) *writing {
	e.t.Helper()
	out := &writing{log: &saidLog{}}
	var err error
	if out.Lines, err = New(e.db, pol).Lines(e.org, to, slog.New(slog.NewTextHandler(out.log, nil)), prometheus.NewRegistry()); err != nil {
		e.t.Fatal(err)
	}
	p := &out.part
	p.every, p.pace, p.stop, p.entries, p.hold = 20*time.Millisecond, 5*time.Millisecond, 100*time.Millisecond, 90, time.Second
	ctx, cancel := context.WithCancel(store.WithSystem(context.Background()))
	done := make(chan struct{})
	go func() { defer close(done); out.Run(ctx) }()
	out.stop = sync.OnceFunc(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			e.t.Error("it doesn't stop")
		}
	})
	e.t.Cleanup(out.stop)
	e.until("the lines have begun", func() bool {
		return storetest.QueryInt(e.t, e.tdb.SuperURL, "SELECT count(*) FROM audit_line_cursors") == 1
	})
	return out
}

func (e *gatherEnv) until(what string, ok func() bool) {
	e.t.Helper()
	for end := time.Now().Add(60 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			e.t.Fatalf("still not: %s", what)
		}
	}
}

// ids is the entries of whole lines, in order.
func (e *gatherEnv) ids(text string) (out []int) {
	e.t.Helper()
	for l := range strings.Lines(text) {
		var c struct{ ID, Msg string }
		if err := json.Unmarshal([]byte(l), &c); err != nil || c.Msg != "audit" {
			e.t.Fatalf("%v: %s", err, l)
		}
		id, err := strconv.Atoi(c.ID)
		if err != nil {
			e.t.Fatal(err)
		}
		out = append(out, id)
	}
	return out
}

func read(t *testing.T, file string) string {
	t.Helper()
	b, err := os.ReadFile(file) // #nosec G304 -- the test's own file
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return string(b)
}

// itest:audit-lines-order (ENT-019): ten write at once and three servers write lines, each on its machine: every entry has one line, in the order of the log in each file, and none has one that is from
// before the lines began. Stopped and begun again it goes on where it was.
func TestAuditLinesOrder(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		e.write(0, time.Now().Add(-time.Hour))
		var servers []*writing
		var files []string
		for i := range 3 {
			files = append(files, filepath.Join(t.TempDir(), strconv.Itoa(i)))
			servers = append(servers, e.lines(LineTo{File: files[i]}, nil))
		}
		var wg sync.WaitGroup
		for range 10 {
			wg.Go(func() {
				for range 100 {
					e.write(0, time.Now())
				}
			})
		}
		wg.Wait()
		all := func() (out []int) {
			for _, f := range files {
				ids := e.ids(read(t, f))
				if !slices.IsSorted(ids) {
					t.Error("a file isn't in order")
				}
				out = append(out, ids...)
			}
			slices.Sort(out)
			return out
		}
		e.until("all lines", func() bool { return len(all()) >= 1000 })
		e.until("none waits", func() bool { return testutil.ToFloat64(servers[0].waiting) == 0 })
		for _, s := range servers {
			s.stop()
		}
		var wrote float64
		for _, s := range servers {
			wrote = max(wrote, testutil.ToFloat64(s.written))
		}
		if since := time.Since(time.Unix(int64(wrote), 0)); since < 0 || since > time.Minute {
			t.Errorf("last written %v ago", since)
		}
		e.write(0, time.Now())
		e.lines(LineTo{File: files[0]}, nil)
		e.until("the line of what came between", func() bool { return len(all()) >= 1001 })
		got := all()
		if n := len(slices.Compact(slices.Clone(got))); len(got) != 1001 || n != 1001 {
			t.Errorf("%d lines of %d entries", len(got), n)
		}
	})
}

// itest:audit-lines-away (ENT-019): while the file can't be written changes go on, it is said once, and counted; then all lines come.
func TestAuditLinesAway(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		dir := filepath.Join(t.TempDir(), "later")
		file := filepath.Join(dir, "audit.log")
		s := e.lines(LineTo{File: file}, nil)
		for range 200 {
			e.write(0, time.Now())
		}
		e.until("all wait", func() bool { return testutil.ToFloat64(s.waiting) == 200 })
		e.until("it is said", func() bool { return strings.Contains(s.log.String(), "audit_lines_wait") })
		time.Sleep(200 * time.Millisecond)
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		e.until("all lines", func() bool { return len(e.ids(read(t, file))) >= 200 })
		e.until("that it goes on is said", func() bool { return strings.Contains(s.log.String(), "msg=audit_lines_written") })
		if n := strings.Count(s.log.String(), "level=ERROR msg=audit_lines_wait "); n != 1 || len(e.ids(read(t, file))) != 200 || testutil.ToFloat64(s.waiting) != 0 {
			t.Errorf("said %d times, %d lines, %v wait", n, len(e.ids(read(t, file))), testutil.ToFloat64(s.waiting))
		}
	})
}

// itest:audit-lines-twice (ENT-019): what was written before the cursor could move comes again, with the same ids; a server that hangs at writing holds up no change, and another one writes.
func TestAuditLinesTwice(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		end := sync.OnceFunc(func() {
			storetest.Exec(t, e.tdb.SuperURL, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'")
		})
		out := &saidLog{before: end}
		s := e.lines(LineTo{Stream: out}, nil)
		e.write(0, time.Now())
		e.until("the line twice", func() bool { return len(e.ids(out.String())) >= 2 })
		time.Sleep(200 * time.Millisecond)
		if ids := e.ids(out.String()); len(ids) != 2 || ids[0] != ids[1] {
			t.Errorf("lines of %v", ids)
		}
		s.stop()

		free, there := make(chan struct{}), make(chan struct{})
		hung := &saidLog{before: sync.OnceFunc(func() { close(there); <-free })}
		defer close(free)
		e.lines(LineTo{Stream: hung}, nil)
		e.write(0, time.Now())
		<-there
		other := &saidLog{}
		e.lines(LineTo{Stream: other}, nil)
		begin := time.Now()
		for range 50 {
			e.write(0, time.Now())
		}
		if took := time.Since(begin); took > 5*time.Second {
			t.Errorf("50 changes took %v", took)
		}
		e.until("the other one writes all", func() bool { return len(e.ids(other.String())) >= 51 })
	})
}

// itest:audit-lines-withheld (ENT-019): what can't be masked isn't in its line, which says so, and the lines after it come.
func TestAuditLinesWithheld(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		pol, _ := redact.NewLoader(redact.LoaderOptions{})
		out := &saidLog{}
		e.lines(LineTo{Stream: out}, pol)
		if err := e.db.Tx(context.Background(), e.org, func(ctx context.Context, tx *store.OrgTx) error {
			_, err := tx.AppendAudit(ctx, core.AuditEvent{ID: uuid.New(), At: time.Now(), Actor: core.LocalActor(), Action: "silence.create", ResourceKind: "silence", ResourceID: "s", Diff: []byte(`{"scope": {"of a newer release": []}}`)})
			return err
		}); err != nil {
			t.Fatal(err)
		}
		e.write(0, time.Now())
		e.until("both lines", func() bool { return len(e.ids(out.String())) >= 2 })
		if first, _, _ := strings.Cut(out.String(), "\n"); !strings.Contains(first, `"text":"Made a silence"`) || !strings.Contains(first, `"withheld":true`) || strings.Contains(out.String(), "newer release") || strings.Count(out.String(), "withheld") != 1 {
			t.Error(out.String())
		}
	})
}
