package pulsusfake

import (
	"encoding/binary"
	"io"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
)

// Logs takes log lines as a PulsusDB does, at POST /v1/logs (OTLP/HTTP, protobuf), and keeps them. The zero value takes all. It answers a few queries of them (logsquery.go).
type Logs struct {
	// Answer, if set, says what becomes of the nth request, from 1. What isn't taken isn't kept.
	Answer func(n int, lines []LogLine) LogsAnswer
	mu     sync.Mutex
	lines  []LogLine
	heads  []http.Header
}

// LogLine is a line with the time that its sender gave it, and the attributes of its resource.
type LogLine struct {
	At       time.Time
	Body     string
	Resource map[string]string
}

// LogsAnswer is an answer: 200 if Status is 0, and then the first Rejected lines aren't taken. Hang answers never.
type LogsAnswer struct {
	Status, Rejected int
	RetryAfter       string
	Hang             bool
}

// Lines are those that were taken, in order, a line that came twice twice.
func (l *Logs) Lines() []LogLine {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.lines)
}

// Heads are the headers of every request.
func (l *Logs) Heads() []http.Header {
	l.mu.Lock()
	defer l.mu.Unlock()
	return slices.Clone(l.heads)
}

func (l *Logs) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.URL.Path == "/api/logs/v1/query" {
		l.query(w, r)
		return
	}
	body, err := io.ReadAll(r.Body)
	lines, ok := readLogs(body)
	if r.Method != http.MethodPost || r.URL.Path != "/v1/logs" {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if err != nil || !ok || r.Header.Get("Content-Type") != "application/x-protobuf" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	l.mu.Lock()
	l.heads = append(l.heads, r.Header.Clone())
	n := len(l.heads)
	l.mu.Unlock()
	var a LogsAnswer
	if l.Answer != nil {
		a = l.Answer(n, lines)
	}
	if a.Hang {
		<-r.Context().Done()
		return
	}
	if a.RetryAfter != "" {
		w.Header().Set("Retry-After", a.RetryAfter)
	}
	if a.Status != 0 && a.Status != http.StatusOK {
		w.Header().Set("Location", "/elsewhere")
		w.WriteHeader(a.Status)
		_, _ = io.WriteString(w, "no, said "+r.Host) // #nosec G705 -- a test source, read by no browser
		return
	}
	l.mu.Lock()
	l.lines = append(l.lines, lines[a.Rejected:]...)
	l.mu.Unlock()
	var partly []byte
	if a.Rejected > 0 {
		partly = protowire.AppendVarint(protowire.AppendTag(nil, 1, protowire.VarintType), uint64(a.Rejected)) // #nosec G115 -- a test's number
	}
	w.Header().Set("Content-Type", "application/x-protobuf")
	_, _ = w.Write(protowire.AppendBytes(protowire.AppendTag(nil, 1, protowire.BytesType), partly))
}

// field is a field of a message: its bytes, or its number.
type field struct {
	num protowire.Number
	b   []byte
	n   uint64
}

// fields reads a message.
func fields(b []byte) (out []field, ok bool) {
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return nil, false
		}
		b = b[n:]
		f := field{num: num}
		if n = protowire.ConsumeFieldValue(num, typ, b); n < 0 {
			return nil, false
		}
		switch typ {
		case protowire.BytesType:
			f.b, _ = protowire.ConsumeBytes(b)
		case protowire.VarintType:
			f.n, _ = protowire.ConsumeVarint(b)
		case protowire.Fixed64Type:
			f.n = binary.LittleEndian.Uint64(b)
		}
		out, b = append(out, f), b[n:]
	}
	return out, true
}

// readLogs is the lines of an ExportLogsServiceRequest.
func readLogs(body []byte) ([]LogLine, bool) {
	good := true
	each := func(b []byte, num protowire.Number, fn func(field)) {
		fs, ok := fields(b)
		good = good && ok
		for _, f := range fs {
			if f.num == num {
				fn(f)
			}
		}
	}
	text := func(b []byte) (s string) { each(b, 1, func(f field) { s = string(f.b) }); return s }
	var out []LogLine
	each(body, 1, func(from field) {
		about := map[string]string{}
		each(from.b, 1, func(res field) {
			each(res.b, 1, func(kv field) { each(kv.b, 2, func(v field) { about[text(kv.b)] = text(v.b) }) })
		})
		each(from.b, 2, func(scope field) {
			each(scope.b, 2, func(rec field) {
				l := LogLine{Resource: maps.Clone(about)}
				each(rec.b, 1, func(f field) { l.At = time.Unix(0, int64(f.n)).UTC() }) // #nosec G115 -- a time
				each(rec.b, 5, func(f field) { l.Body = text(f.b) })
				for _, odd := range []protowire.Number{6, 7, 9, 10, 11} { // attributes, those dropped, trace, span, when it was seen
					each(rec.b, odd, func(f field) { l.Resource["odd"] = strconv.Itoa(int(f.num)) })
				}
				out = append(out, l)
			})
		})
	})
	return out, good && len(out) > 0
}
