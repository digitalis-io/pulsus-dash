package lease

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

// startWithMetrics is start with the lease metrics registered on a fresh registry.
func startWithMetrics(t *testing.T, f *fakeStore) (*harness, *prometheus.Registry) {
	t.Helper()
	reg := prometheus.NewRegistry()
	m, err := NewMetrics(reg)
	if err != nil {
		t.Fatalf("NewMetrics: %v", err)
	}
	h := &harness{f: f, log: &logs{}, done: make(chan struct{})}
	h.l = New(f, testKey, testHolder, defaultParams, Options{Rand: func() float64 { return 0.5 }, Logger: slog.New(h.log), Metrics: m})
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
				h.terms = append(h.terms, tm)
				h.mu.Unlock()
			}
		}
	}()
	return h, reg
}

// gauge reads one unlabelled metric's value from reg (-1 when absent).
func metricValue(t *testing.T, reg *prometheus.Registry, name string, labels ...string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
	metrics:
		for _, m := range mf.GetMetric() {
			for i := 0; i+1 < len(labels); i += 2 {
				found := false
				for _, lp := range m.GetLabel() {
					if lp.GetName() == labels[i] && lp.GetValue() == labels[i+1] {
						found = true
					}
				}
				if !found {
					continue metrics
				}
			}
			switch {
			case m.GetGauge() != nil:
				return m.GetGauge().GetValue()
			case m.GetCounter() != nil:
				return m.GetCounter().GetValue()
			case m.GetHistogram() != nil:
				return float64(m.GetHistogram().GetSampleCount())
			}
		}
	}
	return -1
}

// TestLeaseMetrics (#580, ADR-0073 §11): the six lease metrics follow the term: leader and fencing
// while leading, a change per acquisition and per end with its reason (every reason exported from
// zero), a renewal histogram, the rejected fenced writes and the clock offset.
func TestLeaseMetrics(t *testing.T) {
	t.Run("acquire-renew-fenced", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			f.sample = func(context.Context) (time.Time, time.Time, time.Time, error) {
				n := time.Now()
				return n, n, n.Add(1500 * time.Millisecond), nil
			}
			h, reg := startWithMetrics(t, f)
			for range 6 {
				time.Sleep(time.Second)
				h.l.Progress()
			}
			for _, r := range []string{"acquired", "lost", "released", "fenced", "yielded", "refused"} {
				if v := metricValue(t, reg, "dash_alerting_leader_changes_total", "reason", r); v < 0 {
					t.Errorf("dash_alerting_leader_changes_total{reason=%q} not exported", r)
				}
			}
			if v := metricValue(t, reg, "dash_alerting_leader"); v != 1 {
				t.Errorf("dash_alerting_leader = %v while leading, want 1", v)
			}
			if v := metricValue(t, reg, "dash_alerting_lease_fencing"); v != 1 {
				t.Errorf("dash_alerting_lease_fencing = %v, want the token 1", v)
			}
			if v := metricValue(t, reg, "dash_alerting_leader_changes_total", "reason", "acquired"); v != 1 {
				t.Errorf("changes{acquired} = %v, want 1", v)
			}
			if v := metricValue(t, reg, "dash_alerting_lease_renew_seconds"); v != 1 {
				t.Errorf("dash_alerting_lease_renew_seconds count = %v after 6 s, want 1 (the renewal at 5 s)", v)
			}
			if v := metricValue(t, reg, "dash_alerting_clock_offset_seconds"); v != 1.5 {
				t.Errorf("dash_alerting_clock_offset_seconds = %v, want 1.5", v)
			}
			fe, _ := h.l.Current()
			h.l.RejectedWrite(fe)
			h.l.RejectedWrite(fe)
			synctest.Wait()
			if v := metricValue(t, reg, "dash_alerting_fenced_writes_rejected_total"); v != 2 {
				t.Errorf("dash_alerting_fenced_writes_rejected_total = %v, want 2", v)
			}
			if v := metricValue(t, reg, "dash_alerting_leader_changes_total", "reason", "fenced"); v != 1 {
				t.Errorf("changes{fenced} = %v, want 1", v)
			}
			if v := metricValue(t, reg, "dash_alerting_leader"); v != 0 {
				t.Errorf("dash_alerting_leader = %v after the step-down, want 0", v)
			}
			if v := metricValue(t, reg, "dash_alerting_lease_fencing"); v != 0 {
				t.Errorf("dash_alerting_lease_fencing = %v after the step-down, want 0", v)
			}
			h.stop(t)
		})
	})

	t.Run("release", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			f := newFake()
			h, reg := startWithMetrics(t, f)
			time.Sleep(time.Second)
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			if err := h.l.Release(rctx); err != nil {
				t.Errorf("Release: %v", err)
			}
			cancel()
			synctest.Wait()
			if v := metricValue(t, reg, "dash_alerting_leader_changes_total", "reason", "released"); v != 1 {
				t.Errorf("changes{released} = %v, want 1", v)
			}
			if v := metricValue(t, reg, "dash_alerting_leader"); v != 0 {
				t.Errorf("dash_alerting_leader = %v after Release, want 0", v)
			}
			h.stop(t)
		})
	})

	t.Run("names", func(t *testing.T) {
		reg := prometheus.NewRegistry()
		if _, err := NewMetrics(reg); err != nil {
			t.Fatal(err)
		}
		n, err := testutil.GatherAndCount(reg)
		if err != nil {
			t.Fatal(err)
		}
		mfs, _ := reg.Gather()
		var names []string
		for _, mf := range mfs {
			names = append(names, mf.GetName())
		}
		want := "dash_alerting_clock_offset_seconds dash_alerting_fenced_writes_rejected_total dash_alerting_leader dash_alerting_leader_changes_total dash_alerting_lease_fencing dash_alerting_lease_renew_seconds"
		if got := strings.Join(names, " "); got != want || n == 0 {
			t.Errorf("registered %q (%d series), want %q", got, n, want)
		}
	})
}

// onAcquired is a slog handler that runs fn once, synchronously, when the lease logs its
// acquisition: the moment between installing the term and the code after its log line.
type onAcquired struct {
	once sync.Once
	fn   func()
}

func (h *onAcquired) Enabled(context.Context, slog.Level) bool { return true }
func (h *onAcquired) Handle(_ context.Context, r slog.Record) error {
	if r.Message != "alerting_leadership" {
		return nil
	}
	acquired := false
	r.Attrs(func(a slog.Attr) bool {
		if a.Key == "reason" && a.Value.String() == string(ReasonAcquired) {
			acquired = true
		}
		return true
	})
	if acquired {
		h.once.Do(h.fn)
	}
	return nil
}
func (h *onAcquired) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *onAcquired) WithGroup(string) slog.Handler      { return h }

// TestLeaseMetricsAcquireRefuseOverlap (#580 code review r1 #1): a refusal that lands between an
// acquisition installing its term and the rest of that acquisition leaves both leader gauges at 0;
// a late acquisition never sets them back.
func TestLeaseMetricsAcquireRefuseOverlap(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newFake()
		reg := prometheus.NewRegistry()
		m, err := NewMetrics(reg)
		if err != nil {
			t.Fatal(err)
		}
		h := &onAcquired{}
		l := New(f, testKey, testHolder, defaultParams, Options{Rand: func() float64 { return 0.5 }, Logger: slog.New(h), Metrics: m})
		h.fn = func() {
			rctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
			defer cancel()
			_ = l.Refuse(rctx, "query_source_wedged")
		}
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); l.Run(ctx) }()
		time.Sleep(5 * time.Second)
		if v := metricValue(t, reg, "dash_alerting_leader"); v != 0 {
			t.Errorf("dash_alerting_leader = %v after the refusal, want 0", v)
		}
		if v := metricValue(t, reg, "dash_alerting_lease_fencing"); v != 0 {
			t.Errorf("dash_alerting_lease_fencing = %v after the refusal, want 0", v)
		}
		if v := metricValue(t, reg, "dash_alerting_leader_changes_total", "reason", "refused"); v != 1 {
			t.Errorf("changes{refused} = %v, want 1", v)
		}
		cancel()
		<-done
	})
}
