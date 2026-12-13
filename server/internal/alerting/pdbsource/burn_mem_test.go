package pdbsource_test

import (
	"errors"
	"fmt"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
)

// The burn read's memory (#684 code review r1): decoding stops at a cap the moment it is crossed,
// and every answer is scored inside its read's reservation.

// allocated is the bytes the process allocated while f ran.
func allocated(f func()) uint64 {
	var a, b runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&a)
	f()
	runtime.ReadMemStats(&b)
	return b.TotalAlloc - a.TotalAlloc
}

// fixedBody answers every range read with body.
func fixedBody(t *testing.T, body string) *burnUp {
	return newBurnUp(t, func(rangeRead) (int, string) { return 200, body })
}

// manyLabels is a series metric object of n labels after `first`.
func manyLabels(first string, n int) string {
	var b strings.Builder
	b.WriteString("{" + first)
	for i := range n {
		fmt.Fprintf(&b, `,"l%07d":"v"`, i)
	}
	b.WriteString("}")
	return b.String()
}

// TestBurnDecodeCaps: a string token over 4 KiB, a 33rd label and the 4 097th label byte each
// stop decoding as they are read, so a body built to allocate many megabytes allocates little.
func TestBurnDecodeCaps(t *testing.T) {
	const bound = 4 << 20
	envelope := func(metric string) string {
		return `{"status":"success","data":{"resultType":"matrix","result":[{"metric":` + metric +
			`,"values":[[1767229200,"0.1"]]}]}}`
	}
	cases := map[string]string{
		// One label value of 16 MiB: the tokenizer would buffer all of it.
		"a 16 MiB string": envelope(`{"a":"` + strings.Repeat("x", 16<<20) + `"}`),
		// 33 labels, then 300 000 more: the label reader would keep them all.
		"33 labels and more": envelope(manyLabels(`"a":"b"`, 300_000)),
		// 4 097 label bytes (a 4 000 B value, then a 96 B one), then 300 000 more labels.
		"4 097 label bytes": envelope(manyLabels(`"a":"`+strings.Repeat("x", 4000)+`","b":"`+strings.Repeat("y", 95)+`"`, 300_000)),
	}
	for name, body := range cases {
		u := fixedBody(t, body)
		src, reg := burnSource(defaultBudget, 1000)
		r := burnRule(t, u.URL, "ratio_caps", hourPair)
		var err error
		n := allocated(func() { _, err = evalAt(t, src, r, afterPhase(r)) })
		if !errors.Is(err, pdbsource.ErrBurnTooLarge) {
			t.Errorf("%s: %v, want ErrBurnTooLarge", name, err)
		}
		if n > bound {
			t.Errorf("%s: %d bytes allocated, want at most %d (the body is %d B)", name, n, bound, len(body))
		}
		if g := gauge(t, reg); g != 0 {
			t.Errorf("%s: gauge %v, want 0", name, g)
		}
	}
}

// TestBurnReservationHeld: every answer, the rerun's and the catch-up's included, is scored while
// its reservation is still counted, in a slot; afterwards only the buffer's held size remains.
func TestBurnReservationHeld(t *testing.T) {
	u := newBurnUp(t, func(r rangeRead) (int, string) { return 200, matrix(seriesN(3, 0.0001), r) })
	src, reg := burnSource(defaultBudget, 1000)
	r := burnRule(t, u.URL, "ratio_held", hourPair)
	t0 := afterPhase(r)
	var mu sync.Mutex
	var seen []int64
	src.SetBurnScoreHook(func(reserved int64) {
		mu.Lock()
		seen = append(seen, reserved)
		mu.Unlock()
	})
	held := float64(3 * (4<<10 + 1536 + 8*60))
	for _, c := range []struct {
		name string
		at   int64
	}{{"cold", t0}, {"incremental", t0 + minute}, {"rerun", t0 + minute}, {"catch-up", t0 - minute}} {
		name, at := c.name, c.at
		mu.Lock()
		seen = nil
		mu.Unlock()
		mustEval(t, src, r, at)
		reserve, slot := src.BurnLastRead()
		mu.Lock()
		got := append([]int64(nil), seen...)
		mu.Unlock()
		if len(got) != 1 || got[0] < reserve || reserve <= 0 || slot == "" {
			t.Errorf("%s: scored with %v reserved, the read reserved %d in slot %q", name, got, reserve, slot)
		}
		if g := gauge(t, reg); g != held {
			t.Errorf("%s: gauge %v after the answer, want the held %v", name, g, held)
		}
	}
}

// TestBurnBudgetConcurrent: answers of many rules at once, with evictions, never count more than
// the budget; at the end the gauge is the held buffers' bytes.
func TestBurnBudgetConcurrent(t *testing.T) {
	u := newBurnUp(t, func(r rangeRead) (int, string) { return 200, matrix(seriesN(50, 0.0001), r) })
	const budget = 64 << 20
	src, reg := burnSource(budget, 1000)
	var rules []*eval.Rule
	for i := range 12 {
		rules = append(rules, burnRule(t, u.URL, "ratio_cc_"+strconv.Itoa(i), pair("1000m")))
	}
	at := afterPhase(rules[0])
	var wg sync.WaitGroup
	for round := range 3 {
		for _, r := range rules {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, _ = evalAt(t, src, r, at+int64(round)*minute)
			}()
		}
		wg.Wait()
	}
	if peak := src.BurnPeak(); peak > budget || peak == 0 {
		t.Errorf("peak %d bytes counted, budget %d", peak, budget)
	}
	if ev := metric(t, reg, "dash_alerting_burn_evicted_total", nil); ev == 0 {
		t.Error("no eviction: the test does not press the budget")
	}
	if g, held := gauge(t, reg), float64(src.BurnHeld()); g != held {
		t.Errorf("gauge %v, want the held buffers' %v", g, held)
	}
}
