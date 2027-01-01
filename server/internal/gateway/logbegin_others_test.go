package gateway

import (
	"fmt"
	"regexp"
	"sync"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
)

// What one person's look means for the others (T07-042, T07-033).

// at is an answer for the hour that ended so long ago.
func (v *logsVisit) at(back time.Duration, more string) string {
	v.t.Helper()
	before := v.back
	v.back = back
	defer func() { v.back = before }()
	return saidOf(v.begin(more))
}

func TestLogBeginOfAnotherTime(t *testing.T) {
	const day = 24 * time.Hour
	now := toMs + 11*time.Hour.Milliseconds() // noon
	world := func() *logsVisit {
		v := visitLogs(t, &logWorld{streams: []streams{{labels: "host=h", n: 1, bytes: 5}, {labels: "service=a", n: 1, bytes: 600, since: now - 2*time.Hour.Milliseconds()},
			{labels: "service=b", n: 1, bytes: 400, since: now - 2*time.Hour.Milliseconds()}}})
		v.now = time.UnixMilli(now)
		return v
	}
	const today, before = `{service=~".+"} some`, `{host=~".+"} unknown`
	for _, back := range []time.Duration{9 * time.Hour, day} { // earlier that day, and the day before
		v := world()
		if got := v.at(back, ""); got != before {
			t.Error(got)
		}
		if got := v.at(0, ""); got != today {
			t.Errorf("now, after somebody looked at %s ago: %s", back, got)
		}
		v.now = v.now.Add(2 * time.Minute)
		if got := v.at(back, `,"retry":true`); got != before {
			t.Error(got)
		}
		if got := v.at(0, ""); got != today {
			t.Errorf("now, after somebody tried again for %s ago: %s", back, got)
		}
	}
	v := world()
	v.streams = v.streams[1:] // no logs at all before
	if got := v.at(10*day, ""); got != "no query no_labels unknown" {
		t.Error(got)
	}
	if got := v.at(0, ""); got != `{service=~".+"} unknown` {
		t.Errorf("now, after somebody looked at a time without logs: %s", got)
	}
	// Two at once.
	v = world()
	v.slow = 20 * time.Millisecond
	var wg sync.WaitGroup
	for i := range 10 {
		wg.Go(func() {
			to, want := now, today
			if i%2 == 1 {
				to, want = now-day.Milliseconds(), before
			}
			x := getJSON[api.LogqlBeginResponse](t, v.ask(v.a.serveBegin, beginPath, fmt.Sprintf(`{"from":%d,"to":%d}`, to-3_600_000, to)))
			if got := saidOf(x); got != want || x.Measured.To < to || x.Measured.To > to+300_000 {
				t.Errorf("%s of %d, not %s", got, x.Measured.To-to, want)
			}
		})
	}
	wg.Wait()
}

// What was chosen in the morning is given at once, and looked at again for who comes next.
func TestLogBeginIsRenewed(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: []streams{{labels: "host=h", n: 1, bytes: 5}, {labels: "service=a", n: 1, bytes: 600, since: toMs + 3*time.Hour.Milliseconds()}}})
	first := v.at(0, "")
	v.now = v.now.Add(5 * time.Hour)
	if got := v.at(0, ""); got != first {
		t.Error(got)
	}
	eventually(t, "it is looked at again", func() bool { return v.at(0, "") == `{service=~".+"} some` })
}

func TestLogBeginKeepsAGoodOne(t *testing.T) {
	// Silent wholly; for all but one label, so that there is something worse.
	for _, silent := range []string{`.`, `^sizes .*service=~"\.\+"`} {
		v := visitLogs(t, &logWorld{streams: append(shops(9), streams{labels: "host=h", n: 1, bytes: 1})})
		const good = `{service=~".+"} some`
		if got := saidOf(v.begin("")); got != good {
			t.Error(got)
		}
		v.now = v.now.Add(10 * time.Minute)
		v.hush(regexp.MustCompile(silent))
		v.once(time.Hour, `,"retry":true`)
		if got := saidOf(v.once(time.Hour, "")); got != good {
			t.Errorf("after somebody tried again while %q is silent: %s", silent, got)
		}
	}
	// But one that the source refuses by now isn't good.
	v := visitLogs(t, &logWorld{streams: shops(9), limit: 300})
	v.begin("")
	v.mu.Lock()
	v.streams = shops(200, "edge", "mesh")
	v.mu.Unlock()
	v.now = v.now.Add(10 * time.Minute)
	if out := v.once(time.Hour, `,"retry":true`); out.Text != nil && *out.Text == `{service=~".+"}` {
		t.Error("the query that is refused is given again")
	}
}
