package eval

import (
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestTickMetrics (#580, ADR-0073 §11, T16-037): each committed tick counts on_time or late (started
// more than 10 s after its time, or after missed ticks, as rule_eval_stats counts it), its missed
// ticks count missed, and its lag (start − tick) goes to the histogram.
func TestTickMetrics(t *testing.T) {
	reg := prometheus.NewRegistry()
	m, err := newTickMetrics(reg)
	if err != nil {
		t.Fatal(err)
	}
	tick := time.UnixMilli(1_800_000_000_000)
	m.observe(tick, tick.Add(2*time.Second), nil)
	m.observe(tick, tick.Add(10*time.Second), nil)
	m.observe(tick, tick.Add(11*time.Second), nil)
	m.observe(tick, tick.Add(time.Second), &core.MissedRange{N: 3})
	for _, c := range []struct {
		outcome string
		want    float64
	}{{"on_time", 2}, {"late", 2}, {"missed", 3}} {
		got := testutil.ToFloat64(m.ticks.WithLabelValues(c.outcome))
		if got != c.want {
			t.Errorf("dash_alerting_ticks_total{outcome=%q} = %v, want %v", c.outcome, got, c.want)
		}
	}
	if n := testutil.CollectAndCount(reg, "dash_alerting_tick_lag_seconds"); n != 1 {
		t.Fatalf("dash_alerting_tick_lag_seconds series = %d, want 1", n)
	}
	mfs, _ := reg.Gather()
	for _, mf := range mfs {
		if mf.GetName() == "dash_alerting_tick_lag_seconds" {
			h := mf.GetMetric()[0].GetHistogram()
			if h.GetSampleCount() != 4 || h.GetSampleSum() != 24 {
				t.Errorf("tick lag count %d sum %v, want 4 and 24 s", h.GetSampleCount(), h.GetSampleSum())
			}
		}
	}
	if _, err := newTickMetrics(nil); err != nil {
		t.Errorf("newTickMetrics(nil): %v", err)
	}
}
