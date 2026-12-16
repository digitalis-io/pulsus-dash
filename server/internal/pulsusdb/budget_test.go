package pulsusdb

import (
	"context"
	"net/http"
	"strings"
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

// TestClassTransports (T16-010): each class has its own connection pool. With the interactive
// class's per-host connections all held by hung board queries across bindings on one host, an
// alerting query still completes; with more alerting queries hung than that cap, a board query
// still completes.
func TestClassTransports(t *testing.T) {
	release := make(chan struct{})
	// hung counts the hanging calls per phase: a call of the first phase still in flight never
	// counts towards the second.
	var hung [2]atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if q := r.Form.Get("query"); strings.HasPrefix(q, "hang") {
			hung[q[len(q)-1]-'0'].Add(1)
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(vectorBody))
	})
	t.Cleanup(func() { close(release) })
	ids := []byte{0x10, 0x11, 0x12, 0x13, 0x14}
	binding := func(i int) core.TenantBinding {
		b := testBinding(u.URL)
		b.ID[15] = ids[i]
		return b
	}
	at := time.UnixMilli(1767229200000)
	run := func(c *Client, ctx context.Context, rc *core.RequestCtx, q string) error {
		rs, err := c.Query(ctx, rc, InstantQuery{Query: q, At: at})
		if err == nil {
			_ = rs.Close()
		}
		return err
	}
	saturate := func(c *Client, n, bindings int, alerting bool, phase string) context.CancelFunc {
		ctx, cancel := context.WithCancel(context.Background())
		for i := range n {
			rc := rcFor(binding(i % bindings))
			if alerting {
				rc.Priority = core.PriorityAlerting
			}
			go func() { _ = run(c, ctx, rc, "hang"+phase) }()
		}
		return cancel
	}

	// Board queries: 5 bindings × 16 slots = 80 calls for 64 connections.
	c := New(Options{})
	stop := saturate(c, 80, 5, false, "0")
	waitUntil(t, func() bool { return hung[0].Load() == interactiveConnsPerHost })
	time.Sleep(100 * time.Millisecond)
	if n := hung[0].Load(); n != interactiveConnsPerHost {
		t.Fatalf("%d board queries reached the upstream, want the %d-connection cap", n, interactiveConnsPerHost)
	}
	arc := rcFor(binding(0))
	arc.Priority = core.PriorityAlerting
	if err := run(c, ctxWithin(t, 2*time.Second), arc, "tick"); err != nil {
		t.Errorf("alerting query with the board pool saturated: %v", err)
	}
	stop()

	// Alerting queries: 3 bindings × 32 slots = 96 hung, more than the interactive cap.
	c = New(Options{})
	stop = saturate(c, 96, 3, true, "1")
	waitUntil(t, func() bool { return hung[1].Load() == 96 })
	if err := run(c, ctxWithin(t, 2*time.Second), rcFor(binding(0)), "board"); err != nil {
		t.Errorf("board query with 96 alerting queries hung: %v", err)
	}
	stop()
}

// backtestRC is rcFor with the backtest priority.
func backtestRC(b core.TenantBinding) *core.RequestCtx {
	rc := rcFor(b)
	rc.Priority = core.PriorityBacktest
	return rc
}

// TestBacktestNeverAlertingLane (T16-010, #578 §4.5): a backtest call is served in the interactive
// lane and budget, never the alerting one. (a) With every alerting slot held it is sent at once;
// (b) with every interactive slot held it is KindBusy after about 50 ms; (c) with the interactive
// budget spent a 503 is not retried, while an alerting call still retries.
func TestBacktestNeverAlertingLane(t *testing.T) {
	release := make(chan struct{})
	var fail atomic.Bool
	var hung, n atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		if strings.HasPrefix(r.Form.Get("query"), "hang") {
			hung.Add(1)
			select {
			case <-release:
			case <-r.Context().Done():
			}
		}
		w.Header().Set("Content-Type", "application/json")
		if fail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"status":"error","errorType":"unavailable","error":"x"}`))
			return
		}
		_, _ = w.Write([]byte(vectorBody))
	})
	t.Cleanup(func() { close(release) })
	at := time.UnixMilli(1767229200000)
	run := func(c *Client, ctx context.Context, rc *core.RequestCtx, q string) error {
		rs, err := c.Query(ctx, rc, InstantQuery{Query: q, At: at})
		if err == nil {
			_ = rs.Close()
		}
		return err
	}
	b := testBinding(u.URL)

	// (a) Every alerting slot held.
	c := New(Options{AlertingConcurrency: 4, TenantConcurrency: 4})
	ctx, cancel := context.WithCancel(context.Background())
	for range 4 {
		go func() { _ = run(c, ctx, alertingRC(b), "hang") }()
	}
	waitUntil(t, func() bool { return hung.Load() == 4 })
	start := time.Now()
	if err := run(c, ctxWithin(t, 2*time.Second), backtestRC(b), "up"); err != nil || time.Since(start) > time.Second {
		t.Errorf("backtest with the alerting lane full: %v after %v, want sent at once", err, time.Since(start))
	}
	cancel()

	// (b) Every interactive slot held.
	hung.Store(0)
	c = New(Options{AlertingConcurrency: 4, TenantConcurrency: 4})
	ctx, cancel = context.WithCancel(context.Background())
	for range 4 {
		go func() { _ = run(c, ctx, rcFor(b), "hang") }()
	}
	waitUntil(t, func() bool { return hung.Load() == 4 })
	start = time.Now()
	err := run(c, ctxWithin(t, 2*time.Second), backtestRC(b), "up")
	if d := time.Since(start); kindOf(err) != KindBusy || d < 40*time.Millisecond || d > time.Second {
		t.Errorf("backtest with the interactive lane full: %v after %v, want KindBusy after ~50 ms", err, d)
	}
	cancel()

	// (c) The retry budgets.
	s := &sleeps{}
	clk := newFakeClock()
	c = New(Options{Now: clk.Now, Sleep: s.sleep, Jitter: func() float64 { return 0.5 }})
	query := func(rc *core.RequestCtx) (int, error) {
		before := n.Load()
		err := run(c, ctxWithin(t, 10*time.Second), rc, "up")
		return int(n.Load() - before), err
	}
	for range 30 {
		if _, err := query(alertingRC(b)); err != nil {
			t.Fatal(err)
		}
		if _, err := query(rcFor(b)); err != nil {
			t.Fatal(err)
		}
	}
	fail.Store(true)
	exhausted := false
	for range 50 {
		if attempts, _ := query(backtestRC(b)); attempts == 1 {
			exhausted = true
			break
		}
	}
	if !exhausted {
		t.Fatal("backtest 503s never exhausted their budget")
	}
	if attempts, _ := query(rcFor(b)); attempts != 1 {
		t.Errorf("interactive 503 after the backtests spent the budget: %d attempts, want 1 (one budget)", attempts)
	}
	if attempts, err := query(alertingRC(b)); kindOf(err) != KindUnavailable || attempts != 3 {
		t.Errorf("alerting 503 after the backtest budget ran out: %v after %d attempts; want 3", err, attempts)
	}
}

// probeRC is rcFor with the alerting probe priority.
func probeRC(b core.TenantBinding) *core.RequestCtx {
	rc := rcFor(b)
	rc.Priority = core.PriorityAlertingProbe
	return rc
}

// TestProbeSlotReserved (#593 §3.1, T16-010): the probe priority has one reserved slot per binding
// in the alerting lane, for runtimeinfo only; rule queries never take it and probes never take a
// rule slot; a backtest keeps the interactive lane.
func TestProbeSlotReserved(t *testing.T) {
	gates := map[string]chan struct{}{"/api/v1/query": make(chan struct{}, 8), "/api/v1/status/runtimeinfo": make(chan struct{}, 8)}
	var queries, probes atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/query" {
			queries.Add(1)
		} else {
			probes.Add(1)
		}
		select {
		case <-gates[r.URL.Path]:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/query" {
			_, _ = w.Write([]byte(vectorBody))
			return
		}
		_, _ = w.Write([]byte(`{"status":"success","data":{"rollupLevels":[]}}`))
	})
	c := New(Options{AlertingConcurrency: 1, TenantConcurrency: 1})
	b := testBinding(u.URL)
	q := InstantQuery{Query: "up", At: time.UnixMilli(1767229200000)}
	run := func(ctx context.Context, rc *core.RequestCtx, probe bool) <-chan error {
		ch := make(chan error, 1)
		go func() {
			if probe {
				_, err := c.RuntimeInfo(ctx, rc)
				ch <- err
				return
			}
			rs, err := c.Query(ctx, rc, q)
			if err == nil {
				_ = rs.Close()
			}
			ch <- err
		}()
		return ch
	}

	// Any route but runtimeinfo with the probe priority: KindConfig, no request.
	if err := <-run(ctxWithin(t, 5*time.Second), probeRC(b), false); kindOf(err) != KindConfig {
		t.Errorf("Query with the probe priority: err %v, want KindConfig", err)
	}
	if n := queries.Load(); n != 0 {
		t.Errorf("%d query requests with the probe priority, want 0", n)
	}

	// Two probes on one binding: the second waits for the first.
	p1 := run(ctxWithin(t, 10*time.Second), probeRC(b), true)
	waitUntil(t, func() bool { return probes.Load() == 1 })
	p2 := run(ctxWithin(t, 10*time.Second), probeRC(b), true)
	time.Sleep(150 * time.Millisecond)
	if n := probes.Load(); n != 1 {
		t.Fatalf("%d probe requests while the probe slot is held, want 1", n)
	}

	// The probe slot held: a rule query takes its own slot; with the rule slot held too, the next
	// rule query waits (it never takes the probe slot); a probe never needs a rule slot.
	r1 := run(ctxWithin(t, 10*time.Second), alertingRC(b), false)
	waitUntil(t, func() bool { return queries.Load() == 1 })
	r2 := run(ctxWithin(t, 10*time.Second), alertingRC(b), false)
	time.Sleep(150 * time.Millisecond)
	if n := queries.Load(); n != 1 {
		t.Fatalf("%d rule queries while the rule slot and the probe slot are held, want 1", n)
	}

	// A backtest with the probe slot held: sent in the interactive lane, never KindConfig.
	gates["/api/v1/query"] <- struct{}{}
	if err := <-r1; err != nil {
		t.Errorf("held rule query: %v", err)
	}
	waitUntil(t, func() bool { return queries.Load() == 2 })
	bt := run(ctxWithin(t, 10*time.Second), backtestRC(b), false)
	waitUntil(t, func() bool { return queries.Load() == 3 })
	// The interactive lane's single slot is now held by the backtest: another interactive call is
	// busy, so the backtest is in that lane.
	if err := <-run(ctxWithin(t, 5*time.Second), rcFor(b), false); kindOf(err) != KindBusy {
		t.Errorf("interactive call beside the backtest: err %v, want KindBusy", err)
	}
	gates["/api/v1/query"] <- struct{}{}
	gates["/api/v1/query"] <- struct{}{}
	for name, ch := range map[string]<-chan error{"second rule query": r2, "backtest": bt} {
		if err := <-ch; err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	gates["/api/v1/status/runtimeinfo"] <- struct{}{}
	waitUntil(t, func() bool { return probes.Load() == 2 })
	gates["/api/v1/status/runtimeinfo"] <- struct{}{}
	for _, ch := range []<-chan error{p1, p2} {
		if err := <-ch; err != nil {
			t.Errorf("probe: %v", err)
		}
	}
}
