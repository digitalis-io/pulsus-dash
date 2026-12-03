package pulsusdb

import (
	"context"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// alertingRC is rcFor with the alerting priority.
func alertingRC(b core.TenantBinding) *core.RequestCtx {
	rc := rcFor(b)
	rc.Priority = core.PriorityAlerting
	return rc
}

const vectorBody = `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"job":"a"},"value":[1767229200,"1"]}]}}`

// TestAlertingLane (T06 §4.10 amended): the alerting lane has its own slots per binding; a call
// waits for a slot until its context ends (never KindBusy), and is sent once one frees.
func TestAlertingLane(t *testing.T) {
	release := make(chan struct{}, 8)
	var received atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		received.Add(1)
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(vectorBody))
	})
	c := New(Options{AlertingConcurrency: 2, TenantConcurrency: 16})
	b := testBinding(u.URL)
	q := InstantQuery{Query: "up", At: time.UnixMilli(1767229200000)}
	type res struct {
		err error
		at  time.Time
	}
	call := func(ctx context.Context) <-chan res {
		ch := make(chan res, 1)
		go func() {
			rs, err := c.Query(ctx, alertingRC(b), q)
			if err == nil {
				_ = rs.Close()
			}
			ch <- res{err, time.Now()}
		}()
		return ch
	}
	held1, held2 := call(ctxWithin(t, 10*time.Second)), call(ctxWithin(t, 10*time.Second))
	waitUntil(t, func() bool { return received.Load() == 2 })
	start := time.Now()
	third := call(ctxWithin(t, 10*time.Second))
	time.Sleep(150 * time.Millisecond)
	if n := received.Load(); n != 2 {
		t.Fatalf("%d requests received while 2 slots are held, want 2 (the third waits)", n)
	}
	select {
	case r := <-third:
		t.Fatalf("third returned %v after %v while waiting for a slot", r.err, time.Since(start))
	default:
	}
	release <- struct{}{}
	waitUntil(t, func() bool { return received.Load() == 3 })
	release <- struct{}{}
	release <- struct{}{}
	for _, ch := range []<-chan res{held1, held2, third} {
		if r := <-ch; r.err != nil {
			t.Errorf("call: %v, want sent once a slot freed", r.err)
		}
	}
	// With every slot held, a call whose deadline passes first is KindTimeout, never busy.
	received.Store(0)
	h1, h2 := call(ctxWithin(t, 10*time.Second)), call(ctxWithin(t, 10*time.Second))
	waitUntil(t, func() bool { return received.Load() == 2 })
	start = time.Now()
	r := <-call(ctxWithin(t, 300*time.Millisecond))
	if d := r.at.Sub(start); kindOf(r.err) != KindTimeout || d < 250*time.Millisecond {
		t.Errorf("deadline while waiting: %v after %v, want KindTimeout after ~300 ms", r.err, d)
	}
	release <- struct{}{}
	release <- struct{}{}
	<-h1
	<-h2
}

// waitUntil polls cond for up to 5 s.
func waitUntil(t *testing.T, cond func() bool) {
	t.Helper()
	end := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(end) {
			t.Fatal("condition not met within 5 s")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestRetryBudgetPerClass (T16-010): board retries never use up the alerting class's budget.
func TestRetryBudgetPerClass(t *testing.T) {
	var fail atomic.Bool
	var n atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		n.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if fail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"status":"error","errorType":"unavailable","error":"x"}`))
			return
		}
		_, _ = w.Write([]byte(vectorBody))
	})
	s := &sleeps{}
	clk := newFakeClock()
	c := New(Options{Now: clk.Now, Sleep: s.sleep, Jitter: func() float64 { return 0.5 }})
	b := testBinding(u.URL)
	query := func(rc *core.RequestCtx) (int, error) {
		before := n.Load()
		rs, err := c.Query(ctxWithin(t, 10*time.Second), rc, InstantQuery{Query: "up", At: time.UnixMilli(1767229200000)})
		if err == nil {
			_ = rs.Close()
		}
		return int(n.Load() - before), err
	}
	for range 30 {
		if _, err := query(alertingRC(b)); err != nil {
			t.Fatal(err)
		}
	}
	for range 30 {
		if _, err := query(rcFor(b)); err != nil {
			t.Fatal(err)
		}
	}
	fail.Store(true)
	exhausted := false
	for range 50 {
		if attempts, _ := query(rcFor(b)); attempts == 1 {
			exhausted = true
			break
		}
	}
	if !exhausted {
		t.Fatal("interactive 503s never exhausted the interactive budget")
	}
	attempts, err := query(alertingRC(b))
	if kindOf(err) != KindUnavailable || attempts != 3 {
		t.Errorf("alerting 503 after the interactive budget ran out: %v after %d attempts; want KindUnavailable after 3", err, attempts)
	}
}
