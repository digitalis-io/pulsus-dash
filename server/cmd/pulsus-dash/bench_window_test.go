package main

import (
	"math"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
)

// The window analysis of bench:leader-capacity (#591 §5 (f), (h)) as pure functions, so it is
// tested on synthetic timelines while the full-scale bench cannot reach its window (#737).

// probeEvery is the prober's slot interval.
const probeEvery = 15 * time.Second

// probeWindow is (h)'s coverage over the window [w0, w1) (Unix ns) of each binding's probe starts.
type probeWindow struct {
	Bindings int     // bindings with a start in the window
	Short    int     // bindings with too few starts in the window or no start beyond a boundary
	MaxGap   float64 // seconds
	Jitter99 float64 // p99 of |gap − 15 s|, seconds
}

func analyseProbes(starts map[uuid.UUID][]int64, w0, w1 int64) probeWindow {
	var out probeWindow
	var jitter []float64
	for _, ss := range starts {
		in := make([]int64, 0, len(ss))
		for _, s := range ss {
			if s >= w0 && s < w1 {
				in = append(in, s)
			}
		}
		if len(in) == 0 {
			continue
		}
		out.Bindings++
		slices.Sort(in)
		for i := 1; i < len(in); i++ {
			g := float64(in[i]-in[i-1]) / 1e9
			out.MaxGap = max(out.MaxGap, g)
			jitter = append(jitter, math.Abs(g-probeEvery.Seconds()))
		}
	}
	out.Jitter99 = p99(jitter)
	return out
}

// renewalGap is (f)'s largest gap (ms) between successive distinct renewals.
func renewalGap(renewed []int64, endMs int64) int64 {
	var g int64
	for i := 1; i < len(renewed); i++ {
		g = max(g, renewed[i]-renewed[i-1])
	}
	return g
}

// p99 is the 99th percentile (nearest rank) of xs; 0 when empty.
func p99(xs []float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	s := slices.Clone(xs)
	slices.Sort(s)
	return s[int(math.Ceil(0.99*float64(len(s))))-1]
}

// probeOK is (h)'s verdict on a window of 5 min: every binding covered, no gap over 2 × 15 s, the
// p99 jitter at most 1 s.
func probeOK(p probeWindow, bindings int) bool {
	return p.Bindings == bindings && p.Short == 0 && p.MaxGap <= 2*probeEvery.Seconds() && p.Jitter99 <= 1
}

// timeline is one binding probed every 15 s (+ jitter ms on every other start) from from to to (ns).
func timeline(from, to int64, jitterMs int64) []int64 {
	var out []int64
	for i, t := 0, from; t < to; i, t = i+1, t+int64(probeEvery) {
		s := t
		if i%2 == 1 {
			s += jitterMs * int64(time.Millisecond)
		}
		out = append(out, s)
	}
	return out
}

func TestBenchProbeWindow(t *testing.T) {
	const w0, w1 = int64(1_000 * time.Second), int64(1_300 * time.Second)
	a, b := uuid.New(), uuid.New()
	healthy := map[uuid.UUID][]int64{
		a: timeline(w0-int64(7*time.Second), w1+int64(20*time.Second), 300),
		b: timeline(w0-int64(2*time.Second), w1+int64(20*time.Second), -400),
	}
	if p := analyseProbes(healthy, w0, w1); !probeOK(p, 2) {
		t.Errorf("a healthy prober fails: %+v", p)
	}
	// A prober that stops after one round: one start in the window, then none.
	stopped := map[uuid.UUID][]int64{
		a: {w0 - int64(10*time.Second), w0 + int64(5*time.Second)},
		b: {w0 - int64(3*time.Second), w0 + int64(12*time.Second)},
	}
	if p := analyseProbes(stopped, w0, w1); probeOK(p, 2) {
		t.Errorf("a prober stopped after one round passes: %+v", p)
	}
	// A prober that starts late: its first start in the window is 2 min in.
	late := map[uuid.UUID][]int64{a: healthy[a], b: timeline(w0+int64(2*time.Minute), w1+int64(20*time.Second), 0)}
	if p := analyseProbes(late, w0, w1); probeOK(p, 2) {
		t.Errorf("a prober that starts 2 min late passes: %+v", p)
	}
	// One skipped slot (a 30 s gap) is allowed; two in a row (45 s) are not.
	skip1 := slices.DeleteFunc(slices.Clone(healthy[a]), func(s int64) bool { return s == healthy[a][10] })
	skip2 := slices.DeleteFunc(slices.Clone(healthy[a]), func(s int64) bool { return s == healthy[a][10] || s == healthy[a][11] })
	if p := analyseProbes(map[uuid.UUID][]int64{a: skip1, b: healthy[b]}, w0, w1); p.MaxGap > 30.5 || p.Short != 0 {
		t.Errorf("one skipped slot: %+v, want max gap ≈ 30 s and no short binding", p)
	}
	if p := analyseProbes(map[uuid.UUID][]int64{a: skip2, b: healthy[b]}, w0, w1); probeOK(p, 2) {
		t.Errorf("two skipped slots pass: %+v", p)
	}
}

func TestBenchRenewalGap(t *testing.T) {
	const end = int64(300_000)
	var steady []int64
	for ms := int64(0); ms < end; ms += 5_000 {
		steady = append(steady, ms+int64(len(steady)%3)*100)
	}
	if g := renewalGap(steady, end); g > 7_000 {
		t.Errorf("steady renewals: gap %d ms, want ≤ 7000", g)
	}
	// Renewals that stop 20 s before the window ends.
	var stalled []int64
	for _, ms := range steady {
		if ms < end-20_000 {
			stalled = append(stalled, ms)
		}
	}
	if g := renewalGap(stalled, end); g <= 7_000 {
		t.Errorf("renewals stalled near the end: gap %d ms, want > 7000", g)
	}
	if g := renewalGap(nil, end); g <= 7_000 {
		t.Errorf("no renewal in the window: gap %d ms, want > 7000", g)
	}
}
