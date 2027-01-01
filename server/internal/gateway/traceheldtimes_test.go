package gateway

import (
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// How long the reads of the slices may take (T07-039): one that is only slow is never given up at every request, and one that hangs keeps no other away.

const hangs = time.Hour

// waiting is the made-up source, which takes its time for each read.
func waiting(t *testing.T, wait func(r *http.Request) time.Duration) *logUpstream {
	return proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if d := wait(r); d > 0 {
			select {
			case <-time.After(d):
			case <-r.Context().Done():
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// searchedAt is from when on a search looks, in ms; 0 for another read.
func searchedAt(r *http.Request) int64 {
	if !isSearch(r) {
		return 0
	}
	ns, _ := strconv.ParseInt(r.Form.Get("start"), 10, 64)
	return ns / 1e6
}

// idsAsked is of how many traces a read wants the steps.
func idsAsked(r *http.Request) int {
	if x := idsIn.FindStringSubmatch(r.Form.Get("q")); x != nil {
		return strings.Count(x[1], "|") + 1
	}
	return 0
}

// The times are the real ones: 20 s a request.
func TestTraceHeldRangeTimes(t *testing.T) {
	if testing.Short() {
		t.Skip("it waits")
	}
	newest := func(n int) int64 { return listTo - 3_600_000/int64(n) }
	old := func(r *http.Request, n int) bool { at := searchedAt(r); return at > 0 && at < newest(n) }
	for _, c := range []struct {
		name string
		n    int
		wait func(r *http.Request) time.Duration
		want []int // slices of each answer, at least
		ends bool  // all are there in the end
	}{
		{"older searches take 3 s", 4, func(r *http.Request) time.Duration {
			if old(r, 4) {
				return 3 * time.Second
			}
			return 0
		}, []int{4}, true},
		{"a shared read takes 60 % of the time", 12, func(r *http.Request) time.Duration {
			if idsAsked(r) > 25 {
				return 12 * time.Second
			}
			return 0
		}, []int{12}, true},
		{"each read of steps takes 60 % of the time", 4, func(r *http.Request) time.Duration {
			if idsAsked(r) > 0 {
				return 12 * time.Second
			}
			return 0
		}, []int{1, 3}, false},
		{"both, and one hangs", 12, func(r *http.Request) time.Duration {
			switch {
			case searchedAt(r) == listTo-900_000:
				return hangs
			case old(r, 12):
				return 3 * time.Second
			case idsAsked(r) > 25:
				return 12 * time.Second
			}
			return 0
		}, []int{5, 11, 11}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			_, _, ask := clocked(t, waiting(t, c.wait), listTo+60_000) // the newest isn't finished, so it is read each time
			for again, want := range c.want {
				x := ask(slicedBody(firstSteps, listFrom, listTo, c.n, ""))
				if n := len(x.Slices); n < want || n > 0 && x.Slices[n-1].At != newest(c.n) {
					t.Errorf("request %d: %d of %d slices, %+v", again+1, n, c.n, x.Completeness)
				}
				if c.ends && again == len(c.want)-1 && x.Completeness.Truncated {
					t.Errorf("request %d: %+v", again+1, x.Completeness)
				}
			}
		})
	}
}

// However slow each read is, as long as it ends within the time of a request, each request gets further until all are there.
func TestTraceHeldRangeSlower(t *testing.T) {
	for _, share := range []float64{0.4, 0.6, 0.8} {
		t.Run(strconv.FormatFloat(share, 'g', -1, 64), func(t *testing.T) {
			t.Parallel()
			const within = 3 * time.Second
			a, _, ask := clocked(t, waiting(t, func(r *http.Request) time.Duration {
				if idsAsked(r) > 0 {
					return time.Duration(share * float64(within))
				}
				return 0
			}), listTo+3_600_000)
			a.within = within
			had := 0
			for again := 0; had < 6; again++ {
				x := ask(slicedBody(firstSteps, listFrom, listTo, 6, ""))
				if len(x.Slices) <= had {
					t.Fatalf("request %d: %d slices after %d, %+v", again+1, len(x.Slices), had, x.Completeness)
				}
				had = len(x.Slices)
			}
		})
	}
}

// One trace whose steps never come costs its own slice, at the first request already, whoever shares the read with it.
func TestTraceHeldRangeOneTraceHangs(t *testing.T) {
	sec := (listFrom + 7*300_000 + 100_000) / 1000
	id := strconv.FormatInt(sec/10*10, 16)
	up := waiting(t, func(r *http.Request) time.Duration {
		if x := idsIn.FindStringSubmatch(r.Form.Get("q")); x != nil && slices.ContainsFunc(strings.Split(x[1], "|"), func(s string) bool { return strings.HasSuffix(s, id) }) {
			return hangs
		}
		return 0
	})
	a, _, ask := clocked(t, up, listTo+60_000)
	a.within = 3 * time.Second
	for again := range 3 {
		x := ask(slicedBody(firstSteps, listFrom, listTo, 12, ""))
		if n := len(x.Slices); n != 11 || x.Slices[n-1].At != listTo-300_000 || !mentions(x.Completeness.Warnings, "1 of 12 parts of the time couldn't be read in time") {
			t.Errorf("request %d: %d slices, %+v", again+1, n, x.Completeness)
		}
	}
}

// A slice that hung and was then read well is like any other: nothing is noted of it, so it isn't read last.
func TestTraceHeldRangeWellAgain(t *testing.T) {
	var hang atomic.Bool // the server's goroutines read it
	hang.Store(true)
	up := waiting(t, func(r *http.Request) time.Duration {
		if hang.Load() && searchedAt(r) == listTo-300_000 {
			return hangs
		}
		return 0
	})
	a, _, ask := clocked(t, up, listTo+60_000)
	a.within = 6 * time.Second
	body := slicedBody(firstSteps, listFrom, listTo, 12, "")
	if x := ask(body); len(x.Slices) != 11 {
		t.Errorf("%d slices, %+v", len(x.Slices), x.Completeness)
	}
	noted := func() (n int) {
		for _, e := range a.slices.m {
			if e.Value.(*keptSlice).s == nil {
				n++
			}
		}
		return n
	}
	if n := noted(); n != 1 {
		t.Errorf("%d slices are noted", n)
	}
	hang.Store(false)
	var x api.TraceHeldRangeResponse
	if x = ask(body); len(x.Slices) != 12 || x.Completeness.Truncated || noted() != 0 {
		t.Errorf("%d slices, %d are noted, %+v", len(x.Slices), noted(), x.Completeness)
	}
}
