package lease

import (
	"context"
	"log/slog"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestClockOffsetSameGrid is unit:lease-clock-offset (ADR-0073 §7): two replicas whose wall clocks
// are 5 s slow and 5 s fast compute the same tick grid in Postgres time.
func TestClockOffsetSameGrid(t *testing.T) {
	trueT := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	for _, skew := range []time.Duration{-5 * time.Second, 5 * time.Second} {
		wall := func() time.Time { return trueT.Add(skew) }
		c := newPGClock(wall)
		// One sample at true time: 3 ms each way.
		c.Observe([]Sample{{Sent: trueT.Add(skew), PG: trueT.Add(3 * time.Millisecond), Received: trueT.Add(6*time.Millisecond + skew)}})
		if got := c.Offset(); got != -skew {
			t.Errorf("wall %+v: offset %v, want %v", skew, got, -skew)
		}
	}
	at := trueT
	a := newPGClock(func() time.Time { return at.Add(-5 * time.Second) })
	b := newPGClock(func() time.Time { return at.Add(5 * time.Second) })
	a.Observe([]Sample{{Sent: trueT.Add(-5 * time.Second), PG: trueT.Add(3 * time.Millisecond), Received: trueT.Add(6*time.Millisecond - 5*time.Second)}})
	b.Observe([]Sample{{Sent: trueT.Add(5 * time.Second), PG: trueT.Add(3 * time.Millisecond), Received: trueT.Add(6*time.Millisecond + 5*time.Second)}})
	for i := range 1000 {
		at = trueT.Add(time.Duration(i) * 7300 * time.Millisecond)
		want := time.UnixMilli(at.UnixMilli() / 30000 * 30000)
		ta, tb := TickAt(a.Now(), 30*time.Second), TickAt(b.Now(), 30*time.Second)
		if !ta.Equal(want) || !tb.Equal(want) {
			t.Fatalf("instant %d (%v): A tick %v, B tick %v, want %v", i, at, ta, tb, want)
		}
	}
}

func TestTickAtNegative(t *testing.T) {
	if got := TickAt(time.UnixMilli(-1), time.Second); got.UnixMilli() != -1000 {
		t.Errorf("TickAt(-1 ms, 1 s) = %d ms, want -1000 (floor)", got.UnixMilli())
	}
}

// TestClockOffsetIgnoresSlowStatements: the offset comes from the clock samples, never from the
// now() of a lease statement that waited (ADR-0073 §7).
func TestClockOffsetIgnoresSlowStatements(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const pgAhead = 2 * time.Second // Postgres runs 2 s ahead of the local wall clock
		f := newFake()
		slow := func(begin time.Time) time.Time { time.Sleep(1900 * time.Millisecond); return begin.Add(pgAhead) }
		f.acquire = func(_ context.Context, n int, begin time.Time) (core.AcquireResult, error) {
			pg := slow(begin)
			return core.AcquireResult{Acquired: true, Row: core.LeaseRow{Holder: testHolder, Fencing: 1, AcquiredAt: pg,
				ExpiresAt: pg.Add(15 * time.Second), PGNow: pg, Live: true}}, nil
		}
		f.renew = func(context.Context, core.Fence, int) (time.Time, time.Time, bool, error) {
			pg := slow(time.Now())
			return pg.Add(15 * time.Second), pg, true, nil
		}
		// Each round of three samples: the RTTs and the error of each sample's PG reading.
		type spec struct{ rtt, skew time.Duration }
		var mu sync.Mutex
		round := []spec{{40 * time.Millisecond, 10 * time.Millisecond}, {4 * time.Millisecond, 0}, {9 * time.Millisecond, -3 * time.Millisecond}}
		i := 0
		f.sample = func(context.Context) (time.Time, time.Time, time.Time, error) {
			mu.Lock()
			s := round[i%3]
			i++
			mu.Unlock()
			sent := time.Now()
			time.Sleep(s.rtt)
			return sent, time.Now(), sent.Add(s.rtt/2 + pgAhead + s.skew), nil
		}
		h := &harness{f: f, log: &logs{}, done: make(chan struct{})}
		h.l = New(f, testKey, testHolder, defaultParams, Options{Rand: func() float64 { return 0.5 }, Logger: slog.New(h.log)})
		ctx, cancel := context.WithCancel(context.Background())
		h.cancel = cancel
		t.Cleanup(cancel)
		go func() { defer close(h.done); h.l.Run(ctx) }()
		go func() {
			for ctx.Err() == nil {
				select {
				case <-ctx.Done():
				case <-time.After(time.Second):
					h.l.Progress()
				}
			}
		}()
		time.Sleep(2 * time.Second) // the acquisition and its samples
		if got := h.l.Clock().Offset(); got != pgAhead {
			t.Errorf("offset after the acquisition %v, want exactly %v (the 4 ms sample)", got, pgAhead)
		}
		time.Sleep(7 * time.Second) // a renewal (at 6.9 s) and its samples
		if n := len(f.of("renew")); n == 0 {
			t.Fatal("no renewal")
		}
		if got := h.l.Clock().Offset(); got != pgAhead {
			t.Errorf("offset after a renewal %v, want exactly %v", got, pgAhead)
		}
		mu.Lock()
		round = []spec{{150 * time.Millisecond, 9 * time.Second}, {120 * time.Millisecond, 9 * time.Second}, {101 * time.Millisecond, 9 * time.Second}}
		mu.Unlock()
		time.Sleep(7 * time.Second)
		if got := h.l.Clock().Offset(); got != pgAhead {
			t.Errorf("offset after samples of RTT > 100 ms: %v, want unchanged %v", got, pgAhead)
		}
		h.stop(t)
	})
}
