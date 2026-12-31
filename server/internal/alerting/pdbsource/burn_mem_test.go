package pdbsource_test

import (
	"errors"
	"fmt"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"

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
	src.SetBurnScoreHook(func(_ uuid.UUID, reserved int64) {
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
// the budget; at the end the gauge is the held buffers' bytes. Whether the rounds evict is up to the
// scheduler (a cold read must come while another is in flight and an idle buffer is there), so
// that is set up first: one buffer held, one cold read kept in flight, then ten more at once.
func TestBurnBudgetConcurrent(t *testing.T) {
	u := newBurnUp(t, func(r rangeRead) (int, string) { return 200, matrix(seriesN(50, 0.0001), r) })
	const budget = 64 << 20
	src, reg := burnSource(budget, 1000)
	var rules []*eval.Rule
	for i := range 12 {
		rules = append(rules, burnRule(t, u.URL, "ratio_cc_"+strconv.Itoa(i), pair("1000m")))
	}
	at := afterPhase(rules[0])
	mustEval(t, src, rules[0], at)
	gate := make(chan struct{})
	u.hold = func(r rangeRead) <-chan struct{} {
		if r.Query == "ratio_cc_1" {
			return gate
		}
		return nil
	}
	inFlight := make(chan error, 1)
	go func() {
		_, err := evalAt(t, src, rules[1], at)
		inFlight <- err
	}()
	waitFor(t, "the held cold read", func() bool { return u.inFlight("") == 1 })
	var wg sync.WaitGroup
	for _, r := range rules[2:] {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// 54.8 MB each of 67.1 MB: the idle buffer's bytes are not enough.
			if _, err := evalAt(t, src, r, at); !errors.Is(err, pdbsource.ErrBurnBudget) {
				t.Errorf("a second cold read: %v, want ErrBurnBudget", err)
			}
		}()
	}
	wg.Wait()
	if src.BurnHas(rules[0].ID) {
		t.Error("the idle buffer was not evicted")
	}
	close(gate)
	if err := <-inFlight; err != nil {
		t.Errorf("the held cold read: %v", err)
	}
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

// TestBurnEvictionPinned (#684 code review r2): a buffer an answer is using is never evicted, and a
// call waiting for a slot holds no buffer, so evicting its buffer meanwhile leaves nothing
// uncounted; the counted total never passes the budget.
func TestBurnEvictionPinned(t *testing.T) {
	var mu sync.Mutex
	gate := make(chan struct{})
	var t1 int64
	u := newBurnUp(t, func(r rangeRead) (int, string) {
		switch {
		case r.Query == "ratio_pin":
			// 1 000 series with one point each: a 13.6 MB buffer of 1 000 ticks.
			ss := make([]mser, 1000)
			for i := range ss {
				ss[i] = mser{map[string]string{"i": strconv.Itoa(i)}, func(ms int64) (float64, bool) { return 0.0001, ms == r.End }}
			}
			return 200, matrix(ss, r)
		case strings.HasPrefix(r.Query, "ratio_big"):
			return 200, matrix(seriesN(50, 0.0001), r)
		}
		return 200, matrix(seriesN(3, 0.0001), r)
	})
	u.hold = func(r rangeRead) <-chan struct{} {
		mu.Lock()
		defer mu.Unlock()
		if strings.HasPrefix(r.Query, "inc_") && r.End == t1 {
			return gate
		}
		return nil
	}
	const budget = 64 << 20
	src, reg := burnSource(budget, 1000)
	pinned := burnRule(t, u.URL, "ratio_pin", pair("1000m"))
	waiter := burnRule(t, u.URL, "ratio_q", hourPair)
	var incs []*eval.Rule
	for i := range 4 {
		incs = append(incs, burnRule(t, u.URL, "inc_"+strconv.Itoa(i), hourPair))
	}
	t0 := afterPhase(pinned)
	mu.Lock()
	t1 = t0 + minute
	mu.Unlock()
	// `pinned` first, so it is the least recently used buffer when the cold reads evict.
	for _, r := range append([]*eval.Rule{pinned, waiter}, incs...) {
		mustEval(t, src, r, t0)
	}
	big := func(i int) *eval.Rule { return burnRule(t, u.URL, "ratio_big_"+strconv.Itoa(i), pair("1000m")) }

	// 1. An answer holds its buffer: a rerun of `pinned` blocks in scoring while cold reads that
	// need its 13.6 MB evict (54.8 MB each, 67.1 MB budget); `pinned`'s buffer stays.
	release := make(chan struct{})
	scoring := make(chan struct{}, 1)
	src.SetBurnScoreHook(func(id uuid.UUID, _ int64) {
		if id == pinned.ID {
			select {
			case scoring <- struct{}{}:
			default:
			}
			<-release
		}
	})
	done := make(chan error, 1)
	go func() {
		_, err := evalAt(t, src, pinned, t0)
		done <- err
	}()
	<-scoring
	for i := range 2 {
		_, _ = evalAt(t, src, big(i), t0)
	}
	if !src.BurnHas(pinned.ID) {
		t.Error("the buffer an answer is scoring from was evicted")
	}
	close(release)
	if err := <-done; err != nil {
		t.Errorf("the pinned rerun: %v", err)
	}

	// 2. Waiters hold nothing: four incremental reads hold the small slots; `waiter`'s tick waits
	// for one while a cold read evicts its buffer; it then reads afresh.
	var wg sync.WaitGroup
	for _, r := range incs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = evalAt(t, src, r, t1)
		}()
	}
	waitFor(t, "4 held reads", func() bool { return u.inFlight("") == 4 })
	werr := make(chan error, 1)
	go func() {
		_, err := evalAt(t, src, waiter, t1)
		werr <- err
	}()
	for i := 2; i < 4 && src.BurnHas(waiter.ID); i++ {
		_, _ = evalAt(t, src, big(i), t0)
	}
	if src.BurnHas(waiter.ID) {
		t.Fatal("the waiter's buffer was not evicted: the test proves nothing")
	}
	close(gate)
	wg.Wait()
	if err := <-werr; err != nil && !errors.Is(err, pdbsource.ErrBurnBudget) {
		t.Errorf("the waiter: %v", err)
	}
	if peak := src.BurnPeak(); peak > budget {
		t.Errorf("peak %d bytes counted, budget %d", peak, budget)
	}
	if o := src.BurnOrphans(); o != 0 {
		t.Errorf("%d dropped buffers still counted or held", o)
	}
	if g, held := gauge(t, reg), float64(src.BurnHeld()); g != held {
		t.Errorf("gauge %v, want the held buffers' %v", g, held)
	}
}

// TestBurnOrphanCharged (#684 code review r3): a cold read installs a buffer and is still scoring;
// a rerun pins that buffer and is still scoring; a new rule version drops it. When the cold read
// finishes, the dropped buffer is still counted, and stops being counted only when the rerun
// unpins it.
func TestBurnOrphanCharged(t *testing.T) {
	u := newBurnUp(t, func(r rangeRead) (int, string) { return 200, matrix(seriesN(3, 0.0001), r) })
	src, reg := burnSource(defaultBudget, 1000)
	r := burnRule(t, u.URL, "ratio_orphan", hourPair)
	t0 := afterPhase(r)
	var calls atomic.Int32
	entered := make(chan int32, 2)
	release := []chan struct{}{make(chan struct{}), make(chan struct{})}
	src.SetBurnScoreHook(func(uuid.UUID, int64) {
		if i := calls.Add(1) - 1; i < 2 {
			entered <- i
			<-release[i]
		}
	})
	cold := make(chan error, 1)
	go func() {
		_, err := evalAt(t, src, r, t0)
		cold <- err
	}()
	<-entered // the cold read installed its buffer and is scoring
	rerun := make(chan error, 1)
	go func() {
		_, err := evalAt(t, src, r, t0)
		rerun <- err
	}()
	<-entered // the rerun pinned that buffer and is scoring
	v2 := *r
	v2.Version = 2
	mustEval(t, src, &v2, t0+minute) // drops the pinned buffer, installs its own
	close(release[0])
	if err := <-cold; err != nil {
		t.Fatalf("the cold read: %v", err)
	}
	const held = 3 * (4<<10 + 1536 + 8*60)
	rerunReserve := float64(60*32 + 3*64)
	if g, want := gauge(t, reg), float64(held)+rerunReserve+float64(held); g != want {
		t.Errorf("rerun held: gauge %v, want the orphan %d + the rerun's %v + version 2's %d", g, held, rerunReserve, held)
	}
	if o := src.BurnOrphans(); o != 1 {
		t.Errorf("rerun held: %d orphans, want 1", o)
	}
	close(release[1])
	if err := <-rerun; err != nil {
		t.Errorf("the rerun: %v", err)
	}
	if g := gauge(t, reg); g != held {
		t.Errorf("after the rerun: gauge %v, want version 2's %d", g, held)
	}
	if o := src.BurnOrphans(); o != 0 {
		t.Errorf("after the rerun: %d orphans", o)
	}
}
