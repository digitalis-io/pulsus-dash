package gateway

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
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

// A value that is cut out of a line holds all of it in memory, unless it is a copy.
func TestCountedFieldsHoldNoLine(t *testing.T) {
	line := strings.Repeat("user=u0 level=info msg=secret ", 20)
	s := &sample{total: 1, all: true}
	s.Add([]pulsusdb.SampleLine{{Fields: []pulsusdb.LogField{
		{Name: line[0:4], Source: pulsusdb.SourceLine, Parser: pulsusdb.ParserLogfmt, Path: []string{line[0:4]}, Value: line[5:7]},
		{Name: line[8:13], Source: pulsusdb.SourceLine, Parser: pulsusdb.ParserLogfmt, Path: []string{line[8:13]}, Value: line[14:18]}}}})
	where := func(s string) uintptr { return uintptr(unsafe.Pointer(unsafe.StringData(s))) } // #nosec G103 -- only compared
	check := func(what, s string) {
		if at := where(s); at >= where(line) && at < where(line)+uintptr(len(line)) {
			t.Errorf("the %s %q is a part of its line", what, s)
		}
	}
	c := countFields(s)
	if len(c.fields) != 2 || c.level == nil {
		t.Fatalf("%+v", c)
	}
	for _, f := range c.fields {
		check("name", f.Name)
		for _, p := range f.Path {
			check("path", p)
		}
		for _, x := range f.Values {
			check("value", x.Value)
		}
	}
	check("name of the level", c.level.Field)
	k := countKinds(&pulsusdb.PatternsResult{Patterns: []pulsusdb.Pattern{{Template: line[:30]}}}, 0, 60)
	check("kind", k.rows[0].template)
}

func TestLogBeginWithoutNames(t *testing.T) {
	var s []streams
	for i := range 5 {
		n := 2
		if i%4 == 0 {
			n = 20
		}
		s = append(s, streams{labels: fmt.Sprintf("service=%s%d zone=z%d", strings.Repeat("x", 300), i, i%4), n: n, bytes: 10})
	}
	v := visitLogs(t, &logWorld{streams: s, limit: 10})
	if got := saidOf(v.begin("")); got != `{zone=~".+", zone!="z0"} without z0 unknown` {
		t.Error(got)
	}
}

func TestLogBeginWithLongNames(t *testing.T) {
	var s []streams
	name := func(i int) string { return fmt.Sprintf("%s%03d", strings.Repeat("n", 120), i) }
	for i := range 600 {
		s = append(s, streams{labels: "service=" + name(i), n: 1 + i/599*5000, bytes: 10})
	}
	v := visitLogs(t, &logWorld{streams: s, limit: 1000})
	if got := saidOf(v.begin("")); got != fmt.Sprintf(`{service=~".+", service!="%s"} without %s unknown`, name(599), name(599)) {
		t.Errorf("%.200s", got)
	}
}

func TestLogBeginReadsTheShareLater(t *testing.T) {
	s := shops(20, "edge", "mesh")
	for i := range s {
		s[i].labels += fmt.Sprintf(" rack=r%d", i%10)
	}
	v := visitLogs(t, &logWorld{streams: s, limit: 300})
	if got := saidOf(v.begin("")); got != `{service=~".+", service!~"edge|mesh"} without edge without mesh unknown` {
		t.Errorf("the test needs a look that uses up its reads: %s", got)
	}
	v.now = v.now.Add(beginAgain)
	if got := saidOf(v.begin("")); got != `{service=~".+", service!~"edge|mesh"} without edge 0.40 without mesh 0.40 unknown` {
		t.Error(got)
	}
}

func TestLogBeginRetryRenewsTheShare(t *testing.T) {
	world := func(large int64) []streams {
		s := shops(20, "edge")
		for i := range s {
			s[i].labels += fmt.Sprintf(" rack=r%d", i%10)
			if s[i].n > 1 {
				s[i].bytes = large
			}
		}
		return s
	}
	v := visitLogs(t, &logWorld{streams: world(20), limit: 300})
	if got := saidOf(v.begin("")); !strings.Contains(got, "edge 0.67") {
		t.Error(got)
	}
	v.mu.Lock()
	v.streams = world(1)
	v.mu.Unlock()
	v.now = v.now.Add(30 * time.Minute)
	v.once(time.Hour, `,"retry":true`)
	if got := saidOf(v.begin("")); !strings.Contains(got, "edge 0.09") {
		t.Error(got)
	}
}

func TestLogBeginGoesOnByItself(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9), slow: 200 * time.Millisecond})
	v.a.beginRead, v.a.beginIn = 2*time.Second, 5*time.Second
	if out := v.once(time.Hour, `,"timeout_ms":200`); !out.Pending || out.Text != nil {
		t.Errorf("%+v", out)
	}
	eventually(t, "there is a query", func() bool { return v.once(time.Hour, `,"timeout_ms":200`).Text != nil })
	got := slices.Sorted(slices.Values(v.began()))
	if n := len(got); n != len(slices.Compact(got)) {
		t.Errorf("read again: %s", strings.Join(got, "\n"))
	}
}

func TestKindsAddUpTheirLevels(t *testing.T) {
	of := func(level string, n int64) pulsusdb.Pattern {
		return pulsusdb.Pattern{Template: "a", Level: level, Samples: []pulsusdb.PatternSample{{Ms: 1, Count: n}}}
	}
	if rows, _ := mergeRows([]pulsusdb.Pattern{of("info", 50), of("warn", 40), of("warning", 40)}, 0, 60); rows[0].level != "warn" || rows[0].total != 130 {
		t.Errorf("%+v", rows[0])
	}
}

func TestLogBeginWithOtherRules(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9)})
	v.begin("")
	all := len(v.began())
	v.secret = "u:another-password-2"
	if v.begin(""); len(v.began()) != all {
		t.Errorf("not %d reads", all)
	}
}

// Who tries again and can't wait, or meets a source that is busy, has the query that was there.
func TestLogBeginRetryInVain(t *testing.T) {
	v := visitLogs(t, &logWorld{streams: shops(9)})
	v.a.beginRead = time.Second
	first := saidOf(v.begin(""))
	v.now = v.now.Add(10 * time.Minute)
	v.hush(regexp.MustCompile(`.`))
	if got := saidOf(v.once(time.Hour, `,"retry":true,"timeout_ms":200`)); got != first {
		t.Error(got)
	}
}
