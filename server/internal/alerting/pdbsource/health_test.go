package pdbsource_test

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// rcOf is an alerting request context on the test binding at url.
func rcOf(url string) *core.RequestCtx {
	b := binding(url)
	return &core.RequestCtx{Org: testOrg, Actor: core.LocalActor(), Tenant: core.TenantCtx{Org: testOrg, Binding: b},
		Principal: core.LocalPrincipal, Scope: core.FullTenantScope(), Priority: core.PriorityAlerting, RequestID: "t"}
}

// clock is a settable test clock.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func newClock() *clock { return &clock{t: time.UnixMilli(1767229200000)} }

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Set(t time.Time) {
	c.mu.Lock()
	c.t = t
	c.mu.Unlock()
}

// TestClassify (ADR-0073 §8): an answer is headers of any status; a sent call without headers is
// no response; everything else says nothing.
func TestClassify(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want pdbsource.Outcome
	}{
		{"nil", nil, pdbsource.OutcomeReached},
		{"sent, no headers", &pulsusdb.Error{Kind: pulsusdb.KindUnreachable, Sent: true}, pdbsource.OutcomeNoResponse},
		{"headers, status 0", &pulsusdb.Error{Kind: pulsusdb.KindUnreachable, Sent: true, GotHeaders: true}, pdbsource.OutcomeReached},
		{"401", &pulsusdb.Error{Kind: pulsusdb.KindUnauthorised, Status: 401, Sent: true, GotHeaders: true}, pdbsource.OutcomeReached},
		{"busy", pulsusdb.NewError(pulsusdb.KindBusy), pdbsource.OutcomeNone},
		{"config", pulsusdb.NewError(pulsusdb.KindConfig), pdbsource.OutcomeNone},
		{"cancelled", context.Canceled, pdbsource.OutcomeNone},
		{"plan", &pdbsource.PlanError{Ref: "A", Key: "rule.binding.org"}, pdbsource.OutcomeNone},
	}
	for _, c := range cases {
		if got := pdbsource.Classify(c.err); got != c.want {
			t.Errorf("%s: Classify = %d, want %d", c.name, got, c.want)
		}
		wrapped := &pdbsource.QueryError{Ref: "A", At: tick, Err: c.err}
		if c.err != nil {
			if got := pdbsource.Classify(fmt.Errorf("x: %w", wrapped)); got != c.want {
				t.Errorf("%s (wrapped): Classify = %d, want %d", c.name, got, c.want)
			}
		}
	}
}

// warmClient is a client whose retry budget allows retries: 20 answered queries to u first.
func warmClient(t *testing.T, u *upstream) *pulsusdb.Client {
	t.Helper()
	c := pulsusdb.New(pulsusdb.Options{Sleep: func(context.Context, time.Duration) error { return nil }})
	for range 20 {
		rs, err := c.Query(ctxWithin(t, 5*time.Second), rcOf(u.URL), pulsusdb.InstantQuery{Query: "up", At: tick})
		if err != nil {
			t.Fatalf("warm-up: %v", err)
		}
		_ = rs.Close()
	}
	return c
}

// hijack closes the request's connection without a response.
func hijack(w http.ResponseWriter) {
	conn, _, err := http.NewResponseController(w).Hijack()
	if err == nil {
		_ = conn.(*net.TCPConn).SetLinger(0)
		_ = conn.Close()
	}
}

// TestHealth503ThenTransport (review r1 #1): a call whose 503 headers arrived and whose retry then
// lost its connection is an answer: the hook clears the streak and the call end records nothing.
func TestHealth503ThenTransport(t *testing.T) {
	clk := newClock()
	t0 := clk.Now()
	h := pdbsource.NewHealth(time.Minute, clk.Now)
	h.Record(pdbsource.OutcomeNoResponse)
	if s, ok := h.FailingSince(); !ok || !s.Equal(t0) {
		t.Fatalf("FailingSince = %v, %v after a no response at 0 s, want 0 s", s, ok)
	}
	var n atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		switch k := n.Add(1); {
		case k <= 20:
			reply(w, 200, emptyVector)
		case k == 21:
			reply(w, 503, `{"status":"error","errorType":"unavailable","error":"x"}`)
		default:
			hijack(w)
		}
	})
	c := warmClient(t, u)
	clk.Set(t0.Add(30 * time.Second))
	_, err := c.Query(pulsusdb.WithOnHeaders(ctxWithin(t, 5*time.Second), h.Reached), rcOf(u.URL), pulsusdb.InstantQuery{Query: "up", At: tick})
	var e *pulsusdb.Error
	if !errors.As(err, &e) || e.Kind != pulsusdb.KindUnreachable {
		t.Fatalf("err %v, want KindUnreachable", err)
	}
	if o := pdbsource.Classify(err); o != pdbsource.OutcomeReached {
		t.Errorf("Classify = %d, want Reached", o)
	}
	h.Record(pdbsource.Classify(err))
	if _, ok := h.FailingSince(); ok {
		t.Error("the streak survived the 503's headers")
	}
	clk.Set(t0.Add(61 * time.Second))
	if _, _, ok := h.Partitioned(); ok {
		t.Error("partitioned at 61 s after an answer at 30 s")
	}
}

// TestHeadersThenCancel (review r3 #7): headers received and the call then cancelled count as an
// answer at receipt: the streak clears and the generation moves.
func TestHeadersThenCancel(t *testing.T) {
	clk := newClock()
	t0 := clk.Now()
	h := pdbsource.NewHealth(time.Minute, clk.Now)
	h.Record(pdbsource.OutcomeNoResponse)
	clk.Set(t0.Add(30 * time.Second))
	h.Record(pdbsource.OutcomeNoResponse)
	clk.Set(t0.Add(61 * time.Second))
	_, g, ok := h.Partitioned()
	if !ok {
		t.Fatal("not partitioned at 61 s")
	}
	sent := make(chan struct{})
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(200)
		_ = http.NewResponseController(w).Flush()
		close(sent)
		<-r.Context().Done()
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	go func() {
		<-sent
		time.Sleep(50 * time.Millisecond)
		cancel()
	}()
	_, err := pulsusdb.New(pulsusdb.Options{}).Query(pulsusdb.WithOnHeaders(ctx, h.Reached), rcOf(u.URL), pulsusdb.InstantQuery{Query: "up", At: tick})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err %v, want context.Canceled", err)
	}
	if o := pdbsource.Classify(err); o != pdbsource.OutcomeNone {
		t.Errorf("Classify = %d, want None", o)
	}
	h.Record(pdbsource.Classify(err))
	if _, ok := h.FailingSince(); ok {
		t.Error("the streak survived headers received before the cancel")
	}
	if h.Still(g) {
		t.Error("Still(g) after headers were received")
	}
}

// TestHealthWindow (issue scope 3): partitioned when no answer for 60 s with a no response in it.
func TestHealthWindow(t *testing.T) {
	clk := newClock()
	t0 := clk.Now()
	at := func(s float64) { clk.Set(t0.Add(time.Duration(s * float64(time.Second)))) }
	h := pdbsource.NewHealth(time.Minute, clk.Now)
	for _, s := range []float64{0, 30, 59} {
		at(s)
		h.Record(pdbsource.OutcomeNoResponse)
	}
	if _, _, ok := h.Partitioned(); ok {
		t.Error("partitioned at 59 s")
	}
	at(61)
	since, g, ok := h.Partitioned()
	if !ok || !since.Equal(t0) {
		t.Fatalf("Partitioned at 61 s = (%v, %d, %v), want (0 s, g, true)", since, g, ok)
	}
	if !h.Still(g) {
		t.Error("Still(g) false while partitioned with g unchanged")
	}
	at(62)
	h.Reached(clk.Now())
	if _, _, ok := h.Partitioned(); ok {
		t.Error("partitioned after an answer at 62 s")
	}
	if h.Still(g) {
		t.Error("Still(g) after an answer")
	}
	at(63)
	h.Record(pdbsource.OutcomeNoResponse)
	at(64)
	h.Record(pdbsource.OutcomeReached)
	h.Record(pdbsource.OutcomeNone)
	if s, ok := h.FailingSince(); !ok || !s.Equal(t0.Add(63*time.Second)) {
		t.Errorf("FailingSince = %v, %v; want 63 s (Record(Reached) and Record(None) change nothing)", s, ok)
	}
	at(130)
	if _, _, ok := h.Partitioned(); ok {
		t.Error("partitioned at 130 s with the last no response at 63 s")
	}

	one := pdbsource.NewHealth(time.Minute, clk.Now)
	at(0)
	one.Record(pdbsource.OutcomeNoResponse)
	at(121)
	if _, _, ok := one.Partitioned(); ok {
		t.Error("partitioned at 121 s after one no response at 0 s")
	}
}
