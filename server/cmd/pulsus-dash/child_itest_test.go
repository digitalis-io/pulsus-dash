//go:build itest

package main

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// TestMain re-executes the test binary as a serve process for the process-level lease tests
// (alerting_itest_test.go) when DASH_ITEST_CHILD=serve, as a plain serve process when
// DASH_ITEST_CHILD=serve-plain, and as a plain serve process that records its commits and probes
// when DASH_ITEST_CHILD=serve-bench (#591).
func TestMain(m *testing.M) {
	switch os.Getenv("DASH_ITEST_CHILD") {
	case "serve":
		os.Exit(runChild())
	case "serve-plain":
		// A fresh process running serve as a release does (no test work, no injected source).
		os.Exit(run(signalContext(), runEnv{Args: []string{"serve", "--api-only", "--config", os.Getenv("DASH_ITEST_CHILD_CONFIG")},
			Environ: os.Environ(), Stdout: os.Stdout, Stderr: os.Stderr}))
	case "serve-bench":
		os.Exit(runBenchChild())
	}
	os.Exit(m.Run())
}

// runChild runs serve with the probe work and the stall and jitter switches of the environment.
func runChild() int {
	e := runEnv{
		Args:    []string{"serve", "--api-only", "--config", os.Getenv("DASH_ITEST_CHILD_CONFIG")},
		Environ: os.Environ(), Stdout: os.Stdout, Stderr: os.Stderr,
		LeaderWork: probeWork(),
	}
	if d, err := time.ParseDuration(os.Getenv("DASH_ITEST_BACKLOG_EVERY")); err == nil {
		e.BacklogEvery = d
	}
	if os.Getenv("DASH_ITEST_LEASE_RAND_MAX") == "1" {
		e.LeaseRand = func() float64 { return 1 }
	}
	if mode := os.Getenv("DASH_ITEST_LEASE_STALL"); mode != "" {
		e.LeaseStore = func(s lease.Store) lease.Store {
			return &stallStore{Store: s, mode: mode, file: os.Getenv("DASH_ITEST_STALL_FILE")}
		}
	}
	return run(signalContext(), e)
}

// childLog writes one JSON log line on stderr, in the shape of the server's own logs.
func childLog(msg string, kv ...any) {
	s := fmt.Sprintf(`{"time":%q,"level":"INFO","msg":%q`, time.Now().UTC().Format(time.RFC3339Nano), msg)
	for i := 0; i+1 < len(kv); i += 2 {
		s += fmt.Sprintf(`,%q:%v`, kv[i], kv[i+1])
	}
	_, _ = fmt.Fprintln(os.Stderr, s+"}")
}

// probeWork inserts (holder, fencing, seq) into lease_probe once per pass through the term's
// Writer; DASH_ITEST_PROBE_HOLD keeps the transaction open that long after the insert.
func probeWork() leader.WorkFunc {
	hold, _ := time.ParseDuration(os.Getenv("DASH_ITEST_PROBE_HOLD"))
	var seq atomic.Int64
	return func(ctx context.Context, w *leader.Writer) error {
		f := w.Fence()
		n := seq.Add(1)
		return w.Write(ctx, w.Org(), func(ctx context.Context, tx *store.OrgTx) error {
			if err := tx.ExecForTest(ctx, "INSERT INTO lease_probe VALUES ($1, $2, $3)", f.Holder, f.Token, n); err != nil {
				return err
			}
			if hold > 0 {
				select {
				case <-time.After(hold):
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		})
	}
}

// stallStore stalls the clock sampler (mode sample), the first acquire after the stall file
// appears (mode acquire) or every acquire from then on (mode acquire-all); each blocks on its
// context and logs itest_stalled.
type stallStore struct {
	lease.Store
	mode, file string
	once       sync.Once
}

func (s *stallStore) ClockSample(ctx context.Context) (time.Time, time.Time, time.Time, error) {
	if s.mode == "sample" {
		s.once.Do(func() { childLog("itest_stalled", "mode", `"sample"`) })
		<-ctx.Done()
		return time.Time{}, time.Time{}, time.Time{}, ctx.Err()
	}
	return s.Store.ClockSample(ctx)
}

func (s *stallStore) OpenLeaseConn(ctx context.Context) (lease.LeaseConn, error) {
	c, err := s.Store.OpenLeaseConn(ctx)
	if err != nil || (s.mode != "acquire" && s.mode != "acquire-all") {
		return c, err
	}
	return &stallConn{LeaseConn: c, s: s}, nil
}

type stallConn struct {
	lease.LeaseConn
	s *stallStore
}

func (c *stallConn) TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (res core.AcquireResult, err error) {
	stall := false
	if _, statErr := os.Stat(c.s.file); statErr == nil {
		if c.s.mode == "acquire-all" {
			stall = true // every acquire from the file on (#577: no replica can lead)
		} else {
			c.s.once.Do(func() { stall = true })
		}
	}
	if !stall {
		return c.LeaseConn.TryAcquire(ctx, key, holder, ttl)
	}
	start := time.Now()
	childLog("itest_stalled", "mode", `"acquire"`)
	<-ctx.Done()
	childLog("itest_stall_ended", "elapsed_ms", time.Since(start).Milliseconds())
	return res, ctx.Err()
}

// runBenchChild runs serve as serve-plain does, writing one line per committed rule tick to
// DASH_ITEST_COMMITS_FILE (<rule> <tick ms> <started ms> <committed ms> <txDur µs>) and one per
// probe to DASH_ITEST_PROBES_FILE (<binding> <start unix ns> <end unix ns> <ok 0/1>). Both are
// buffered, flushed every second and at exit (#591 §3.2).
func runBenchChild() int {
	commits, err := openRecordFile(os.Getenv("DASH_ITEST_COMMITS_FILE"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "serve-bench:", err)
		return exitRuntime
	}
	probes, err := openRecordFile(os.Getenv("DASH_ITEST_PROBES_FILE"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "serve-bench:", err)
		return exitRuntime
	}
	stop := make(chan struct{})
	flushed := make(chan struct{})
	go func() {
		defer close(flushed)
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				commits.flush()
				probes.flush()
			}
		}
	}()
	e := runEnv{Args: []string{"serve", "--api-only", "--config", os.Getenv("DASH_ITEST_CHILD_CONFIG")},
		Environ: os.Environ(), Stdout: os.Stdout, Stderr: os.Stderr,
		EvalOnCommit: func(c eval.CommitInfo) {
			commits.line(fmt.Sprintf("%s %d %d %d %d", c.Rule, c.Tick.UnixMilli(), c.Started.UnixMilli(), c.Committed.UnixMilli(), c.TxDur.Microseconds()))
		},
		ProbeCall: func(next func(context.Context, *core.RequestCtx) error) func(context.Context, *core.RequestCtx) error {
			return func(ctx context.Context, rc *core.RequestCtx) error {
				start := time.Now()
				err := next(ctx, rc)
				ok := 0
				if err == nil {
					ok = 1
				}
				probes.line(fmt.Sprintf("%s %d %d %d", rc.Tenant.Binding.ID, start.UnixNano(), time.Now().UnixNano(), ok))
				return err
			}
		},
	}
	code := run(signalContext(), e)
	close(stop)
	<-flushed
	commits.close()
	probes.close()
	return code
}

// recordFile is one buffered line file of a serve-bench child.
type recordFile struct {
	mu sync.Mutex
	f  *os.File
	w  *bufio.Writer
}

func openRecordFile(path string) (*recordFile, error) {
	if path == "" {
		return &recordFile{}, nil
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600) //nolint:gosec // the test's own temp file
	if err != nil {
		return nil, err
	}
	return &recordFile{f: f, w: bufio.NewWriterSize(f, 1<<20)}, nil
}

func (r *recordFile) line(s string) {
	if r.w == nil {
		return
	}
	r.mu.Lock()
	_, _ = r.w.WriteString(s)
	_ = r.w.WriteByte('\n')
	r.mu.Unlock()
}

func (r *recordFile) flush() {
	if r.w == nil {
		return
	}
	r.mu.Lock()
	_ = r.w.Flush()
	r.mu.Unlock()
}

func (r *recordFile) close() {
	if r.w == nil {
		return
	}
	r.flush()
	_ = r.f.Close()
}
