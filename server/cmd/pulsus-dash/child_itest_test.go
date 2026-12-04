//go:build itest

package main

import (
	"context"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// TestMain re-executes the test binary as a serve process for the process-level lease tests
// (alerting_itest_test.go) when DASH_ITEST_CHILD=serve, and as a plain serve process when
// DASH_ITEST_CHILD=serve-plain.
func TestMain(m *testing.M) {
	switch os.Getenv("DASH_ITEST_CHILD") {
	case "serve":
		os.Exit(runChild())
	case "serve-plain":
		// A fresh process running serve as a release does (no test work, no injected source).
		os.Exit(run(signalContext(), runEnv{Args: []string{"serve", "--api-only", "--config", os.Getenv("DASH_ITEST_CHILD_CONFIG")},
			Environ: os.Environ(), Stdout: os.Stdout, Stderr: os.Stderr}))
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
