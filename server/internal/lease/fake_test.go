package lease

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The unit tests run inside testing/synctest bubbles: time is virtual, so "at 1.25 s" is exact.

const testKey = core.JobAlertingLeader

var testHolder = uuid.MustParse("01938a3b-0000-7000-8000-000000000001")

// event is one call the fake store saw, at its virtual offset from the start.
type event struct {
	at    time.Duration
	kind  string // acquire, acquire-end, renew, renew-end, terminate, release, sample
	token int64
	pid   int32
	err   error
	// successor and ttl: a yield's (#593)
	successor uuid.UUID
	ttl       time.Duration
}

// fakeStore is a scripted Store. Every hook receives the call number (1-based).
type fakeStore struct {
	t0 time.Time

	mu        sync.Mutex
	events    []event
	nAcq      int
	nRenew    int
	busy      int
	pid       int32
	wake      chan<- struct{}
	listening chan struct{}

	openErr      error
	listenErr    chan error    // a value makes Listen return it (a failed session check)
	reserveStall bool          // Reserve blocks until its context ends
	listenDelay  time.Duration // LISTEN becomes active this long after Listen is called
	listenWake   bool          // Listen signals ready when LISTEN is active (most tests omit it)
	acquire      func(ctx context.Context, n int, begin time.Time) (core.AcquireResult, error)
	renew        func(ctx context.Context, f core.Fence, n int) (time.Time, time.Time, bool, error)
	sample       func(ctx context.Context) (time.Time, time.Time, time.Time, error)
	terminate    func(ctx context.Context, pid int32) (bool, error)
	yieldLease   func(ctx context.Context, f core.Fence, successor uuid.UUID) (bool, error)
}

func newFake() *fakeStore {
	return &fakeStore{t0: time.Now(), pid: 42, listening: make(chan struct{})}
}

func (f *fakeStore) since() time.Duration { return time.Since(f.t0) }

func (f *fakeStore) record(e event) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e.at = f.since()
	f.events = append(f.events, e)
}

// of returns the times of the events of one kind.
func (f *fakeStore) of(kind string) []time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []time.Duration
	for _, e := range f.events {
		if e.kind == kind {
			out = append(out, e.at)
		}
	}
	return out
}

func (f *fakeStore) all(kind string) []event {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []event
	for _, e := range f.events {
		if e.kind == kind {
			out = append(out, e)
		}
	}
	return out
}

func (f *fakeStore) OpenLeaseConn(context.Context) (LeaseConn, error) {
	if f.openErr != nil {
		return nil, f.openErr
	}
	return fakeConn{f}, nil
}

func (f *fakeStore) Release(ctx context.Context, key string, holder uuid.UUID) (bool, error) {
	f.record(event{kind: "release"})
	return true, nil
}

func (f *fakeStore) YieldLease(ctx context.Context, fe core.Fence, successor uuid.UUID, ttl time.Duration) (bool, error) {
	f.record(event{kind: "yield", token: fe.Token, successor: successor, ttl: ttl})
	if f.yieldLease != nil {
		return f.yieldLease(ctx, fe, successor)
	}
	return true, nil
}

func (f *fakeStore) Terminate(ctx context.Context, pid int32) (bool, error) {
	f.record(event{kind: "terminate", pid: pid})
	if f.terminate != nil {
		return f.terminate(ctx, pid)
	}
	return true, nil
}

func (f *fakeStore) Listen(ctx context.Context, wake, ready chan<- struct{}) error {
	f.mu.Lock()
	f.wake = wake
	f.mu.Unlock()
	if f.listenDelay > 0 {
		time.Sleep(f.listenDelay)
	}
	close(f.listening)
	if f.listenWake {
		ready <- struct{}{} // LISTEN is active (the store's contract)
	}
	select {
	case <-ctx.Done():
		return nil
	case err := <-f.listenErr:
		return err
	}
}

// notify delivers one NOTIFY to the lease.
func (f *fakeStore) notify() {
	select {
	case <-f.listening:
	case <-time.After(time.Minute):
		return // the lease never listened; the test's assertions fail
	}
	f.mu.Lock()
	w := f.wake
	f.mu.Unlock()
	select {
	case w <- struct{}{}:
	default:
	}
}

func (f *fakeStore) ClockSample(ctx context.Context) (time.Time, time.Time, time.Time, error) {
	if f.sample != nil {
		return f.sample(ctx)
	}
	n := time.Now()
	return n, n, n, nil
}

func (f *fakeStore) Reserve(ctx context.Context) (Reserved, error) {
	f.record(event{kind: "reserve"})
	if f.reserveStall {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	return fakeReserved{f}, nil
}

type fakeReserved struct{ f *fakeStore }

func (r fakeReserved) Release(ctx context.Context, key string, holder uuid.UUID) (bool, error) {
	return r.f.Release(ctx, key, holder)
}
func (r fakeReserved) Terminate(ctx context.Context, pid int32) (bool, error) {
	return r.f.Terminate(ctx, pid)
}
func (r fakeReserved) Close() {}

type fakeConn struct{ f *fakeStore }

func (c fakeConn) TryAcquire(ctx context.Context, key string, holder uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	f := c.f
	f.mu.Lock()
	f.nAcq++
	n := f.nAcq
	f.busy++
	f.mu.Unlock()
	begin := time.Now()
	f.record(event{kind: "acquire"})
	var res core.AcquireResult
	var err error
	if f.acquire != nil {
		res, err = f.acquire(ctx, n, begin)
	} else {
		res = won(1, ttl)
	}
	f.mu.Lock()
	f.busy--
	f.mu.Unlock()
	f.record(event{kind: "acquire-end", token: res.Row.Fencing, err: err})
	return res, err
}

func (c fakeConn) Renew(ctx context.Context, fe core.Fence, ttl time.Duration) (time.Time, time.Time, bool, error) {
	f := c.f
	f.mu.Lock()
	f.nRenew++
	n := f.nRenew
	f.busy++
	f.mu.Unlock()
	f.record(event{kind: "renew", token: fe.Token})
	now := time.Now()
	e, p, ok, err := now.Add(ttl), now, true, error(nil)
	if f.renew != nil {
		e, p, ok, err = f.renew(ctx, fe, n)
	}
	f.mu.Lock()
	f.busy--
	f.mu.Unlock()
	f.record(event{kind: "renew-end", token: fe.Token, err: err})
	return e, p, ok, err
}

func (c fakeConn) InFlight() (int32, bool) {
	c.f.mu.Lock()
	defer c.f.mu.Unlock()
	return c.f.pid, c.f.busy > 0
}

func (c fakeConn) Close() {}

// won is a successful acquisition of token with a ttl lease.
func won(token int64, ttl time.Duration) core.AcquireResult {
	now := time.Now()
	return core.AcquireResult{Acquired: true, Row: core.LeaseRow{Holder: testHolder, Fencing: token,
		AcquiredAt: now, ExpiresAt: now.Add(ttl), PGNow: now, Live: true}}
}

// held is a failed attempt: another holder's lease expires d after pgNow.
func held(pgNow time.Time, d time.Duration) core.AcquireResult {
	return core.AcquireResult{Row: core.LeaseRow{Holder: uuid.New(), Fencing: 7, ExpiresAt: pgNow.Add(d), PGNow: pgNow, Live: d > 0}}
}

// logs records log messages and their attributes.
type logs struct {
	mu   sync.Mutex
	recs []logEntry
}

type logEntry struct {
	msg   string
	attrs map[string]any
}

func (h *logs) Enabled(context.Context, slog.Level) bool { return true }
func (h *logs) Handle(_ context.Context, r slog.Record) error {
	e := logEntry{msg: r.Message, attrs: map[string]any{}}
	r.Attrs(func(a slog.Attr) bool { e.attrs[a.Key] = a.Value.Any(); return true })
	h.mu.Lock()
	h.recs = append(h.recs, e)
	h.mu.Unlock()
	return nil
}
func (h *logs) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *logs) WithGroup(string) slog.Handler      { return h }

func (h *logs) count(msg string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, r := range h.recs {
		if r.msg == msg {
			n++
		}
	}
	return n
}

func (h *logs) find(msg string) []logEntry {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []logEntry
	for _, r := range h.recs {
		if r.msg == msg {
			out = append(out, r)
		}
	}
	return out
}
