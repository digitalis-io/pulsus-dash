package auth

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// unit:hash-gate (#60 §3): 200 strangers at once run one at a time, a known device beside them; 28 wait, the
// others are refused at once; 4 more places to wait are for known devices; who waits is refused after 3 s.
func TestHashGate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newGate()
		hold := make(chan struct{})
		var running, most, done, busy atomic.Int64
		run := func(known bool) error {
			return g.do(t.Context(), known, func() {
				if n := running.Add(1); n > most.Load() {
					most.Store(n)
				}
				<-hold
				running.Add(-1)
				done.Add(1)
			})
		}
		var wg sync.WaitGroup
		for range 200 {
			wg.Go(func() {
				if errors.Is(run(false), ErrBusy) {
					busy.Add(1)
				}
			})
		}
		synctest.Wait()
		if running.Load() != 1 || busy.Load() != 200-1-28 {
			t.Errorf("%d run and %d are refused at once, want 1 and %d", running.Load(), busy.Load(), 200-1-28)
		}
		var known error
		wg.Go(func() { known = run(true) })
		synctest.Wait()
		if running.Load() != 2 {
			t.Errorf("with a known device %d run, want 2", running.Load())
		}
		var late atomic.Int64
		for range 4 {
			wg.Go(func() {
				if errors.Is(run(true), ErrBusy) {
					late.Add(1)
				}
			})
		}
		synctest.Wait()
		if late.Load() != 0 {
			t.Errorf("%d known devices find no place to wait", late.Load())
		}
		if err := run(true); !errors.Is(err, ErrBusy) {
			t.Errorf("the 33rd to wait: %v, want ErrBusy", err)
		}
		time.Sleep(gateWait + time.Millisecond)
		synctest.Wait()
		if busy.Load() != 199 || late.Load() != 4 {
			t.Errorf("after 3 s %d and %d are refused, want 199 and 4", busy.Load(), late.Load())
		}
		close(hold)
		wg.Wait()
		if known != nil || most.Load() != 2 || done.Load() != 2 || g.runs.Load() != 2 || g.waiting.Load() != 0 {
			t.Errorf("known %v, most at once %d, done %d, counted %d, still waiting %d", known, most.Load(), done.Load(), g.runs.Load(), g.waiting.Load())
		}
		if err := run(false); err != nil {
			t.Errorf("the slot isn't free again: %v", err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		g.open <- struct{}{}
		if err := g.do(ctx, false, func() { t.Error("ran") }); !errors.Is(err, context.Canceled) {
			t.Errorf("a client that has gone: %v", err)
		}
	})
}
