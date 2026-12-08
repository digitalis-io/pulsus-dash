//go:build itest

package notifytest

import (
	"encoding/json"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Arrival is one heartbeat send a HeartbeatReceiver got: when it arrived (after the transit
// delay), its target and tick (the Watchdog alert's annotations), its Authorization header and
// body.
type Arrival struct {
	At, Target, Tick time.Time
	Auth             string
	Path             string
	Body             []byte
}

// HeartbeatReceiver is the heartbeat's fake receiver (#645 §5): each request is held for a random
// transit delay in [0, MaxDelay) before it counts as arrived and is answered with Status (200 by
// default). An alarm is a silence of AlarmAfter (120 s) since the last arrival.
type HeartbeatReceiver struct {
	*httptest.Server
	MaxDelay time.Duration
	status   atomic.Int32
	mu       sync.Mutex
	arrivals []Arrival
}

// AlarmAfter is the receiver's alarm: the period (60 s) plus a grace of 2 min... measured from the
// last arrival as 120 s (§5: "alarms after 120 s without one").
const AlarmAfter = 120 * time.Second

// NewHeartbeatReceiver starts a receiver with transit delays in [0, maxDelay), closed at the
// test's end.
func NewHeartbeatReceiver(t testing.TB, maxDelay time.Duration) *HeartbeatReceiver {
	t.Helper()
	rc := &HeartbeatReceiver{MaxDelay: maxDelay}
	rc.status.Store(http.StatusOK)
	rc.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if rc.MaxDelay > 0 {
			time.Sleep(time.Duration(rand.Int64N(int64(rc.MaxDelay)))) // #nosec G404 -- a test delay
		}
		a := Arrival{At: time.Now(), Auth: r.Header.Get("Authorization"), Path: r.URL.Path, Body: b}
		var body struct {
			Alerts []struct {
				Annotations map[string]string `json:"annotations"`
			} `json:"alerts"`
		}
		if json.Unmarshal(b, &body) == nil && len(body.Alerts) > 0 {
			a.Target, _ = time.Parse(time.RFC3339Nano, body.Alerts[0].Annotations["target"])
			a.Tick, _ = time.Parse(time.RFC3339Nano, body.Alerts[0].Annotations["tick"])
		}
		code := int(rc.status.Load())
		if code == http.StatusOK {
			rc.mu.Lock()
			rc.arrivals = append(rc.arrivals, a)
			rc.mu.Unlock()
		}
		w.WriteHeader(code)
	}))
	t.Cleanup(rc.Close)
	return rc
}

// SetStatus makes the receiver answer code; only a 200 counts as an arrival.
func (rc *HeartbeatReceiver) SetStatus(code int) { rc.status.Store(int32(code)) } // #nosec G115 -- an HTTP status

// Arrivals returns every arrival so far, in order.
func (rc *HeartbeatReceiver) Arrivals() []Arrival {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	return append([]Arrival(nil), rc.arrivals...)
}

// Between returns the arrivals in (from, to].
func (rc *HeartbeatReceiver) Between(from, to time.Time) []Arrival {
	var out []Arrival
	for _, a := range rc.Arrivals() {
		if a.At.After(from) && !a.At.After(to) {
			out = append(out, a)
		}
	}
	return out
}

// Last is the last arrival's time (zero without one).
func (rc *HeartbeatReceiver) Last() time.Time {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	if len(rc.arrivals) == 0 {
		return time.Time{}
	}
	return rc.arrivals[len(rc.arrivals)-1].At
}

// Alarmed reports whether the receiver alarms at now: no arrival for AlarmAfter.
func (rc *HeartbeatReceiver) Alarmed(now time.Time) bool {
	last := rc.Last()
	return !last.IsZero() && now.Sub(last) >= AlarmAfter
}

// WaitArrival waits up to within for an arrival after since and returns the first.
func (rc *HeartbeatReceiver) WaitArrival(t testing.TB, since time.Time, within time.Duration) Arrival {
	t.Helper()
	deadline := time.Now().Add(within)
	for {
		if as := rc.Between(since, time.Now().Add(time.Hour)); len(as) > 0 {
			return as[0]
		}
		if time.Now().After(deadline) {
			t.Fatalf("heartbeat receiver: no arrival after %v within %v", since, within)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// MaxGap is the largest gap between successive arrivals in as.
func MaxGap(as []Arrival) time.Duration {
	var g time.Duration
	for i := 1; i < len(as); i++ {
		g = max(g, as[i].At.Sub(as[i-1].At))
	}
	return g
}

// MinGap is the smallest gap between successive arrivals in as (0 with fewer than two).
func MinGap(as []Arrival) time.Duration {
	var g time.Duration
	for i := 1; i < len(as); i++ {
		d := as[i].At.Sub(as[i-1].At)
		if i == 1 || d < g {
			g = d
		}
	}
	return g
}

// Targets counts the arrivals per target.
func Targets(as []Arrival) map[time.Time]int {
	out := map[time.Time]int{}
	for _, a := range as {
		out[a.Target]++
	}
	return out
}
