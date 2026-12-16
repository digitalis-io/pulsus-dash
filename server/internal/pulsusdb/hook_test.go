package pulsusdb

import (
	"context"
	"errors"
	"net"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// hookLog records the times a header hook was called at.
type hookLog struct {
	mu  sync.Mutex
	at  []time.Time
	got chan struct{} // one value per call
}

func newHookLog() *hookLog { return &hookLog{got: make(chan struct{}, 16)} }

func (h *hookLog) hook(at time.Time) {
	h.mu.Lock()
	h.at = append(h.at, at)
	h.mu.Unlock()
	h.got <- struct{}{}
}

func (h *hookLog) times() []time.Time {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.at)
}

// awaitHook waits up to 2 s for the hook's next call: the handler writes the body only after it,
// so the hook must run before the body is read.
func (h *hookLog) awaitHook(r *http.Request) {
	select {
	case <-h.got:
	case <-r.Context().Done():
	case <-time.After(2 * time.Second):
	}
}

// TestOnHeaders (review r3 #7): the hook runs at every attempt's header receipt, on the client's
// clock, before the body is read, whatever happens to the call afterwards.
func TestOnHeaders(t *testing.T) {
	// A 503 at 1 s, then a 200 at 2 s.
	clk := newFakeClock()
	t0 := clk.Now()
	h := newHookLog()
	var n atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		k := n.Add(1)
		if k <= 20 {
			answer(200, okEmpty)(w, r)
			return
		}
		status, body := 503, `{"status":"error","errorType":"unavailable","error":"x"}`
		if k == 22 {
			status, body = 200, okEmpty
		}
		clk.Advance(time.Second)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = http.NewResponseController(w).Flush()
		h.awaitHook(r)
		_, _ = w.Write([]byte(body))
	})
	c := New(Options{Now: clk.Now, Sleep: (&sleeps{}).sleep, Jitter: func() float64 { return 0.5 }})
	for range 20 {
		if err := budgetCall(t, c, ctxWithin(t, 10*time.Second), u); err != nil {
			t.Fatalf("warm-up: %v", err)
		}
	}
	if err := budgetCall(t, c, WithOnHeaders(ctxWithin(t, 10*time.Second), h.hook), u); err != nil {
		t.Errorf("503 then 200: %v", err)
	}
	got := h.times()
	if len(got) != 2 || got[0].Sub(t0) != time.Second || got[1].Sub(t0) != 2*time.Second {
		t.Errorf("hook at %v, want at 1 s and 2 s", got)
	}

	// A 200 whose body blocks: the hook runs once, then the caller cancels.
	h = newHookLog()
	stall := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(200)
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() {
		select {
		case <-h.got:
			cancel()
		case <-ctx.Done():
		}
	}()
	_, err := New(Options{}).Series(WithOnHeaders(ctx, h.hook), rcFor(testBinding(stall.URL)), labelsQuery())
	if !errors.Is(err, context.Canceled) {
		t.Errorf("body blocked, then cancelled: err %v, want context.Canceled", err)
	}
	if n := len(h.times()); n != 1 {
		t.Errorf("body blocked, then cancelled: hook called %d times, want 1", n)
	}

	// Transport errors only: never.
	h = newHookLog()
	reset := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		conn, _, err := http.NewResponseController(w).Hijack()
		if err == nil {
			_ = conn.(*net.TCPConn).SetLinger(0)
			_ = conn.Close()
		}
	})
	if err := budgetCall(t, New(Options{}), WithOnHeaders(ctxWithin(t, 5*time.Second), h.hook), reset); kindOf(err) != KindUnreachable {
		t.Errorf("transport error: err %v, want KindUnreachable", err)
	}
	if n := len(h.times()); n != 0 {
		t.Errorf("transport errors: hook called %d times, want 0", n)
	}
	if OnHeaders(context.Background()) != nil {
		t.Error("OnHeaders of a ctx without a hook is not nil")
	}
	if OnHeaders(WithOnHeaders(context.Background(), h.hook)) == nil {
		t.Error("OnHeaders lost the hook")
	}
}
