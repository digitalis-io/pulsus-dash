package gateway

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

// peakWhile is the most live heap while f runs, over what there was before.
func peakWhile(f func()) uint64 {
	var m runtime.MemStats
	live := func() uint64 { runtime.GC(); runtime.ReadMemStats(&m); return m.HeapAlloc }
	before, top := live(), uint64(0)
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			case <-time.After(3 * time.Millisecond):
				top = max(top, live())
			}
		}
	}()
	f()
	close(stop)
	<-done
	return top - min(top, before)
}

// lineMeter keeps nothing of an answer but how long its longest line is, and what its last one says.
type lineMeter struct {
	*httptest.ResponseRecorder
	line, longest, all int
	last               []byte
}

func (m *lineMeter) Write(b []byte) (int, error) {
	n := len(b)
	m.all += n
	for len(b) > 0 {
		if m.line == 0 {
			m.last = m.last[:0]
		}
		l, _, ended := bytes.Cut(b, []byte("\n"))
		m.last = append(m.last, l[:min(len(l), 100)]...)
		m.line += len(l)
		m.longest = max(m.longest, m.line)
		if b = b[min(len(b), len(l)+1):]; ended {
			m.line = 0
		}
	}
	return n, nil
}

// Whatever somebody writes into a trace, by the real route: what the server holds until the last line is written stays within a
// large place and the room to work, and no line is long.
func TestTraceGuardHostile(t *testing.T) {
	if raceOn || testing.Short() {
		t.Skip("bodies of up to 256 MB")
	}
	const at = int64(1767268800000000000)
	// spans writes n steps; start and took are in ns from the beginning, more is what a step has beside them.
	spans := func(n int, one func(i int) (parent, name string, start, took int64), more func(w io.Writer, i int)) func(io.Writer) {
		return func(w io.Writer) {
			_, _ = io.WriteString(w, `{"resourceSpans":[{"scopeSpans":[{"spans":[`)
			for i := 1; i <= n; i++ {
				parent, name, start, took := one(i)
				if i > 1 {
					_, _ = io.WriteString(w, ",")
				}
				if _, err := fmt.Fprintf(w, `{"spanId":"%016x","parentSpanId":"%s","name":"%s","kind":1,"startTimeUnixNano":"%d","endTimeUnixNano":"%d"`, i, parent, name, at+start, at+start+took); err != nil {
					return
				}
				if more != nil {
					more(w, i)
				}
				_, _ = io.WriteString(w, "}")
			}
			_, _ = io.WriteString(w, `]}]}]}`)
		}
	}
	const root = "0000000000000001"
	flat := func(i int) (string, string, int64, int64) {
		if i == 1 {
			return "", "all", 0, 1e12
		}
		return root, "one", int64(i) * 1000, 500
	}
	attrs := func(per int, one func(w io.Writer, k int)) func(io.Writer, int) {
		return func(w io.Writer, i int) {
			_, _ = io.WriteString(w, `,"attributes":[`)
			for k := range per {
				if k > 0 {
					_, _ = io.WriteString(w, ",")
				}
				one(w, i*per+k)
			}
			_, _ = io.WriteString(w, "]")
		}
	}
	long, control := strings.Repeat("k", 1000), strings.Repeat(`\u0001`, 1000)
	event := `{"timeUnixNano":"` + fmt.Sprint(at) + `","name":"%s","attributes":[` + strings.TrimSuffix(strings.Repeat(`{"key":"k","value":{"intValue":1}},`, 100), ",") + `]}`
	events := `,"events":[` + strings.TrimSuffix(strings.Repeat(fmt.Sprintf(`{"name":"%s"},`, control), 256), ",") + "]"
	pad, page := strings.Repeat("p", 230), strings.Repeat("v", 4080)
	for name, body := range map[string]func(io.Writer){
		"keys": spans(620, flat, attrs(100, func(w io.Writer, k int) { _, _ = fmt.Fprintf(w, `{"key":"%d%s","value":{"intValue":1}}`, k, long) })),
		"keys to escape": spans(620, flat, attrs(100, func(w io.Writer, k int) {
			_, _ = fmt.Fprintf(w, `{"key":"%d%s","value":{"intValue":1}}`, k, control)
		})),
		"names to escape": spans(20_000, func(i int) (string, string, int64, int64) {
			p, _, s, d := flat(i)
			return p, fmt.Sprint(i, control), s, d
		}, nil),
		"values to escape": spans(10_000, flat, attrs(1, func(w io.Writer, k int) {
			_, _ = fmt.Fprintf(w, `{"key":"k","value":{"stringValue":"%d%s%s%s%s"}}`, k, control, control, control, control)
		})),
		"events to escape": spans(150, flat, func(w io.Writer, _ int) { _, _ = io.WriteString(w, events) }),
		"events in pieces that don't fill their place": spans(300, flat, func(w io.Writer, i int) {
			_, _ = io.WriteString(w, `,"events":[`+strings.TrimSuffix(strings.Repeat(fmt.Sprintf(event, fmt.Sprint("e", i))+",", 220), ",")+"]")
		}),
		"steps one after the other": spans(250_000, flat, attrs(1, func(w io.Writer, k int) {
			_, _ = fmt.Fprintf(w, `{"key":"k","value":{"stringValue":"%d%s"}}`, k, pad)
		})),
		"steps one after the other, one over what is sent": spans(100_001, flat, nil),
		"steps without a caller": spans(250_000, func(i int) (string, string, int64, int64) {
			_, name, s, d := flat(i)
			return "00000000ffffffff", name, s, d
		}, nil),
		"beginnings": spans(250_000, func(i int) (string, string, int64, int64) { return "", "one", int64(i) * 1000, 500 }, nil),
		"each below the last": spans(250_000, func(i int) (string, string, int64, int64) {
			if i == 1 {
				return "", "all", 0, 1e12
			}
			return fmt.Sprintf("%016x", i-1), "one", int64(i) * 1000, 1e12 - 2000*int64(i)
		}, nil),
		// As much of all as there may be: 4 MB of names, 64 MB of attributes, and steps that cost the most to work out.
		"each below the last, and full": spans(250_000, func(i int) (string, string, int64, int64) {
			name, parent := "one", fmt.Sprintf("%016x", i-1)
			if i < 4000 {
				name = fmt.Sprint(i, long)
			}
			if i == 1 {
				return "", name, 0, 1e12
			}
			return parent, name, int64(i) * 1000, 1e12 - 2000*int64(i)
		}, func(w io.Writer, i int) {
			if i < 16_000 {
				_, _ = fmt.Fprintf(w, `,"attributes":[{"key":"k","value":{"stringValue":"%d%s"}}]`, i, page)
			}
		}),
	} {
		h, _ := guarded(t, func(w http.ResponseWriter, _ *http.Request) {
			b := bufio.NewWriterSize(jsonOf(w), 32<<10)
			body(b)
			_ = b.Flush()
		}, pulsusdb.Options{}, traceTimes{all: time.Hour}, nil)
		var m *lineMeter
		most := peakWhile(func() {
			m = &lineMeter{ResponseRecorder: httptest.NewRecorder()}
			h.ServeHTTP(m, httptest.NewRequest("GET", "/api/dash/v1/traces/trace/"+tracegen.ID("wide")+"?tenant=a", nil))
		})
		t.Logf("%s: %d, %.1f MB held at most, %d MB sent, the longest line %.1f MB", name, m.Code, float64(most)/1e6, m.all/1e6, float64(m.longest)/1e6)
		if m.Code != 200 || !strings.HasPrefix(string(m.last), `{"t":"end"`) {
			t.Errorf("%s: %d, ends with %.300s", name, m.Code, m.last)
		}
		if most > 96_000_000+roomToWrite {
			t.Errorf("%s: %d bytes were held", name, most)
		}
		// With names and keys the longest is the first one, which has all of them; else that of the path or the tree.
		if m.longest > 12_000_000 || (strings.HasPrefix(name, "keys") || strings.HasPrefix(name, "names")) && m.longest > 8_100_000 {
			t.Errorf("%s: a line of %d bytes", name, m.longest)
		}
	}
}

// roomToWrite is what a read may hold beside what it counts: the step that is being read, what a deep trace takes to work out who
// held it, the parts of a line, the zip.
const roomToWrite = 8_000_000
