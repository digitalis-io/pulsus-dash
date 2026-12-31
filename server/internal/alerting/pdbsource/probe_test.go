package pdbsource_test

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The prober's tests (#593 §4.3).

// probeBinding is binding i of org at url.
func probeBinding(org core.OrgID, i int, url string) core.TenantBinding {
	return core.TenantBinding{OrgID: org, ID: uuid.NewMD5(uuid.Nil, []byte(fmt.Sprintf("%s/%d", org, i))),
		Slug: fmt.Sprintf("b%04d", i), DatasourceURL: url, Kind: "pulsusdb"}
}

// bindingSet is a settable Bindings source.
type bindingSet struct {
	mu sync.Mutex
	bs []core.TenantBinding
}

func (s *bindingSet) get() []core.TenantBinding {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]core.TenantBinding(nil), s.bs...)
}

func (s *bindingSet) set(bs []core.TenantBinding) {
	s.mu.Lock()
	s.bs = bs
	s.mu.Unlock()
}

func manyBindings(n int) []core.TenantBinding {
	out := make([]core.TenantBinding, n)
	for i := range out {
		out[i] = probeBinding(testOrg, i, "http://localhost:9")
	}
	return out
}

// recLog counts log records by message.
type recLog struct {
	mu   sync.Mutex
	msgs map[string]int
}

func (h *recLog) Enabled(context.Context, slog.Level) bool { return true }
func (h *recLog) Handle(_ context.Context, r slog.Record) error {
	h.mu.Lock()
	if h.msgs == nil {
		h.msgs = map[string]int{}
	}
	h.msgs[r.Message]++
	h.mu.Unlock()
	return nil
}
func (h *recLog) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *recLog) WithGroup(string) slog.Handler      { return h }
func (h *recLog) count(msg string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.msgs[msg]
}

// overCapacity is the value of dash_alerting_probe_over_capacity, or -1 when not registered.
func overCapacity(t *testing.T, reg *prometheus.Registry) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() == "dash_alerting_probe_over_capacity" && len(mf.GetMetric()) == 1 {
			return mf.GetMetric()[0].GetGauge().GetValue()
		}
	}
	return -1
}

// newProber builds a prober over o, failing the test on an error.
func newProber(t *testing.T, o pdbsource.ProberOptions) *pdbsource.Prober {
	t.Helper()
	if o.Health == nil {
		o.Health = pdbsource.NewHealth(time.Minute, time.Now)
	}
	if o.PGNow == nil {
		o.PGNow = time.Now
	}
	p, err := pdbsource.NewProber(o)
	if err != nil {
		t.Fatalf("NewProber: %v", err)
	}
	return p
}

// runProber runs p until the returned stop is called (also at cleanup).
func runProber(t *testing.T, p *pdbsource.Prober) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); p.Run(ctx) }()
	stop = sync.OnceFunc(func() { cancel(); <-done })
	t.Cleanup(stop)
	return stop
}

const runtimeInfoBody = `{"status":"success","data":{"rollupLevels":["raw"]}}`

// TestProberCoversEveryBinding (issue AC 2, T16-010): every binding of every organisation is
// probed in its own slot, in its organisation, at the probe priority; a binding added later is
// probed within the 1 s re-read and its phase. It runs in a synctest bubble, as TestProberScale
// does: a probe may come as late as the re-read and the whole phase after the binding was added, so
// on the host's clock any delay of a goroutine would count as the prober's.
func TestProberCoversEveryBinding(t *testing.T) {
	synctest.Test(t, testProberCoversEveryBinding)
}

func testProberCoversEveryBinding(t *testing.T) {
	const every = 200 * time.Millisecond
	type probe struct {
		rc *core.RequestCtx
		at time.Time
	}
	var mu sync.Mutex
	seen := map[string][]probe{}
	set := &bindingSet{}
	for i, org := range []core.OrgID{testOrg, otherOrg} {
		set.bs = append(set.bs, probeBinding(org, 2*i, "a"), probeBinding(org, 2*i+1, "b"))
	}
	p := newProber(t, pdbsource.ProberOptions{Bindings: set.get, Every: every, Timeout: every / 2,
		Registerer: prometheus.NewRegistry(),
		Call: func(_ context.Context, rc *core.RequestCtx) error {
			mu.Lock()
			defer mu.Unlock()
			seen[rc.Tenant.Binding.Slug] = append(seen[rc.Tenant.Binding.Slug], probe{rc, time.Now()})
			return nil
		}})
	start := time.Now()
	stop := runProber(t, p)
	// Added right after the first read: the longest wait there is.
	time.Sleep(time.Millisecond)
	added := probeBinding(otherOrg, 9, "c")
	set.set(append(set.get(), added))
	time.Sleep(time.Second + every)
	synctest.Wait()
	stop()
	if len(seen[added.Slug]) == 0 {
		t.Errorf("the added binding was not probed within %v", time.Second+every)
	}
	for _, b := range set.bs {
		ps := seen[b.Slug]
		// k·Every after a phase below Every: five in the first second.
		for k := 0; k < 5 && b != added; k++ {
			lo := time.Duration(k) * every
			if len(ps) <= k {
				t.Errorf("binding %s probed %d times, want at least 5", b.Slug, len(ps))
				break
			}
			if at := ps[k].at.Sub(start); at < lo || at >= lo+every {
				t.Errorf("binding %s: probe %d at %v, want in [%v, %v)", b.Slug, k, at, lo, lo+every)
			}
		}
		for _, pr := range ps {
			rc := pr.rc
			if rc.Org != b.OrgID || rc.Tenant.Org != b.OrgID || rc.Tenant.Binding != b || rc.Priority != core.PriorityAlertingProbe ||
				rc.RequestID != "alert/probe/"+b.Slug || !rc.Scope.IsFullTenant() || rc.Principal != core.SystemPrincipal || rc.Actor != core.SystemActor() {
				t.Errorf("binding %s: probe rc %+v", b.Slug, *rc)
				break
			}
		}
	}
}

// TestProberScale (review r3 #3): 1,500 bindings, every phase 0, all but one silent to the
// deadline: the reachable one is still probed on its grid, none missed; all 1,500 probes run at
// once (no queue); the gauge stays 0. It runs in a synctest bubble: the slots' timing is that of
// the prober's own schedule, not of the host's load (the probes of all 1,500 bindings fire at the
// same instants, so on a loaded host the reachable one's wake-up can lag by tens of ms).
func TestProberScale(t *testing.T) {
	synctest.Test(t, testProberScale)
}

func testProberScale(t *testing.T) {
	const n = 1500
	every, timeout := 150*time.Millisecond, 50*time.Millisecond
	set := &bindingSet{bs: manyBindings(n)}
	reachable := set.bs[0].Slug
	var inFlight, peak atomic.Int64
	var mu sync.Mutex
	var probes []time.Time
	reg := prometheus.NewRegistry()
	p := newProber(t, pdbsource.ProberOptions{Bindings: set.get, Every: every, Timeout: timeout, Rand: func() float64 { return 0 },
		Registerer: reg,
		Call: func(ctx context.Context, rc *core.RequestCtx) error {
			cur := inFlight.Add(1)
			defer inFlight.Add(-1)
			for {
				m := peak.Load()
				if cur <= m || peak.CompareAndSwap(m, cur) {
					break
				}
			}
			if rc.Tenant.Binding.Slug != reachable {
				<-ctx.Done()
				return &pulsusdb.Error{Kind: pulsusdb.KindTimeout, Sent: true}
			}
			mu.Lock()
			probes = append(probes, time.Now())
			mu.Unlock()
			pulsusdb.OnHeaders(ctx)(time.Now())
			select {
			case <-time.After(40 * time.Millisecond):
			case <-ctx.Done():
			}
			return nil
		}})
	stop := runProber(t, p)
	time.Sleep(11*every + every/2)
	stop()
	mu.Lock()
	defer mu.Unlock()
	if len(probes) < 11 {
		t.Fatalf("the reachable binding was probed %d times in %v, want ≥ 11 (k = 0…10)", len(probes), 11*every+every/2)
	}
	// The grid's start is estimated by the earliest probe less its k·Every (a late first probe
	// would otherwise shift every expectation); each probe k is on that grid within 30 ms.
	grid := probes[0]
	for k := 1; k <= 10; k++ {
		if g := probes[k].Add(-time.Duration(k) * every); g.Before(grid) {
			grid = g
		}
	}
	for k := 0; k <= 10; k++ {
		if d := probes[k].Sub(grid) - time.Duration(k)*every; d < -30*time.Millisecond || d > 30*time.Millisecond {
			t.Errorf("probe %d at %v, want %v ± 30 ms", k, probes[k].Sub(grid), time.Duration(k)*every)
		}
	}
	if m := peak.Load(); m != n {
		t.Errorf("peak in-flight probes %d, want %d", m, n)
	}
	if v := overCapacity(t, reg); v != 0 {
		t.Errorf("dash_alerting_probe_over_capacity = %v at %d bindings, want 0", v, n)
	}
}

// TestProberOverCapacity (#593 §4.3): above 1,500 bindings, one log per crossing and the gauge 1;
// back at the bound, the gauge 0.
func TestProberOverCapacity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		set := &bindingSet{bs: manyBindings(1501)}
		log := &recLog{}
		reg := prometheus.NewRegistry()
		p := newProber(t, pdbsource.ProberOptions{Bindings: set.get, Registerer: reg, Logger: slog.New(log),
			Call: func(context.Context, *core.RequestCtx) error { return nil }})
		stop := runProber(t, p)
		time.Sleep(2500 * time.Millisecond)
		synctest.Wait()
		if c := log.count("alerting_probe_over_capacity"); c != 1 {
			t.Errorf("%d alerting_probe_over_capacity logs over 3 reads of 1,501 bindings, want 1", c)
		}
		if v := overCapacity(t, reg); v != 1 {
			t.Errorf("gauge %v at 1,501 bindings, want 1", v)
		}
		set.set(manyBindings(1500))
		time.Sleep(1500 * time.Millisecond)
		synctest.Wait()
		if v := overCapacity(t, reg); v != 0 {
			t.Errorf("gauge %v at 1,500 bindings, want 0", v)
		}
		stop()
	})
}

// TestProbeSlotUnderSaturatedLane (review r4 #3): with both rule slots of the binding held by
// hanging rule queries, the probe still gets headers at once, through its reserved slot.
func TestProbeSlotUnderSaturatedLane(t *testing.T) {
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	var hanging atomic.Int32
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/status/runtimeinfo" {
			hanging.Add(1)
			defer hanging.Add(-1)
			select {
			case <-release:
			case <-r.Context().Done():
			}
			return
		}
		reply(w, 200, runtimeInfoBody)
	})
	c := pulsusdb.New(pulsusdb.Options{AlertingConcurrency: 2})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	for range 2 {
		go func() {
			if rs, err := c.Query(ctx, rcOf(u.URL), pulsusdb.InstantQuery{Query: "up", At: tick}); err == nil {
				_ = rs.Close()
			}
		}()
	}
	deadline := time.Now().Add(5 * time.Second)
	for hanging.Load() != 2 {
		if time.Now().After(deadline) {
			t.Fatal("the two rule queries never reached the upstream")
		}
		time.Sleep(5 * time.Millisecond)
	}
	h := pdbsource.NewHealth(time.Minute, time.Now)
	h.Record(pdbsource.OutcomeNoResponse)
	b := binding(u.URL)
	type result struct {
		headers time.Duration
		err     error
	}
	done := make(chan result, 4)
	p := newProber(t, pdbsource.ProberOptions{PulsusDB: c, Health: h, Bindings: func() []core.TenantBinding { return []core.TenantBinding{b} },
		Every: time.Second, Timeout: 500 * time.Millisecond, Rand: func() float64 { return 0 }, Registerer: prometheus.NewRegistry(),
		Call: func(ctx context.Context, rc *core.RequestCtx) error {
			start := time.Now()
			var headers time.Duration = -1
			inner := pulsusdb.OnHeaders(ctx)
			_, err := c.RuntimeInfo(pulsusdb.WithOnHeaders(ctx, func(at time.Time) {
				headers = time.Since(start)
				inner(at)
			}), rc)
			done <- result{headers, err}
			return err
		}})
	runProber(t, p)
	var r result
	select {
	case r = <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("no probe within 2 s")
	}
	if r.err != nil || r.headers < 0 || r.headers > 100*time.Millisecond {
		t.Errorf("probe: err %v, headers after %v; want headers within 100 ms", r.err, r.headers)
	}
	if _, ok := h.FailingSince(); ok {
		t.Error("the probe's answer did not clear the streak")
	}
	if n := hanging.Load(); n != 2 {
		t.Errorf("%d rule queries in flight after the probe, want 2 (both rule slots still held)", n)
	}
}

// TestProberOkAt (review r1 #2, r2 #2): okAtMs is the latest probe's header instant in Postgres
// time, with the offset taken when Stats is called; a later failing probe never advances it.
func TestProberOkAt(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		t0 := time.Now()
		var offset atomic.Int64
		offset.Store(int64(7 * time.Second))
		var aCalls atomic.Int32
		bs := []core.TenantBinding{probeBinding(testOrg, 0, "a"), probeBinding(testOrg, 1, "b"), probeBinding(testOrg, 2, "c")}
		p := newProber(t, pdbsource.ProberOptions{Bindings: func() []core.TenantBinding { return bs }, Rand: func() float64 { return 0 },
			PGNow: func() time.Time { return time.Now().Add(time.Duration(offset.Load())) }, Registerer: prometheus.NewRegistry(),
			Call: func(ctx context.Context, rc *core.RequestCtx) error {
				if rc.Tenant.Binding.Slug == "b0000" && aCalls.Add(1) == 1 {
					time.Sleep(time.Second)
					pulsusdb.OnHeaders(ctx)(time.Now())
					<-ctx.Done() // the body stalls to the deadline
					return &pulsusdb.Error{Kind: pulsusdb.KindTimeout, Sent: true, GotHeaders: true, Status: 200}
				}
				<-ctx.Done()
				return &pulsusdb.Error{Kind: pulsusdb.KindTimeout, Sent: true}
			}})
		stop := runProber(t, p)
		okAt := func() int64 {
			v, ok := p.Stats()["okAtMs"].(int64)
			if !ok {
				return -1
			}
			return v - t0.UnixMilli()
		}
		time.Sleep(6 * time.Second)
		if v := okAt(); v != 8000 {
			t.Errorf("okAtMs at 6 s = %d ms, want 8000 (headers at 1 s + offset 7 s)", v)
		}
		time.Sleep(14 * time.Second)
		if v := okAt(); v != 8000 {
			t.Errorf("okAtMs at 20 s = %d ms, want 8000 (no answer since)", v)
		}
		time.Sleep(20 * time.Second)
		offset.Store(int64(9 * time.Second))
		if v := okAt(); v != 10000 {
			t.Errorf("okAtMs at 40 s with offset 9 s = %d ms, want 10000", v)
		}
		// With the 7 s offset, at Postgres time 1 s + 7 s + 30.001 s the answer is older than Fresh.
		offset.Store(int64(7 * time.Second))
		pgNow := t0.Add(time.Second + 7*time.Second + 30*time.Second + time.Millisecond)
		if v := okAt() + t0.UnixMilli(); pgNow.UnixMilli()-v <= (30 * time.Second).Milliseconds() {
			t.Errorf("okAtMs %d is not older than 30 s at %d", v, pgNow.UnixMilli())
		}
		stop()
	})
}

// TestProbeHeadersThenBodyFails (review r2 #5): a probe whose 200 headers arrived and whose body is
// malformed is an answer: the streak clears and okAtMs is the header instant.
func TestProbeHeadersThenBodyFails(t *testing.T) {
	u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) { reply(w, 200, `{"status":"success","data":[`) })
	c := pulsusdb.New(pulsusdb.Options{})
	h := pdbsource.NewHealth(time.Minute, time.Now)
	h.Record(pdbsource.OutcomeNoResponse)
	fixed := time.UnixMilli(1767229200000)
	type result struct {
		at  time.Time
		err error
	}
	done := make(chan result, 4)
	p := newProber(t, pdbsource.ProberOptions{PulsusDB: c, Health: h, Bindings: func() []core.TenantBinding { return []core.TenantBinding{binding(u.URL)} },
		Every: time.Second, Timeout: 500 * time.Millisecond, Rand: func() float64 { return 0 }, Registerer: prometheus.NewRegistry(),
		Now: func() time.Time { return fixed }, PGNow: func() time.Time { return fixed },
		Call: func(ctx context.Context, rc *core.RequestCtx) error {
			var at time.Time
			inner := pulsusdb.OnHeaders(ctx)
			_, err := c.RuntimeInfo(pulsusdb.WithOnHeaders(ctx, func(t time.Time) { at = t; inner(t) }), rc)
			done <- result{at, err}
			return err
		}})
	runProber(t, p)
	var r result
	select {
	case r = <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("no probe within 2 s")
	}
	if o := pdbsource.Classify(r.err); o != pdbsource.OutcomeReached {
		t.Errorf("Classify(%v) = %d, want Reached", r.err, o)
	}
	if _, ok := h.FailingSince(); ok {
		t.Error("the streak survived the probe's headers")
	}
	if v, ok := p.Stats()["okAtMs"].(int64); !ok || v != r.at.UnixMilli() {
		t.Errorf("okAtMs = %v, want the header instant %d", p.Stats()["okAtMs"], r.at.UnixMilli())
	}
}

// TestProberOkAtAnswers (D3): any status is an answer; a transport error or a refused call is not.
func TestProberOkAtAnswers(t *testing.T) {
	cases := []struct {
		name string
		h    func(w http.ResponseWriter)
		kind string
		want bool
	}{
		{"503", func(w http.ResponseWriter) { reply(w, 503, `{"status":"error","errorType":"unavailable","error":"x"}`) }, "", true},
		{"401", func(w http.ResponseWriter) { reply(w, 401, `{"status":"error"}`) }, "", true},
		{"transport", hijack, "", false},
		{"config", func(w http.ResponseWriter) { reply(w, 200, runtimeInfoBody) }, "other", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) { tc.h(w) })
			b := binding(u.URL)
			if tc.kind != "" {
				b.Kind = tc.kind
			}
			c := pulsusdb.New(pulsusdb.Options{})
			done := make(chan error, 4)
			p := newProber(t, pdbsource.ProberOptions{PulsusDB: c, Bindings: func() []core.TenantBinding { return []core.TenantBinding{b} },
				Every: time.Second, Timeout: 500 * time.Millisecond, Rand: func() float64 { return 0 }, Registerer: prometheus.NewRegistry(),
				Call: func(ctx context.Context, rc *core.RequestCtx) error {
					_, err := c.RuntimeInfo(ctx, rc)
					done <- err
					return err
				}})
			stop := runProber(t, p)
			var probeErr error
			select {
			case probeErr = <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("no probe within 2 s")
			}
			stop()
			if _, got := p.Stats()["okAtMs"]; got != tc.want {
				t.Logf("probe error: %v", probeErr)
				t.Errorf("okAtMs present = %v, want %v (stats %v)", got, tc.want, p.Stats())
			}
		})
	}
}

// TestProberStats (#593 §3.5): failingSinceMs is the streak's start in Postgres time; no streak
// leaves it out; nothing at all is nil.
func TestProberStats(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := pdbsource.NewHealth(time.Minute, time.Now)
		set := &bindingSet{}
		p := newProber(t, pdbsource.ProberOptions{Health: h, Bindings: set.get, Rand: func() float64 { return 0 }, Registerer: prometheus.NewRegistry(),
			PGNow: func() time.Time { return time.Now().Add(7 * time.Second) },
			Call: func(ctx context.Context, _ *core.RequestCtx) error {
				pulsusdb.OnHeaders(ctx)(time.Now())
				return nil
			}})
		stop := runProber(t, p)
		start := time.Now()
		h.Record(pdbsource.OutcomeNoResponse)
		time.Sleep(20 * time.Second)
		s := p.Stats()
		if v, ok := s["failingSinceMs"].(int64); !ok || v != time.Now().Add(-13*time.Second).UnixMilli() || v != start.Add(7*time.Second).UnixMilli() {
			t.Errorf("failingSinceMs = %v, want T − 13 s = %d", s["failingSinceMs"], time.Now().Add(-13*time.Second).UnixMilli())
		}
		if _, ok := s["okAtMs"]; ok {
			t.Errorf("okAtMs %v without an answer", s["okAtMs"])
		}
		h.Reached(time.Now())
		if s := p.Stats(); s != nil {
			t.Errorf("Stats() = %v with no streak and no answer, want nil", s)
		}
		set.set([]core.TenantBinding{probeBinding(testOrg, 0, "a")})
		time.Sleep(1500 * time.Millisecond)
		s = p.Stats()
		if _, ok := s["okAtMs"].(int64); !ok {
			t.Errorf("okAtMs missing after an answer: %v", s)
		}
		if _, ok := s["failingSinceMs"]; ok {
			t.Errorf("failingSinceMs %v with no streak", s["failingSinceMs"])
		}
		stop()
	})
}
