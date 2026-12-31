package gateway

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

func referenceLab(t *testing.T) {
	if os.Getenv("REFERENCE_LAB") != "1" {
		t.Skip("reference lab only (T05-006)")
	}
}

// bench:promql-decode (lab gate, T06 §7): ≤ 30 ms per 10⁶ points, median of 5.
func TestBudgetPromqlDecode(t *testing.T) {
	referenceLab(t)
	var ms []float64
	w := newW1(1000, 1000)
	for range 5 {
		r := testing.Benchmark(func(b *testing.B) {
			for b.Loop() {
				w.run(b)
			}
		})
		ms = append(ms, float64(r.NsPerOp())/1e6) // 10⁶ points per op
	}
	slices.Sort(ms)
	t.Logf("promql decode: %.2f ms per 10⁶ points (median of 5: %v)", ms[2], ms)
	if ms[2] > 30 {
		t.Fatalf("promql decode %.2f ms per 10⁶ points, budget 30 ms", ms[2])
	}
}

// bench:bff-overhead (lab gate, T06 §7): p50 ≤ 5 ms and p99 ≤ 20 ms over 1 000 requests.
func TestBudgetBffOverhead(t *testing.T) {
	referenceLab(t)
	d := runW2(t, 1000, 2*time.Millisecond)
	slices.Sort(d)
	p50, p99 := d[len(d)/2], d[len(d)*99/100]
	t.Logf("BFF overhead: p50 %v p99 %v", p50, p99)
	if p50 > 5*time.Millisecond || p99 > 20*time.Millisecond {
		t.Fatalf("BFF overhead p50 %v p99 %v, budget 5 ms / 20 ms", p50, p99)
	}
}

// bench:trace-server-1e5 (lab gate, T06-031): a trace of 100,000 steps, and the most that is read of a larger one, by the real
// route over a source that reads its answer from a file: at most 3 s until the last line, and 96 MB held; two at once 192 MB.
func TestBudgetTraceServer(t *testing.T) {
	referenceLab(t)
	for _, c := range []struct {
		steps, text, atOnce int
		budget              time.Duration
	}{{100_000, 0, 1, 3 * time.Second}, {100_000, 800, 1, 3 * time.Second}, {250_000, 600, 1, 6 * time.Second}, {250_000, 600, 2, 8 * time.Second}} {
		file := filepath.Join(t.TempDir(), "trace.json")
		f, err := os.Create(file) //nolint:gosec // in a directory of the test
		if err != nil {
			t.Fatal(err)
		}
		if err := tracegen.WriteOTLP(f, tracegen.Batches(tracegen.ID("wide"), c.steps, c.text)); err != nil {
			t.Fatal(err)
		}
		size, _ := f.Seek(0, io.SeekEnd)
		_ = f.Close()
		h, _ := guarded(t, func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, file) }, pulsusdb.Options{}, traceTimes{}, nil)
		ask := func(tenant string) (first, all time.Duration, bytes int) {
			w := &dropped{ResponseRecorder: httptest.NewRecorder()}
			start := time.Now()
			w.each = func(n int) {
				if bytes += n; first == 0 {
					first = time.Since(start)
				}
			}
			h.ServeHTTP(w, httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant="+tenant, nil))
			return first, time.Since(start), bytes
		}
		// Its time, and then what is held, since looking at that costs time.
		first, all, bytes := ask("a")
		var wg sync.WaitGroup
		most, stop := make(chan uint64), make(chan struct{})
		go func() {
			var m runtime.MemStats
			live := func() uint64 { runtime.GC(); runtime.ReadMemStats(&m); return m.HeapAlloc }
			before, top := live(), uint64(0)
			for {
				select {
				case <-stop:
					most <- top - min(top, before)
					return
				case <-time.After(5 * time.Millisecond):
					top = max(top, live())
				}
			}
		}()
		start := time.Now()
		for i := range c.atOnce { // a tenant has one large trace read at a time
			wg.Go(func() { ask([]string{"a", "b"}[i]) })
		}
		wg.Wait()
		together := time.Since(start)
		close(stop)
		held := <-most
		t.Logf("%d steps, %d MB from the source: first line %v, last %v, %d MB of lines; %d at once: %v while watched, %d MB held", c.steps, size/1e6, first, all, bytes/1e6, c.atOnce, together, held/1e6)
		if all > c.budget || held > uint64(c.atOnce)*96_000_000 { //nolint:gosec // small
			t.Errorf("%d steps: %v of %v, %d bytes held", c.steps, all, c.budget, held)
		}
	}
}
