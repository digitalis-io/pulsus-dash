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

func (e *gatherEnv) lines(to LineTo, pol redact.Loader, more ...func(*lineLimits)) *writing {
	e.t.Helper()
	out := &writing{log: &saidLog{}}
	var err error
	if out.Lines, err = New(e.db, pol).Lines(e.org, to, slog.New(slog.NewTextHandler(out.log, nil)), prometheus.NewRegistry()); err != nil {
		e.t.Fatal(err)
	}
	p := &out.part
	p.every, p.pace, p.stop, p.entries, p.hold = 20*time.Millisecond, 5*time.Millisecond, 100*time.Millisecond, 90, time.Minute
	for _, fn := range more {
		fn(p)
	}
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

// itest:audit-lines-failing-word (ENT-019): a server that can't write doesn't say that it goes on because another one writes, and a failure after that word is told at once.
func TestAuditLinesFailingWord(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		dir := filepath.Join(t.TempDir(), "later")
		s := e.lines(LineTo{File: filepath.Join(dir, "audit.log")}, nil)
		says := func(word string, n int) func() bool {
			return func() bool { return strings.Count(s.log.String(), "msg="+word+" ") >= n }
		}
		e.write(0, time.Now())
		e.until("the failure is said", says("audit_lines_wait", 1))
		other := e.lines(LineTo{Stream: &saidLog{}}, nil)
		e.until("the other one writes", func() bool { return testutil.ToFloat64(other.written) > 0 })
		time.Sleep(200 * time.Millisecond)
		if says("audit_lines_written", 1)() {
			t.Error("it says that it goes on")
		}
		other.stop()
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		e.write(0, time.Now())
		e.until("it goes on", says("audit_lines_written", 1))
		if err := os.RemoveAll(dir); err != nil {
			t.Fatal(err)
		}
		e.write(0, time.Now())
		e.until("the next failure is said", says("audit_lines_wait", 2))
	})
}

// itest:audit-lines-twice (ENT-019): what was written before the cursor could move comes again, with the same ids; a write that takes longer than the claim counts while no other server has claimed.
func TestAuditLinesTwice(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		rename := func(from, to string) { storetest.Exec(t, e.tdb.SuperURL, "ALTER TABLE "+from+" RENAME TO "+to) }
		out := &saidLog{before: sync.OnceFunc(func() { rename("audit_line_cursors", "gone") })}
		s := e.lines(LineTo{Stream: out}, nil, func(p *lineLimits) { p.hold = time.Second })
		e.write(0, time.Now())
		e.until("the cursor can't move", func() bool { return strings.Contains(s.log.String(), "audit_lines_wait") })
		rename("gone", "audit_line_cursors")
		e.until("the line twice", func() bool { return len(e.ids(out.String())) >= 2 })
		time.Sleep(200 * time.Millisecond)
		if ids := e.ids(out.String()); len(ids) != 2 || ids[0] != ids[1] {
			t.Errorf("lines of %v", ids)
		}
		s.stop()

		slow := &saidLog{before: func() { time.Sleep(20 * time.Millisecond) }}
		s = e.lines(LineTo{Stream: slow}, nil, func(p *lineLimits) { p.hold, p.entries = 100*time.Millisecond, 30 })
		for range 60 {
			e.write(0, time.Now())
		}
		e.until("all lines", func() bool { return len(e.ids(slow.String())) >= 60 && testutil.ToFloat64(s.waiting) == 0 })
		if ids := e.ids(slow.String()); len(ids) != 60 || len(slices.Compact(ids)) != 60 {
			t.Errorf("%d lines of 60 entries", len(ids))
		}
	})
}

// itest:audit-lines-hang (ENT-019): a server that hangs at writing keeps no connection, no transaction and so no lock of the log: no change waits, nor the making of a partition. Another server writes
// when the claim has run out, the one that hung doesn't move the cursor back, and it stops.
func TestAuditLinesHang(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		free, there := make(chan struct{}), make(chan struct{})
		release := sync.OnceFunc(func() { close(free) })
		defer release()
		hung := e.lines(LineTo{Stream: &saidLog{before: sync.OnceFunc(func() { close(there); <-free })}}, nil, func(p *lineLimits) { p.hold = 2 * time.Second })
		e.write(0, time.Now())
		<-there
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'"); n != 0 {
			t.Errorf("%d transactions are open", n)
		}
		storetest.Exec(t, e.tdb.SuperURL, "BEGIN; SET LOCAL lock_timeout = '1s'; LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE; COMMIT")
		other := &saidLog{}
		e.lines(LineTo{Stream: other}, nil)
		for range 50 {
			e.write(0, time.Now())
		}
		if n := len(e.ids(other.String())); n != 0 {
			t.Errorf("another one wrote %d lines during the claim", n)
		}
		e.until("the other one writes all", func() bool { return len(e.ids(other.String())) >= 51 })
		mark := func() string {
			return storetest.QueryString(t, e.tdb.SuperURL, "SELECT last_at::text FROM audit_line_cursors")
		}
		before := mark()
		release()
		e.until("the one that hung ends its batch", func() bool { return testutil.ToFloat64(hung.written) > 0 })
		if after := mark(); after != before {
			t.Errorf("the cursor went from %s to %s", before, after)
		}
	})
}

// itest:audit-lines-slow (ENT-019): servers that all need longer than the claim get on all the same, and no entry has more lines than there are servers.
func TestAuditLinesSlow(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		var outs []*saidLog
		for range 2 {
			out := &saidLog{before: func() { time.Sleep(20 * time.Millisecond) }}
			e.lines(LineTo{Stream: out}, nil, func(p *lineLimits) { p.hold, p.entries = 250*time.Millisecond, 20 })
			outs = append(outs, out)
		}
		for range 100 {
			e.write(0, time.Now())
		}
		times := map[int]int{}
		e.until("a line of each", func() bool {
			clear(times)
			for _, o := range outs {
				for _, id := range e.ids(o.String()) {
					times[id]++
				}
			}
			return len(times) >= 100
		})
		for id, n := range times {
			if n > 2 {
				t.Errorf("the entry %d has %d lines", id, n)
			}
		}
	})
}

// itest:audit-lines-unread (ENT-019): the entries that wait are counted also when they can't be read.
func TestAuditLinesUnread(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		s := e.lines(LineTo{Stream: &saidLog{}}, nil)
		storetest.Exec(t, e.tdb.SuperURL, "REVOKE SELECT ON boards FROM pulsus_app")
		e.write(1, time.Now()) // of a board
		e.until("it is said", func() bool { return strings.Contains(s.log.String(), "audit_lines_wait") })
		if n := testutil.ToFloat64(s.waiting); n != 1 {
			t.Errorf("%v entries wait", n)
		}
	})
}

// itest:audit-lines-start (ENT-019): the start stays when the first look at the log fails, so an entry that comes in between has its line.
func TestAuditLinesStart(t *testing.T) {
	gatherClusters(t, func(t *testing.T, e *gatherEnv) {
		w, err := New(e.db, nil).Lines(e.org, LineTo{File: filepath.Join(t.TempDir(), "none", "audit.log")}, slog.New(slog.DiscardHandler), prometheus.NewRegistry())
		if err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, e.tdb.SuperURL, "REVOKE SELECT ON audit_events FROM pulsus_app")
		if _, _, err := w.batch(store.WithSystem(context.Background())); err == nil {
			t.Error("the first look didn't fail")
		}
		if n := storetest.QueryInt(t, e.tdb.SuperURL, "SELECT count(*) FROM audit_line_cursors"); n != 1 {
			t.Error("the start went with the batch that failed")
		}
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
