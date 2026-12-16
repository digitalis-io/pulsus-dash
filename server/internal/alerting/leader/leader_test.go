package leader

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/lease"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var params = lease.Params{TTL: 15 * time.Second, Renew: 5 * time.Second, Poll: 2 * time.Second}

// fakeStore is a lease.Store whose acquire and renew are scripted; it records calls with their
// virtual time (the tests run in synctest bubbles).
type fakeStore struct {
	t0      time.Time
	openErr error
	acquire func(n int) (core.AcquireResult, error)
	renew   func(n int) (bool, error)

	mu     sync.Mutex
	nAcq   int
	nRenew int
	calls  []call
}

type call struct {
	at   time.Duration
	kind string
}

func newFake() *fakeStore { return &fakeStore{t0: time.Now()} }

func (f *fakeStore) rec(kind string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call{time.Since(f.t0), kind})
}

func (f *fakeStore) of(kind string) []time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []time.Duration
	for _, c := range f.calls {
		if c.kind == kind {
			out = append(out, c.at)
		}
	}
	return out
}

func (f *fakeStore) order() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, c := range f.calls {
		out = append(out, c.kind)
	}
	return out
}

func (f *fakeStore) OpenLeaseConn(context.Context) (lease.LeaseConn, error) {
	if f.openErr != nil {
		return nil, f.openErr
	}
	return fakeConn{f}, nil
}
func (f *fakeStore) Release(context.Context, string, uuid.UUID) (bool, error) {
	f.rec("release")
	return true, nil
}
func (f *fakeStore) YieldLease(context.Context, core.Fence, uuid.UUID, time.Duration) (bool, error) {
	f.rec("yield")
	return true, nil
}
func (f *fakeStore) Terminate(context.Context, int32) (bool, error) {
	f.rec("terminate")
	return true, nil
}
func (f *fakeStore) Listen(ctx context.Context, _, ready chan<- struct{}) error {
	if f.openErr != nil {
		return f.openErr
	}
	ready <- struct{}{} // LISTEN is active (the store's contract)
	<-ctx.Done()
	return nil
}
func (f *fakeStore) ClockSample(context.Context) (time.Time, time.Time, time.Time, error) {
	n := time.Now()
	return n, n, n, nil
}
func (f *fakeStore) Reserve(context.Context) (lease.Reserved, error) {
	if f.openErr != nil {
		return nil, f.openErr
	}
	return fakeReserved{f}, nil
}

type fakeReserved struct{ f *fakeStore }

func (r fakeReserved) Release(ctx context.Context, k string, h uuid.UUID) (bool, error) {
	return r.f.Release(ctx, k, h)
}
func (r fakeReserved) Terminate(ctx context.Context, pid int32) (bool, error) {
	return r.f.Terminate(ctx, pid)
}
func (r fakeReserved) Close() {}

type fakeConn struct{ f *fakeStore }

func (c fakeConn) TryAcquire(_ context.Context, _ string, h uuid.UUID, ttl time.Duration) (core.AcquireResult, error) {
	c.f.rec("acquire")
	c.f.mu.Lock()
	c.f.nAcq++
	n := c.f.nAcq
	c.f.mu.Unlock()
	if c.f.acquire != nil {
		return c.f.acquire(n)
	}
	return won(1), nil
}

func (c fakeConn) Renew(_ context.Context, _ core.Fence, ttl time.Duration) (time.Time, time.Time, bool, error) {
	c.f.rec("renew")
	c.f.mu.Lock()
	c.f.nRenew++
	n := c.f.nRenew
	c.f.mu.Unlock()
	now := time.Now()
	if c.f.renew != nil {
		ok, err := c.f.renew(n)
		return now.Add(ttl), now, ok, err
	}
	return now.Add(ttl), now, true, nil
}
func (c fakeConn) InFlight() (int32, bool) { return 0, false }
func (c fakeConn) Close()                  {}

func won(token int64) core.AcquireResult {
	now := time.Now()
	return core.AcquireResult{Acquired: true, Row: core.LeaseRow{Fencing: token, AcquiredAt: now,
		ExpiresAt: now.Add(params.TTL), PGNow: now, Live: true}}
}

// fakeMembers records heartbeats and deletions in the fake store's call log.
type fakeMembers struct{ f *fakeStore }

func (m fakeMembers) Heartbeat(context.Context, core.Member) error { m.f.rec("heartbeat"); return nil }
func (m fakeMembers) DeleteMember(context.Context, uuid.UUID) error {
	m.f.rec("delete-member")
	return nil
}

// fakeFenced records the token of every fenced transaction.
type fakeFenced struct {
	mu     sync.Mutex
	tokens []int64
}

func (d *fakeFenced) FencedTx(_ context.Context, _ core.OrgID, f core.Fence, _ func(context.Context, *store.OrgTx) error) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.tokens = append(d.tokens, f.Token)
	return nil
}

func (d *fakeFenced) calls() []int64 {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]int64(nil), d.tokens...)
}

// logs records log messages and their attributes.
type logs struct {
	mu    sync.Mutex
	msgs  []string
	attrs []map[string]string
}

func (h *logs) Enabled(context.Context, slog.Level) bool { return true }
func (h *logs) Handle(_ context.Context, r slog.Record) error {
	a := map[string]string{}
	r.Attrs(func(x slog.Attr) bool { a[x.Key] = x.Value.String(); return true })
	h.mu.Lock()
	h.msgs = append(h.msgs, r.Message)
	h.attrs = append(h.attrs, a)
	h.mu.Unlock()
	return nil
}

// with returns the attributes of every msg record.
func (h *logs) with(msg string) []map[string]string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []map[string]string
	for i, m := range h.msgs {
		if m == msg {
			out = append(out, h.attrs[i])
		}
	}
	return out
}
func (h *logs) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *logs) WithGroup(string) slog.Handler      { return h }
func (h *logs) count(msg string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, m := range h.msgs {
		if m == msg {
			n++
		}
	}
	return n
}

var org = core.OrgID(uuid.MustParse("01938a3b-0000-7000-8000-0000000000aa"))

func newCandidate(f *fakeStore, log *logs, work WorkFunc, fenced FencedDB) (*Candidate, *lease.Lease) {
	self := core.Member{Instance: uuid.MustParse("01938a3b-0000-7000-8000-000000000001"), Name: "test", Version: "test", Roles: []string{"all"}}
	logger := slog.New(log)
	l := lease.New(f, core.JobAlertingLeader, self.Instance, params, lease.Options{Rand: func() float64 { return 0.5 }, Logger: logger})
	if fenced == nil {
		fenced = &fakeFenced{}
	}
	return New(Deps{Fenced: fenced, Members: fakeMembers{f}, Lease: l, Org: org, Work: work, Self: self, Logger: logger}), l
}

func TestCandidateRefusedWithoutSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		f.openErr = core.ErrNeedsSession
		log := &logs{}
		c, l := newCandidate(f, log, nil, nil)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan struct{})
		go func() { defer close(done); c.Run(ctx) }()
		time.Sleep(30 * time.Second)
		select {
		case <-done:
			t.Fatal("Run returned before Shutdown")
		default:
		}
		if n := log.count("alerting_lease_needs_session_connection"); n != 1 {
			t.Errorf("%d alerting_lease_needs_session_connection logs, want 1", n)
		}
		if n := len(f.of("acquire")); n != 0 {
			t.Errorf("%d acquire attempts, want 0", n)
		}
		select {
		case tm := <-l.Terms():
			t.Errorf("a Term started: %+v", tm.Fence)
		default:
		}
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := c.Shutdown(sctx); err != nil {
			t.Errorf("Shutdown: %v", err)
		}
		scancel()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("Run did not return after Shutdown")
		}
		if n := len(f.of("release")); n != 0 {
			t.Errorf("%d release calls, want 0", n)
		}
	})
}

func TestShutdownOrder(t *testing.T) {
	for _, ignores := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			var mu sync.Mutex
			var cancelledAt, returnedAt time.Duration = -1, -1
			let := make(chan struct{})
			started := make(chan struct{}, 1)
			work := func(ctx context.Context, w *Writer) error {
				select {
				case started <- struct{}{}:
				default:
				}
				if ignores {
					<-let
				} else {
					<-ctx.Done()
				}
				mu.Lock()
				if ctx.Err() != nil && cancelledAt < 0 {
					cancelledAt = time.Since(f.t0)
				}
				returnedAt = time.Since(f.t0)
				mu.Unlock()
				return ctx.Err()
			}
			c, _ := newCandidate(f, &logs{}, work, nil)
			ctx, cancelRun := context.WithCancel(context.Background())
			defer cancelRun()
			defer func() {
				select {
				case <-let:
				default:
					close(let)
				}
			}()
			done := make(chan struct{})
			go func() { defer close(done); c.Run(ctx) }()
			select {
			case <-started:
			case <-time.After(10 * time.Second):
				t.Fatal("no work pass started")
			}
			time.Sleep(time.Second)
			t0 := time.Since(f.t0)
			sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if err := c.Shutdown(sctx); err != nil {
				t.Errorf("ignores=%v: Shutdown: %v", ignores, err)
			}
			cancel()
			rel := f.of("release")
			if len(rel) != 1 {
				t.Fatalf("ignores=%v: releases %v, want one", ignores, rel)
			}
			if ignores {
				if rel[0] != t0+300*time.Millisecond {
					t.Errorf("release at %v, want %v (300 ms after Shutdown)", rel[0], t0+300*time.Millisecond)
				}
			} else {
				mu.Lock()
				if cancelledAt != t0 || returnedAt != t0 {
					t.Errorf("pass cancelled at %v and returned at %v, want both %v", cancelledAt, returnedAt, t0)
				}
				mu.Unlock()
				if rel[0] != t0 {
					t.Errorf("release at %v, want %v", rel[0], t0)
				}
			}
			ord := f.order()
			iRel, iDel := -1, -1
			for i, k := range ord {
				if k == "release" {
					iRel = i
				}
				if k == "delete-member" {
					iDel = i
				}
			}
			if iDel < 0 || iDel < iRel {
				t.Errorf("ignores=%v: order %v, want delete-member after release", ignores, ord)
			}
			close(let)
			cancelRun()
			<-done
		})
	}
}

// TestNoProgressPass (#569): a pass returning ErrNoProgress is not an error (no log) and does not
// report progress, so a term whose work makes none for longer than the liveness window has its
// renewal withheld; the term itself continues.
func TestNoProgressPass(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		log := &logs{}
		t0 := time.Now()
		work := func(ctx context.Context, w *Writer) error {
			if time.Since(t0) < 16*time.Second {
				return ErrNoProgress
			}
			return nil
		}
		c, l := newCandidate(f, log, work, nil)
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); c.Run(ctx) }()
		time.Sleep(30 * time.Second)
		if n := log.count("alerting_pass_failed"); n != 0 {
			t.Errorf("%d alerting_pass_failed logs, want 0", n)
		}
		if n := log.count("alerting_renew_withheld"); n != 1 {
			t.Errorf("%d alerting_renew_withheld logs, want 1 (no progress reported for 16 s)", n)
		}
		if cur, ok := l.Current(); !ok || cur.Token != 1 {
			t.Errorf("term %+v (%v), want the first term to continue", cur, ok)
		}
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.Shutdown(sctx)
		scancel()
		cancel()
		<-done
	})
}

// TestSequence (#601 §4.1): the leader's pass runs the evaluator and then the dispatcher. A pass
// that made no progress still lets the rest run and is reported after them; a fenced or ended
// term stops the sequence.
func TestSequence(t *testing.T) {
	var ran []int
	step := func(i int, err error) WorkFunc {
		return func(context.Context, *Writer) error {
			ran = append(ran, i)
			return err
		}
	}
	ran = nil
	if err := Sequence(step(1, ErrNoProgress), step(2, nil))(context.Background(), nil); err != ErrNoProgress {
		t.Errorf("(a) err %v, want ErrNoProgress", err)
	}
	if len(ran) != 2 {
		t.Errorf("(a) ran %v, want both", ran)
	}
	ran = nil
	if err := Sequence(step(1, core.ErrFenced), step(2, nil))(context.Background(), nil); err != core.ErrFenced {
		t.Errorf("(b) err %v, want ErrFenced", err)
	}
	if len(ran) != 1 {
		t.Errorf("(b) ran %v, want only the first", ran)
	}
	ran = nil
	if err := Sequence(step(1, ErrNotLeader), step(2, nil))(context.Background(), nil); err != ErrNotLeader || len(ran) != 1 {
		t.Errorf("(c) err %v ran %v, want ErrNotLeader after the first", err, ran)
	}
	// (d) #737: no progress wins over another step's error, which is kept beside it.
	x := errors.New("dispatch x")
	ran = nil
	err := Sequence(step(1, ErrNoProgress), step(2, x))(context.Background(), nil)
	if !errors.Is(err, ErrNoProgress) || !errors.Is(err, x) || len(ran) != 2 {
		t.Errorf("(d) err %v ran %v, want ErrNoProgress and dispatch x after both", err, ran)
	}
	ran = nil
	if err := Sequence(step(1, nil), step(2, x))(context.Background(), nil); err != x || len(ran) != 2 {
		t.Errorf("(e) err %v ran %v, want dispatch x after both", err, ran)
	}
}

// TestSchedulerStalledOtherStepsReturn (ADR-0084, ENT-029): with SchedulerProgress, a pass whose
// other steps return but whose evaluator never marks progress has its renewal withheld 10–15 s
// after the acquisition, and the term ends at its local deadline (released why=liveness).
func TestSchedulerStalledOtherStepsReturn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		log := &logs{}
		nop := func(context.Context, *Writer) error { return nil }
		c, l := newCandidate(f, log, Sequence(nop, nop, nop), nil)
		c.d.SchedulerProgress = true
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); c.Run(ctx) }()
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if n := log.count("alerting_renew_withheld"); n != 0 {
			t.Errorf("%d alerting_renew_withheld logs in the first 10 s, want 0", n)
		}
		time.Sleep(5 * time.Second)
		synctest.Wait()
		if n := log.count("alerting_renew_withheld"); n != 1 {
			t.Errorf("%d alerting_renew_withheld logs by 15 s, want 1", n)
		}
		time.Sleep(7 * time.Second)
		synctest.Wait()
		if cur, ok := l.Current(); ok {
			t.Errorf("term %+v still current 22 s after the last progress, want lost", cur)
		}
		rel := log.with("alerting_lease_released_without_term")
		if len(rel) != 1 || rel[0]["why"] != "liveness" {
			t.Errorf("releases %v, want one with why=liveness", rel)
		}
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.Shutdown(sctx)
		scancel()
		cancel()
		<-done
	})
}

// TestNoProgressWinsOverError (ADR-0073 §2, #569): without SchedulerProgress, a pass whose
// evaluator made no progress and whose dispatcher failed reports no progress, so the renewal is
// withheld and the term lost; the dispatcher's error is still logged.
func TestNoProgressWinsOverError(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		log := &logs{}
		work := Sequence(func(context.Context, *Writer) error { return ErrNoProgress },
			func(context.Context, *Writer) error { return errors.New("dispatch x") })
		c, l := newCandidate(f, log, work, nil)
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); c.Run(ctx) }()
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if n := log.count("alerting_renew_withheld"); n != 0 {
			t.Errorf("%d alerting_renew_withheld logs in the first 10 s, want 0", n)
		}
		time.Sleep(5 * time.Second)
		synctest.Wait()
		if n := log.count("alerting_renew_withheld"); n != 1 {
			t.Errorf("%d alerting_renew_withheld logs by 15 s, want 1", n)
		}
		time.Sleep(7 * time.Second)
		synctest.Wait()
		if cur, ok := l.Current(); ok {
			t.Errorf("term %+v still current at 22 s, want lost", cur)
		}
		failed := log.with("alerting_pass_failed")
		if len(failed) == 0 || !strings.Contains(failed[0]["error"], "dispatch x") {
			t.Errorf("alerting_pass_failed %v, want the dispatcher's error", failed)
		}
		for _, a := range failed {
			if strings.Contains(a["error"], ErrNoProgress.Error()) {
				t.Errorf("alerting_pass_failed %v carries ErrNoProgress", a)
			}
		}
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.Shutdown(sctx)
		scancel()
		cancel()
		<-done
	})
}

// TestTermEndHook (#601 code review r1 #7): a term that ends between passes (the lease is lost
// at a renewal while the process keeps running) calls OnTermEnd, so the dispatcher's gauges are
// zeroed on every exit path, not only on a fenced write.
func TestTermEndHook(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		f.renew = func(n int) (bool, error) { return n < 2, nil }
		log := &logs{}
		var passes, ends int
		var mu sync.Mutex
		work := func(context.Context, *Writer) error {
			mu.Lock()
			passes++
			mu.Unlock()
			return nil
		}
		c, _ := newCandidate(f, log, work, nil)
		c.d.OnTermEnd = func() {
			mu.Lock()
			ends++
			mu.Unlock()
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); c.Run(ctx) }()
		time.Sleep(12 * time.Second)
		mu.Lock()
		p, e := passes, ends
		mu.Unlock()
		if p == 0 || e < 1 {
			t.Errorf("passes %d, OnTermEnd calls %d: want the lost term's end reported", p, e)
		}
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = c.Shutdown(sctx)
		scancel()
		cancel()
		<-done
	})
}

// statsMembers records the stats of every heartbeat.
type statsMembers struct {
	mu    sync.Mutex
	stats [][]byte
}

func (m *statsMembers) Heartbeat(_ context.Context, mb core.Member) error {
	m.mu.Lock()
	m.stats = append(m.stats, mb.Stats)
	m.mu.Unlock()
	return nil
}
func (m *statsMembers) DeleteMember(context.Context, uuid.UUID) error { return nil }

func (m *statsMembers) last() ([]byte, int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.stats) == 0 {
		return nil, 0
	}
	return m.stats[len(m.stats)-1], len(m.stats)
}

// TestHeartbeatStats (#593 §3.5): members.stats is built per beat: the prober's object under
// "pulsusdb" while candidacy lasts; after an abdication for a wedged source only the wedged flag;
// with neither, NULL.
func TestHeartbeatStats(t *testing.T) {
	for _, withStats := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			m := &statsMembers{}
			self := core.Member{Instance: uuid.MustParse("01938a3b-0000-7000-8000-000000000001"), Name: "test", Version: "test", Roles: []string{"all"}}
			l := lease.New(f, core.JobAlertingLeader, self.Instance, params, lease.Options{Rand: func() float64 { return 0.5 }})
			d := Deps{Fenced: &fakeFenced{}, Members: m, Lease: l, Org: org, Self: self, HeartbeatEvery: time.Second}
			if withStats {
				d.PulsusDBStats = func() map[string]any { return map[string]any{"okAtMs": 5} }
			}
			c := New(d)
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() { defer close(done); c.Run(ctx) }()
			time.Sleep(2500 * time.Millisecond)
			synctest.Wait()
			s, n := m.last()
			if n < 3 {
				t.Errorf("%d heartbeats in 2.5 s at 1 s, want 3", n)
			}
			if withStats && string(s) != `{"pulsusdb":{"okAtMs":5}}` {
				t.Errorf("stats %s, want {\"pulsusdb\":{\"okAtMs\":5}}", s)
			}
			if !withStats && s != nil {
				t.Errorf("stats %s without a prober, want NULL", s)
			}
			if withStats {
				if err := c.Abdicate(context.Background(), AbdicateQuerySourceWedged); err != nil {
					t.Fatal(err)
				}
				time.Sleep(10 * time.Millisecond)
				synctest.Wait()
				if s, _ := m.last(); string(s) != `{"querySourceWedged":true}` {
					t.Errorf("stats %s after the abdication, want {\"querySourceWedged\":true}", s)
				}
			}
			cancel()
			<-done
		})
	}
}
