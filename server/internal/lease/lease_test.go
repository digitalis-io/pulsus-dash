package lease

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

var defaultParams = Params{TTL: 15 * time.Second, Renew: 5 * time.Second, Poll: 2 * time.Second}

// harness runs one Lease over a fake store inside a synctest bubble and records its terms.
type harness struct {
	f      *fakeStore
	l      *Lease
	log    *logs
	cancel context.CancelFunc
	done   chan struct{}

	mu      sync.Mutex
	terms   []Term
	termAt  []time.Duration
	termEnd []time.Duration
}

func start(t *testing.T, f *fakeStore, p Params, rnd float64) *harness {
	h := &harness{f: f, log: &logs{}, done: make(chan struct{})}
	h.l = New(f, testKey, testHolder, p, Options{Rand: func() float64 { return rnd }, Logger: slog.New(h.log)})
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel = cancel
	t.Cleanup(cancel)
	go func() {
		defer close(h.done)
		h.l.Run(ctx)
	}()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case tm := <-h.l.Terms():
				h.mu.Lock()
				i := len(h.terms)
				h.terms = append(h.terms, tm)
				h.termAt = append(h.termAt, f.since())
				h.termEnd = append(h.termEnd, -1)
				h.mu.Unlock()
				go func() {
					<-tm.Ctx.Done()
					h.mu.Lock()
					h.termEnd[i] = f.since()
					h.mu.Unlock()
				}()
			}
		}
	}()
	return h
}

func (h *harness) stop(t *testing.T) {
	t.Helper()
	h.cancel()
	<-h.done
	synctest.Wait()
}

func (h *harness) term(i int) (Term, time.Duration, time.Duration, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if i >= len(h.terms) {
		return Term{}, 0, 0, false
	}
	return h.terms[i], h.termAt[i], h.termEnd[i], true
}

func (h *harness) nTerms() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.terms)
}

func reasons(h *harness) []string {
	var out []string
	for _, e := range h.log.find("alerting_leadership") {
		r, _ := e.attrs["reason"].(string)
		out = append(out, r)
	}
	return out
}

func eqDur(a, b []time.Duration) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func secs(v ...float64) []time.Duration {
	out := make([]time.Duration, len(v))
	for i, s := range v {
		out[i] = time.Duration(s * float64(time.Second))
	}
	return out
}

// heldFor makes every attempt fail against a lease that expires at the virtual time exp.
func heldUntil(f *fakeStore, exp time.Duration) func(context.Context, int, time.Time) (core.AcquireResult, error) {
	return func(_ context.Context, n int, begin time.Time) (core.AcquireResult, error) {
		now := time.Now()
		if now.Sub(f.t0) >= exp {
			return won(int64(n), defaultParams.TTL), nil
		}
		return held(now, f.t0.Add(exp).Sub(now)), nil
	}
}

func TestLeaseStateMachine(t *testing.T) {
	t.Run("renew-keeps-token", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			h := start(t, f, defaultParams, 0.5)
			for range 61 {
				time.Sleep(time.Second)
				h.l.Progress()
			}
			renews := f.all("renew")
			if len(renews) != 12 {
				t.Fatalf("%d renewals in 61 s, want 12 (every 5 s)", len(renews))
			}
			for i, e := range renews {
				if e.token != 1 || e.at != time.Duration(i+1)*5*time.Second {
					t.Errorf("renewal %d at %v with token %d, want at %v with token 1", i, e.at, e.token, time.Duration(i+1)*5*time.Second)
				}
			}
			if fe, ok := h.l.Current(); !ok || fe.Token != 1 {
				t.Errorf("Current() = %+v, %v; want token 1, leading", fe, ok)
			}
			h.stop(t)
		})
	})

	t.Run("withheld", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if n == 1 {
					return won(1, defaultParams.TTL), nil
				}
				return held(time.Now(), time.Minute), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(30 * time.Second)
			if got := f.of("renew"); !eqDur(got, secs(5, 10)) {
				t.Errorf("renewals at %v, want [5s 10s] (none once Progress is 10 s old)", got)
			}
			_, _, end, ok := h.term(0)
			if !ok || end != 22*time.Second {
				t.Errorf("term ended at %v (ok %v), want 22s (last sent renewal 10 s + 12 s)", end, ok)
			}
			if n := h.log.count("alerting_renew_withheld"); n != 1 {
				t.Errorf("%d alerting_renew_withheld logs, want 1", n)
			}
			if got := f.of("release"); !eqDur(got, secs(22)) {
				t.Errorf("releases at %v, want one at the liveness step-down (22s)", got)
			}
			if got := f.of("acquire"); len(got) != 1 {
				t.Errorf("attempts at %v, want none after the step-down for one TTL", got)
			}
			if r := reasons(h); len(r) < 2 || r[0] != "acquired" || r[1] != "lost" {
				t.Errorf("leadership reasons %v, want [acquired lost ...]", r)
			}
			h.stop(t)
		})
	})

	t.Run("deadline", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.renew = func(context.Context, core.Fence, int) (time.Time, time.Time, bool, error) {
				return time.Time{}, time.Time{}, false, errors.New("connection refused")
			}
			h := start(t, f, defaultParams, 0.5)
			go func() {
				for range 20 {
					time.Sleep(time.Second)
					h.l.Progress()
				}
			}()
			t.Cleanup(func() { time.Sleep(20 * time.Second) }) // let the Progress goroutine end
			time.Sleep(13 * time.Second)
			if got := f.of("renew"); !eqDur(got, secs(5, 6, 7, 8, 9, 10, 11)) {
				t.Errorf("renewals at %v, want every 1 s from 5 s to 11 s", got)
			}
			if _, _, end, ok := h.term(0); !ok || end != 12*time.Second {
				t.Errorf("term ended at %v, want 12s (sent 0 + 12 s)", end)
			}
			time.Sleep(8 * time.Second)
			h.stop(t)
		})
	})

	t.Run("no-row", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.renew = func(context.Context, core.Fence, int) (time.Time, time.Time, bool, error) {
				return time.Time{}, time.Time{}, false, nil
			}
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if n == 1 {
					return won(1, defaultParams.TTL), nil
				}
				return held(time.Now(), time.Minute), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(6 * time.Second)
			if _, _, end, ok := h.term(0); !ok || end != 5*time.Second {
				t.Errorf("term ended at %v, want 5s", end)
			}
			if r := reasons(h); len(r) != 2 || r[1] != "lost" {
				t.Errorf("reasons %v, want [acquired lost]", r)
			}
			if _, ok := h.l.Current(); ok {
				t.Error("still leading after no row")
			}
			h.stop(t)
		})
	})

	t.Run("fenced", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if n == 1 {
					return won(3, defaultParams.TTL), nil
				}
				return held(time.Now(), time.Minute), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(time.Second)
			cur, ok := h.l.Current()
			if !ok || cur.Token != 3 {
				t.Fatalf("Current() = %+v %v, want token 3", cur, ok)
			}
			old := cur
			old.Token = 2
			h.l.Fenced(old)
			time.Sleep(time.Second)
			if _, ok := h.l.Current(); !ok {
				t.Fatal("an older fence stepped the term down")
			}
			h.l.Fenced(cur)
			synctest.Wait()
			if _, _, end, _ := h.term(0); end != 2*time.Second {
				t.Errorf("term ended at %v, want 2s", end)
			}
			if r := reasons(h); len(r) != 2 || r[1] != "fenced" {
				t.Errorf("reasons %v, want [acquired fenced]", r)
			}
			h.stop(t)
		})
	})

	t.Run("jitter", func(t *testing.T) {
		for _, tc := range []struct {
			rnd  float64
			want []time.Duration
		}{{0, secs(0, 1.5, 3, 4.5)}, {1, secs(0, 2.5, 5)}} {
			synctest.Test(t, func(t *testing.T) {
				f := newFake()
				f.acquire = heldUntil(f, time.Hour)
				h := start(t, f, defaultParams, tc.rnd)
				time.Sleep(5*time.Second + time.Millisecond)
				if got := f.of("acquire"); !eqDur(got, tc.want) {
					t.Errorf("Rand %v: attempts at %v, want %v", tc.rnd, got, tc.want)
				}
				h.stop(t)
			})
		}
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = heldUntil(f, time.Hour)
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(700 * time.Millisecond)
			f.notify()
			synctest.Wait()
			if got := f.of("acquire"); !eqDur(got, secs(0, 0.7)) {
				t.Errorf("attempts %v, want [0 700ms]: a wake tries at once", got)
			}
			h.stop(t)
		})
	})

	t.Run("expiry", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = heldUntil(f, 1200*time.Millisecond)
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(1300 * time.Millisecond)
			if got := f.of("acquire"); !eqDur(got, secs(0, 1.25)) {
				t.Errorf("attempts %v, want [0 1.25s]", got)
			}
			if _, at, _, ok := h.term(0); !ok || at != 1250*time.Millisecond {
				t.Errorf("acquired at %v (%v), want 1.25s", at, ok)
			}
			h.stop(t)
		})
	})

	t.Run("restart-worst", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// Renewed at T = −10 ms, so E = 14.99 s; the candidate starts at T + 10 ms.
			f := newFake()
			f.acquire = heldUntil(f, 14990*time.Millisecond)
			h := start(t, f, defaultParams, 1)
			time.Sleep(16 * time.Second)
			_, at, _, ok := h.term(0)
			if !ok || at != 15090*time.Millisecond {
				t.Errorf("acquired at %v (%v), want E + 100 ms = 15.09s", at, ok)
			}
			if at > 15990*time.Millisecond {
				t.Errorf("acquired at %v, later than T + ttl + 1 s", at)
			}
			h.stop(t)
		})
	})

	t.Run("expiry-delayed-acquire", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = func(_ context.Context, n int, begin time.Time) (core.AcquireResult, error) {
				if n == 1 {
					time.Sleep(1500 * time.Millisecond)
					return held(begin, 2*time.Second), nil
				}
				return won(int64(n), defaultParams.TTL), nil
			}
			f.sample = func(context.Context) (time.Time, time.Time, time.Time, error) {
				s := time.Now()
				time.Sleep(time.Second)
				return s, time.Now(), s, nil
			}
			h := start(t, f, defaultParams, 0)
			time.Sleep(4 * time.Second)
			if got := f.of("acquire"); len(got) < 2 || got[1] != 2*time.Second {
				t.Errorf("attempts %v, want the second at 2.0s", got)
			}
			h.stop(t)
		})
	})

	t.Run("expiry-delay-after-begin", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = func(_ context.Context, n int, begin time.Time) (core.AcquireResult, error) {
				if n == 1 {
					// BEGIN at 0 sets now(); the statement runs at 800 ms.
					time.Sleep(800 * time.Millisecond)
					return held(begin, 2*time.Second), nil
				}
				return won(int64(n), defaultParams.TTL), nil
			}
			h := start(t, f, defaultParams, 0)
			time.Sleep(3 * time.Second)
			if got := f.of("acquire"); len(got) < 2 || got[1] != 2*time.Second {
				t.Errorf("attempts %v, want the second at 2.0s, not 2.8s", got)
			}
			h.stop(t)
		})
	})

	t.Run("expiry-past-rearm", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			exp := f.t0.Add(15 * time.Second)
			f.acquire = func(_ context.Context, n int, begin time.Time) (core.AcquireResult, error) {
				if begin.Sub(f.t0) == 14700*time.Millisecond {
					time.Sleep(200 * time.Millisecond) // BEGIN delayed: now() is 14.9 s
				}
				now := time.Now()
				if !now.Before(exp) {
					return won(int64(n), defaultParams.TTL), nil
				}
				return held(now, exp.Sub(now)), nil
			}
			h := start(t, f, Params{TTL: 15 * time.Second, Renew: 5 * time.Second, Poll: 10 * time.Second}, 0)
			time.Sleep(14700 * time.Millisecond)
			f.notify()
			time.Sleep(time.Second)
			_, at, _, ok := h.term(0)
			if !ok || at > 15100*time.Millisecond {
				t.Fatalf("acquired at %v (%v), want ≤ 15.1s", at, ok)
			}
			att := f.of("acquire")
			found := false
			for _, a := range att {
				if a == 14950*time.Millisecond {
					found = true
				}
			}
			if !found {
				t.Errorf("attempts %v: no fast retry at 14.95s (50 ms after the late reply)", att)
			}
			h.stop(t)
		})
	})

	t.Run("expiry-retry-cap", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			// Every attempt takes 10 ms with now() at its end and an expiry 5 ms later: the
			// anchored instant is always past and the reported expiry keeps moving.
			f.acquire = func(_ context.Context, n int, begin time.Time) (core.AcquireResult, error) {
				time.Sleep(10 * time.Millisecond)
				return held(time.Now(), 5*time.Millisecond), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(10 * time.Second)
			starts, ends := f.of("acquire"), f.of("acquire-end")
			var bursts []int // fast retries per burst, each burst ended by a poll
			run := 0
			for i := 1; i < len(starts); i++ {
				switch gap := starts[i] - ends[i-1]; gap {
				case 50 * time.Millisecond:
					run++
				case 2 * time.Second:
					bursts = append(bursts, run)
					run = 0
				default:
					t.Errorf("attempt %d at %v, %v after the previous reply: neither 50 ms nor the poll", i, starts[i], gap)
				}
			}
			if len(bursts) < 2 {
				t.Fatalf("bursts %v (then %d), want at least two, each ended by a poll", bursts, run)
			}
			for i, b := range bursts {
				if b != 40 {
					t.Errorf("burst %d had %d fast retries, want exactly 40 (the cap per burst)", i, b)
				}
			}
			h.stop(t)
		})
	})

	t.Run("expiry-after-exhausted-burst", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			// Until 3 s the expiry keeps moving (a burst of 40, then a poll); the first attempt
			// after 3 s sees a real expiry 15 ms after its start, its anchored instant already
			// past: a new burst must start, not another full poll.
			var exp time.Time
			var p2 time.Duration
			f.acquire = func(_ context.Context, n int, begin time.Time) (core.AcquireResult, error) {
				time.Sleep(10 * time.Millisecond)
				now := time.Now()
				if begin.Sub(f.t0) < 3*time.Second {
					return held(now, 5*time.Millisecond), nil
				}
				if exp.IsZero() {
					exp, p2 = begin.Add(15*time.Millisecond), begin.Sub(f.t0)
				}
				if !now.Before(exp) {
					return won(int64(n), defaultParams.TTL), nil
				}
				return held(now, exp.Sub(now)), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(8 * time.Second)
			_, at, _, ok := h.term(0)
			if !ok || at > p2+200*time.Millisecond {
				t.Errorf("acquired at %v (%v); the second expiry was seen at %v: want a fast retry, not a poll", at, ok, p2)
			}
			h.stop(t)
		})
	})

	t.Run("refused-before-term", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.listenErr = make(chan error, 1)
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				// The LISTEN connection fails its session check after this acquire committed and
				// before the term is installed.
				f.listenErr <- core.ErrNeedsSession
				synctest.Wait()
				return won(1, defaultParams.TTL), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(5 * time.Second)
			if n := h.nTerms(); n != 0 {
				if tm, _, _, _ := h.term(0); tm.Ctx.Err() == nil {
					t.Error("a live Term after the refusal")
				}
			}
			if _, ok := h.l.Current(); ok {
				t.Error("leading after the refusal")
			}
			if n := h.log.count("alerting_lease_needs_session_connection"); n != 1 {
				t.Errorf("%d refusal logs, want 1", n)
			}
			if n := len(f.of("acquire")) + len(f.of("renew")); n != 1 {
				t.Errorf("%d lease statements, want 1 (none after the refusal)", n)
			}
			h.stop(t)
		})
	})

	t.Run("refused-while-leading", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.listenErr = make(chan error, 1)
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(time.Second)
			f.listenErr <- core.ErrNeedsSession
			synctest.Wait()
			if _, _, end, ok := h.term(0); !ok || end != time.Second {
				t.Errorf("term ended at %v (%v), want at the refusal (1s)", end, ok)
			}
			if r := reasons(h); len(r) != 2 || r[1] != "lost" {
				t.Errorf("reasons %v, want [acquired lost]", r)
			}
			h.stop(t)
		})
	})

	t.Run("reserve-stalled-handover", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.reserveStall = true
			var free atomic.Bool
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if free.Load() {
					return won(int64(n), defaultParams.TTL), nil
				}
				return held(time.Now(), time.Hour), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(11 * time.Second)
			free.Store(true) // the leader released ...
			f.notify()       // ... and notified
			time.Sleep(2 * time.Second)
			if _, at, _, ok := h.term(0); !ok || at != 11*time.Second {
				t.Errorf("acquired at %v (%v), want at the NOTIFY (11s) while Reserve stalls", at, ok)
			}
			if n := len(f.of("reserve")); n < 2 {
				t.Errorf("%d reserve attempts, want retries", n)
			}
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			if err := h.l.Release(rctx); err != nil {
				t.Errorf("Release without a reserved connection: %v", err)
			}
			cancel()
			if n := len(f.of("release")); n != 1 {
				t.Errorf("%d releases, want 1 on a pool connection", n)
			}
			h.stop(t)
		})
	})

	t.Run("first-attempt-after-listen", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// The holder releases (and NOTIFYs) at 100 ms, before this candidate's LISTEN is
			// active at 300 ms, so that NOTIFY is lost. The first attempt at 0 fails; the wake
			// when LISTEN goes active must trigger another attempt at once, not a full poll (#586).
			f := newFake()
			f.listenDelay, f.listenWake = 300*time.Millisecond, true
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if f.since() < 100*time.Millisecond {
					return held(time.Now(), time.Hour), nil
				}
				return won(int64(n), defaultParams.TTL), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(3 * time.Second)
			if got := f.of("acquire"); !eqDur(got, secs(0, 0.3)) {
				t.Errorf("attempts at %v, want [0 300ms] (at once, then when LISTEN is active)", got)
			}
			if _, at, _, ok := h.term(0); !ok || at != 300*time.Millisecond {
				t.Errorf("acquired at %v (%v), want 300ms", at, ok)
			}
			h.stop(t)
		})
	})

	t.Run("listen-slow-free-lease", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// A healthy lease connection with LISTEN 3 s late still acquires a free lease at once.
			f := newFake()
			f.listenDelay, f.listenWake = 3*time.Second, true
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(time.Second)
			if _, at, _, ok := h.term(0); !ok || at != 0 {
				t.Errorf("acquired at %v (%v), want at once (0)", at, ok)
			}
			h.stop(t)
		})
	})

	t.Run("ready-does-not-preempt", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// LISTEN becomes active at 100 ms while the first attempt (which commits at 200 ms) is
			// in flight: the attempt is not cancelled (cancelling could abort it after its
			// COMMIT), and the extra attempt follows it.
			f := newFake()
			f.listenDelay, f.listenWake = 100*time.Millisecond, true
			f.acquire = func(ctx context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if n > 1 {
					return held(time.Now(), time.Hour), nil
				}
				select {
				case <-ctx.Done():
					return core.AcquireResult{}, ctx.Err()
				case <-time.After(200 * time.Millisecond):
					return won(1, defaultParams.TTL), nil
				}
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(time.Second)
			if _, at, _, ok := h.term(0); !ok || at != 200*time.Millisecond {
				t.Errorf("acquired at %v (%v), want 200ms: the ready signal must not cancel the attempt", at, ok)
			}
			h.stop(t)
		})
	})

	adopted := func(token int64, left time.Duration) core.AcquireResult {
		now := time.Now()
		return core.AcquireResult{Acquired: true, Adopted: true, Row: core.LeaseRow{Holder: testHolder, Fencing: token,
			ExpiresAt: now.Add(left), PGNow: now, Live: true}}
	}
	lostReply := errors.New("store: lease commit: connection reset")

	t.Run("adopt-own-lease", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// The first attempt committed but its reply was lost; the next one adopts the lease
			// with its token and renews at once.
			f := newFake()
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if n == 1 {
					return core.AcquireResult{}, lostReply
				}
				return adopted(5, 10*time.Second), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(3 * time.Second)
			if tm, at, _, ok := h.term(0); !ok || at != 2*time.Second || tm.Fence.Token != 5 {
				t.Errorf("term %+v at %v (%v), want token 5 at 2s", tm.Fence, at, ok)
			}
			if r := f.all("renew"); len(r) == 0 || r[0].at != 2*time.Second || r[0].token != 5 {
				t.Errorf("renewals %+v, want one at once with token 5", r)
			}
			h.stop(t)
		})
	})

	t.Run("adopt-too-late", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// Our own unrecorded lease with 2 s left (≤ the 3 s margin) is not adopted: it is
			// released, and acquired afresh by the next poll.
			f := newFake()
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				switch n {
				case 1:
					return core.AcquireResult{}, lostReply
				case 2:
					return adopted(5, 2*time.Second), nil
				}
				return won(6, defaultParams.TTL), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(5 * time.Second)
			if tm, at, _, ok := h.term(0); !ok || at != 4*time.Second || tm.Fence.Token != 6 {
				t.Errorf("term %+v at %v (%v), want token 6 at 4s", tm.Fence, at, ok)
			}
			if got := f.of("release"); !eqDur(got, secs(2)) {
				t.Errorf("releases at %v, want one at 2s", got)
			}
			h.stop(t)
		})
	})

	t.Run("adopt-needs-uncertain-attempt", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// No attempt failed: a live lease of ours is not an unrecorded acquisition. It is not
			// adopted; it is released.
			f := newFake()
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if n == 1 {
					return adopted(5, 10*time.Second), nil
				}
				return held(time.Now(), time.Hour), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(3 * time.Second)
			if n := h.nTerms(); n != 0 {
				t.Errorf("%d terms, want 0", n)
			}
			if got := f.of("release"); !eqDur(got, secs(0)) {
				t.Errorf("releases at %v, want one at 0", got)
			}
			h.stop(t)
		})
	})

	t.Run("adopt-never-resumes-a-term", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			// Term 5 ends (its renewal finds no row); later, after a failed attempt, the row shows
			// token 5 as ours again: a token this process already ran is never adopted.
			f := newFake()
			f.renew = func(context.Context, core.Fence, int) (time.Time, time.Time, bool, error) {
				return time.Time{}, time.Time{}, false, nil
			}
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				switch n {
				case 1:
					return won(5, defaultParams.TTL), nil
				case 2:
					return core.AcquireResult{}, lostReply
				case 3:
					return adopted(5, 10*time.Second), nil
				}
				return held(time.Now(), time.Hour), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(12 * time.Second)
			if n := h.nTerms(); n != 1 {
				t.Errorf("%d terms, want only the first", n)
			}
			if got := f.of("release"); len(got) != 1 {
				t.Errorf("releases at %v, want one (the unadoptable lease)", got)
			}
			h.stop(t)
		})
	})

	t.Run("release-preempts", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			var renewEnd atomic.Int64
			f.renew = func(ctx context.Context, _ core.Fence, _ int) (time.Time, time.Time, bool, error) {
				<-ctx.Done()
				renewEnd.Store(int64(f.since()))
				return time.Time{}, time.Time{}, false, ctx.Err()
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(5500 * time.Millisecond)
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			if err := h.l.Release(rctx); err != nil {
				t.Errorf("Release: %v", err)
			}
			cancel()
			synctest.Wait()
			if got := time.Duration(renewEnd.Load()); got != 5500*time.Millisecond {
				t.Errorf("renewal cancelled at %v, want 5.5s", got)
			}
			if got := f.of("release"); !eqDur(got, secs(5.5)) {
				t.Errorf("releases at %v, want one at 5.5s", got)
			}
			time.Sleep(10 * time.Second)
			if n := len(f.of("renew")) + len(f.of("acquire")); n != 2 {
				t.Errorf("%d lease statements, want 2 (acquire, renew): none after Release", n)
			}
			if r := reasons(h); len(r) != 2 || r[1] != "released" {
				t.Errorf("reasons %v, want [acquired released]", r)
			}
			h.stop(t)
		})
	})

	t.Run("wake-preempts", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			var mu sync.Mutex
			var cancelled []time.Duration
			f.acquire = func(ctx context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				<-ctx.Done()
				mu.Lock()
				cancelled = append(cancelled, f.since())
				mu.Unlock()
				return core.AcquireResult{}, ctx.Err()
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(100 * time.Millisecond)
			f.notify()
			synctest.Wait()
			mu.Lock()
			c := append([]time.Duration(nil), cancelled...)
			mu.Unlock()
			if !eqDur(c, secs(0.1)) {
				t.Errorf("attempt cancellations %v, want one at 100ms", c)
			}
			if got := f.of("acquire"); !eqDur(got, secs(0, 0.1)) {
				t.Errorf("attempts %v, want [0 100ms]", got)
			}
			h.stop(t)
		})
	})

	t.Run("acquire-timeout", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			var end atomic.Int64
			f.acquire = func(ctx context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				if n > 1 {
					return held(time.Now(), time.Hour), nil
				}
				<-ctx.Done()
				end.Store(int64(f.since()))
				return core.AcquireResult{}, ctx.Err()
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(time.Second)
			if got := time.Duration(end.Load()); got != 500*time.Millisecond {
				t.Errorf("blocked attempt cancelled at %v, want 500ms", got)
			}
			h.stop(t)
		})
	})

	t.Run("stop-during-acquire", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
				time.Sleep(400 * time.Millisecond) // ignores its context
				return won(1, defaultParams.TTL), nil
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(100 * time.Millisecond)
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			t0 := f.since()
			if err := h.l.Release(rctx); err != nil {
				t.Errorf("Release: %v", err)
			}
			took := f.since() - t0
			cancel()
			time.Sleep(time.Second)
			terms := f.all("terminate")
			if len(terms) != 1 || terms[0].pid != 42 || terms[0].at != 100*time.Millisecond {
				t.Errorf("terminations %+v, want one of pid 42 at 100ms", terms)
			}
			if got := f.of("release"); !eqDur(got, secs(0.1)) {
				t.Errorf("releases at %v, want one at 100ms after the termination", got)
			}
			if h.nTerms() != 0 {
				t.Error("a Term started after Release")
			}
			if took > 1200*time.Millisecond {
				t.Errorf("Release took %v", took)
			}
			h.stop(t)
		})
	})

	t.Run("stop-unconfirmed", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = func(context.Context, int, time.Time) (core.AcquireResult, error) {
				time.Sleep(2 * time.Second) // ignores its context: in flight until then
				return held(time.Now(), time.Hour), nil
			}
			f.terminate = func(ctx context.Context, _ int32) (bool, error) {
				<-ctx.Done()
				return false, ctx.Err()
			}
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(100 * time.Millisecond)
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			_ = h.l.Release(rctx)
			cancel()
			if got := f.of("release"); !eqDur(got, secs(0.4)) {
				t.Errorf("releases at %v, want one at 400ms (300 ms after Release)", got)
			}
			if n := h.log.count("alerting_release_unconfirmed"); n != 1 {
				t.Errorf("%d alerting_release_unconfirmed, want 1", n)
			}
			h.stop(t)
		})
	})

	t.Run("stop-idle", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.acquire = heldUntil(f, time.Hour)
			h := start(t, f, defaultParams, 0.5)
			time.Sleep(time.Second)
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			_ = h.l.Release(rctx)
			cancel()
			if n := len(f.of("terminate")); n != 0 {
				t.Errorf("%d terminations with nothing in flight", n)
			}
			if got := f.of("release"); !eqDur(got, secs(1)) {
				t.Errorf("releases at %v, want one at 1s", got)
			}
			h.stop(t)
		})
	})
}

// TestLeaseRefuse (#569): Refuse ends the term with reason refused, releases by holder once, and
// stops candidacy for the process lifetime: no attempt even on a NOTIFY, and a later Release is a
// no-op.
func TestLeaseRefuse(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		h := start(t, f, defaultParams, 0.5)
		time.Sleep(2 * time.Second)
		if _, ok := h.l.Current(); !ok {
			t.Fatal("not leading")
		}
		rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		if err := h.l.Refuse(rctx, "query_source_wedged"); err != nil {
			t.Errorf("Refuse: %v", err)
		}
		cancel()
		synctest.Wait()
		if _, _, end, ok := h.term(0); !ok || end != 2*time.Second {
			t.Errorf("term ended at %v (%v), want at the refusal (2s)", end, ok)
		}
		if r := reasons(h); len(r) != 2 || r[1] != "refused" {
			t.Errorf("reasons %v, want [acquired refused]", r)
		}
		if got := f.of("release"); !eqDur(got, secs(2)) {
			t.Errorf("releases at %v, want one at 2s", got)
		}
		acquires := len(f.of("acquire"))
		f.notify()
		time.Sleep(30 * time.Second)
		if n := len(f.of("acquire")); n != acquires {
			t.Errorf("%d acquire attempts after the refusal, want 0", n-acquires)
		}
		if _, ok := h.l.Current(); ok || h.nTerms() != 1 {
			t.Errorf("leading again after the refusal (%d terms)", h.nTerms())
		}
		rctx, cancel = context.WithTimeout(context.Background(), 1200*time.Millisecond)
		if err := h.l.Release(rctx); err != nil {
			t.Errorf("Release after Refuse: %v", err)
		}
		cancel()
		if n := len(f.of("release")); n != 1 {
			t.Errorf("%d releases, want 1 (Release after Refuse sends nothing)", n)
		}
		h.stop(t)
	})
}

// after returns the times in ts at or after d.
func after(ts []time.Duration, d time.Duration) []time.Duration {
	var out []time.Duration
	for _, t := range ts {
		if t >= d {
			out = append(out, t)
		}
	}
	return out
}

// successorID is the standby a yield names in the lease tests.
var successorID = uuid.MustParse("01938a3b-0000-7000-8000-0000000000b1")

// TestLeaseYield (#593 issue scope 4, §11.2): an accepted yield ends the term with reason yielded,
// hands the lease to the successor in one YieldLease statement (its NOTIFY included) and never
// releases by holder; the yielder makes no acquire attempt for 2·TTL, not even on a NOTIFY; then it
// competes again. A nil or own successor is refused.
func TestLeaseYield(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		h, reg := startWithMetrics(t, f)
		time.Sleep(100 * time.Millisecond)
		synctest.Wait()
		fe, ok := h.l.Current()
		if !ok {
			t.Fatal("not leading")
		}
		if h.l.Yield(fe, uuid.Nil, func() bool { return true }) || h.l.Yield(fe, testHolder, func() bool { return true }) {
			t.Error("Yield to the nil or own successor accepted")
		}
		yieldAt := f.since()
		if !h.l.Yield(fe, successorID, func() bool { return true }) {
			t.Fatal("Yield of the current term refused")
		}
		synctest.Wait()
		h.mu.Lock()
		tm := h.terms[0]
		h.mu.Unlock()
		if tm.Ctx.Err() == nil {
			t.Error("the term did not end")
		}
		if _, ok := h.l.Current(); ok {
			t.Error("still leading after the yield")
		}
		if r := reasons(h); len(r) != 2 || r[1] != "yielded" {
			t.Errorf("leadership reasons %v, want [acquired yielded]", r)
		}
		ys := f.all("yield")
		if len(ys) != 1 || ys[0].token != fe.Token || ys[0].successor != successorID || ys[0].ttl != defaultParams.TTL {
			t.Errorf("yield statements %+v, want one for token %d, successor %s, ttl %v", ys, fe.Token, successorID, defaultParams.TTL)
		}
		if n := len(f.of("release")); n != 0 {
			t.Errorf("%d releases by holder, want 0", n)
		}
		time.Sleep(time.Second)
		f.notify()
		time.Sleep(2*defaultParams.TTL - time.Second - 100*time.Millisecond)
		synctest.Wait()
		if a := after(f.of("acquire"), yieldAt); len(a) != 0 {
			t.Errorf("acquire attempts at %v within 2·TTL of the yield at %v, want none", a, yieldAt)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if a := after(f.of("acquire"), yieldAt); len(a) != 1 {
			t.Errorf("acquire attempts %v after the hold-off, want one", a)
		}
		if v := metricValue(t, reg, "dash_alerting_leader_changes_total", "reason", "yielded"); v != 1 {
			t.Errorf("changes{yielded} = %v, want 1", v)
		}
		h.stop(t)
	})
}

// TestLeaseYieldStatementFails (#593 §11.2): a failed YieldLease is not followed by a release by
// holder (the row expires within one TTL, so the bar cannot be bypassed); the log says
// released=false and the yielder still holds off 2·TTL.
func TestLeaseYieldStatementFails(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		f.yieldLease = func(context.Context, core.Fence, uuid.UUID) (bool, error) {
			return false, errors.New("store: yield lease: down")
		}
		h := start(t, f, defaultParams, 0.5)
		time.Sleep(100 * time.Millisecond)
		synctest.Wait()
		fe, ok := h.l.Current()
		if !ok {
			t.Fatal("not leading")
		}
		yieldAt := f.since()
		if !h.l.Yield(fe, successorID, func() bool { return true }) {
			t.Fatal("Yield refused")
		}
		synctest.Wait()
		if n := len(f.of("yield")); n != 1 {
			t.Errorf("%d yield statements, want 1", n)
		}
		if n := len(f.of("release")); n != 0 {
			t.Errorf("%d releases by holder after the failed yield, want 0", n)
		}
		logs := h.log.find("alerting_lease_released_without_term")
		if len(logs) != 1 || logs[0].attrs["why"] != "yielded" || logs[0].attrs["released"] != false {
			t.Errorf("release logs %+v, want one with why=yielded released=false", logs)
		}
		time.Sleep(2*defaultParams.TTL - 100*time.Millisecond)
		synctest.Wait()
		if a := after(f.of("acquire"), yieldAt); len(a) != 0 {
			t.Errorf("acquire attempts at %v within 2·TTL of the failed yield, want none", a)
		}
		h.stop(t)
	})
}

// TestLeaseBarredWaitsForHandoff (#593 §11.2): an attempt barred by a handoff reports the handoff's
// end as the expiry; the candidate's next attempt is the expiry-timed try at that instant (plus
// its jitter), not the poll.
func TestLeaseBarredWaitsForHandoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		f.acquire = func(_ context.Context, n int, _ time.Time) (core.AcquireResult, error) {
			now := time.Now()
			if n == 1 {
				return held(now, 2*time.Second), nil
			}
			return won(2, defaultParams.TTL), nil
		}
		h := start(t, f, Params{TTL: 15 * time.Second, Renew: 5 * time.Second, Poll: 5 * time.Second}, 0.5)
		time.Sleep(3 * time.Second)
		synctest.Wait()
		acq := f.of("acquire")
		if len(acq) < 2 || acq[1] < 2*time.Second || acq[1] > 2100*time.Millisecond {
			t.Errorf("attempts at %v, want the second in [2 s, 2.1 s]", acq)
		}
		h.stop(t)
	})
}

// TestLeaseYieldRefused (#593 §3.3): Yield is refused, changing nothing, for another term's
// fence, when still() is false, and after Refuse or Release.
func TestLeaseYieldRefused(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		h := start(t, f, defaultParams, 0.5)
		time.Sleep(100 * time.Millisecond)
		synctest.Wait()
		fe, ok := h.l.Current()
		if !ok {
			t.Fatal("not leading")
		}
		older := fe
		older.Token--
		if h.l.Yield(older, successorID, func() bool { return true }) {
			t.Error("Yield of an older fence accepted")
		}
		if h.l.Yield(fe, successorID, func() bool { return false }) {
			t.Error("Yield with still() false accepted")
		}
		synctest.Wait()
		if cur, ok := h.l.Current(); !ok || cur != fe {
			t.Errorf("term changed by a refused yield: %+v, %v", cur, ok)
		}
		if n := len(f.of("release")) + len(f.of("yield")); n != 0 {
			t.Errorf("%d releases or yield statements after refused yields, want 0", n)
		}
		if h.l.Refused() {
			t.Error("Refused() before any refusal")
		}
		if err := h.l.Refuse(context.Background(), "test"); err != nil {
			t.Fatal(err)
		}
		if !h.l.Refused() {
			t.Error("Refused() false after Refuse")
		}
		if h.l.Yield(fe, successorID, func() bool { return true }) {
			t.Error("Yield accepted after Refuse")
		}
		synctest.Wait()
		if n := len(f.of("yield")); n != 0 {
			t.Errorf("%d yield statements after Refuse, want 0", n)
		}
		h.stop(t)
	})
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		h := start(t, f, defaultParams, 0.5)
		time.Sleep(100 * time.Millisecond)
		synctest.Wait()
		fe, ok := h.l.Current()
		if !ok {
			t.Fatal("not leading")
		}
		if err := h.l.Release(context.Background()); err != nil {
			t.Fatal(err)
		}
		if h.l.Yield(fe, successorID, func() bool { return true }) {
			t.Error("Yield accepted after Release")
		}
		synctest.Wait()
		if n := len(f.of("yield")); n != 0 {
			t.Errorf("%d yield statements after Release, want 0", n)
		}
		if h.l.Refused() {
			t.Error("Refused() after a plain Release")
		}
		h.stop(t)
	})
}
