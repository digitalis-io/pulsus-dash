package tracegen

import (
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"iter"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

const base = "/api/traces/v1/"

// maxWindow is the longest time that is made up at once; a source has such a limit, too.
const maxWindow = int64(8 * 24 * time.Hour)

// Serves reports whether Serve answers path.
func Serves(path string) bool { return strings.HasPrefix(path, base) }

// Serve answers the routes of traces from the world, as a PulsusDB does: a trace by its id, a search, tags and
// their values, and numbers over time. The named traces are found by their ids alone.
func Serve(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, base)
	w.Header().Set("X-Pulsus-Query-Id", "fake-traces")
	id, isTrace := strings.CutPrefix(path, "trace/")
	tag, isTag := strings.CutPrefix(path, "tag/")
	tag, isValues := strings.CutSuffix(tag, "/values")
	switch {
	case r.Method != http.MethodGet:
		w.WriteHeader(http.StatusMethodNotAllowed)
	case isTrace:
		t, ok := ByID(strings.ToLower(id))
		if !ok {
			refuse(w, http.StatusNotFound, "trace not found")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = WriteOTLP(w, t) // the reader has gone
	case path == "search":
		answer(w, r, search)
	case path == "metrics/query_range":
		answer(w, r, metrics)
	case path == "tags":
		answer(w, r, tags)
	case isTag && isValues:
		answer(w, r, func(a ask) (any, error) { return values(a, tag) })
	default:
		refuse(w, http.StatusNotFound, "not found")
	}
}

func refuse(w http.ResponseWriter, status int, text string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, text) //nolint:gosec // plain text, in development alone
}

type object = map[string]any

// ask is what a request says.
type ask struct {
	q           *query
	from, to    int64 // ns
	step        int64 // ns
	limit, spss int
	gone        func() bool // nobody waits any more
}

func answer(w http.ResponseWriter, r *http.Request, f func(ask) (any, error)) {
	a, err := readAsk(r)
	var body any
	if err == nil {
		body, err = f(a)
	}
	switch {
	case a.gone():
	case err != nil:
		refuse(w, http.StatusBadRequest, err.Error())
	default:
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(body) // the reader has gone
	}
}

func readAsk(r *http.Request) (ask, error) {
	v := r.URL.Query()
	a := ask{gone: func() bool { return r.Context().Err() != nil }}
	now := time.Now().UnixNano()
	num := func(key string, def int64) int64 {
		n, err := strconv.ParseInt(v.Get(key), 10, 64)
		if err != nil {
			return def
		}
		return n
	}
	a.to = min(num("end", now), now)
	a.from = num("start", a.to-int64(time.Hour))
	a.limit, a.spss = int(num("limit", 20)), int(num("spss", 3))
	if a.to-a.from > maxWindow {
		return a, fmt.Errorf("at most 8 days are made up at once")
	}
	if a.spss > 100 {
		return a, fmt.Errorf("spss is at most 100")
	}
	a.step = int64(time.Minute)
	if s := v.Get("step"); s != "" {
		d, err := time.ParseDuration(s)
		if err != nil || d < time.Second {
			return a, fmt.Errorf("a step is a duration of 1s or more")
		}
		a.step = int64(d)
	}
	q := v.Get("q")
	if q == "" {
		q = "{ }"
	}
	var err error
	a.q, err = parse(q)
	return a, err
}

// traces goes through the world's traces of a time, each with its steps, the most recent first.
func (a ask) traces(from, to int64) iter.Seq[[]*step] {
	return func(yield func([]*step) bool) {
		for t := range between(from, to) {
			if a.gone() || !yield(stepsOf(t)) {
				return
			}
		}
	}
}

// stepsOf are a trace's steps as a query sees them.
func stepsOf(t Trace) []*step {
	var out []*step
	start, end := int64(math.MaxInt64), int64(0)
	for sp := range t.Spans {
		start, end = min(start, sp.Start), max(end, sp.End)
		out = append(out, &step{Span: sp, trace: t.ID})
	}
	for _, s := range out {
		s.first, s.tStart, s.tEnd, s.nestedIsFirst = out[0].Span, start, end, s.Parent == ""
	}
	return out
}

func jobsDone() object { return object{"completedJobs": 1, "totalJobs": 1} }

func search(a ask) (any, error) {
	if a.q.fn != "" {
		return nil, fmt.Errorf("type mismatch: a search takes no metrics function")
	}
	out := []object{}
	for steps := range a.traces(a.from, a.to) {
		var found []*step
		for _, set := range a.q.sets {
			n := len(found)
			for _, s := range steps {
				if set(s) && !slices.Contains(found, s) {
					found = append(found, s)
				} else if set(s) {
					n--
				}
			}
			if n == len(found) { // this { … } found nothing
				found = nil
				break
			}
		}
		if len(found) == 0 {
			continue
		}
		spans := []object{}
		for _, s := range found[:min(len(found), a.spss)] {
			spans = append(spans, a.found(s))
		}
		first := steps[0]
		out = append(out, object{"traceID": first.trace, "rootServiceName": find(first.Res.Attrs, "service.name"),
			"rootTraceName": first.Name, "startTimeUnixNano": strconv.FormatInt(first.tStart, 10),
			"durationMs": (first.tEnd - first.tStart) / ms, "spanSets": []object{{"matched": len(found), "spans": spans}}})
		if len(out) >= a.limit {
			break
		}
	}
	return object{"traces": out, "metrics": jobsDone()}, nil
}

// found is a step in a search: times always, the name and other fields when they were asked for.
func (a ask) found(s *step) object {
	attrs := []object{}
	o := object{"spanID": s.ID, "startTimeUnixNano": strconv.FormatInt(s.Start, 10), "durationNanos": strconv.FormatInt(max(0, s.End-s.Start), 10)}
	for _, f := range a.q.fields {
		v := f.of(s)
		switch {
		case f == (field{key: "name"}):
			o["name"] = s.Name
		case v != nil && f.key != "duration":
			attrs = append(attrs, object{"key": f.key, "value": plainValue(v)})
		}
	}
	o["attributes"] = attrs
	return o
}

// plainValue is a value as an answer has it: keywords as text, durations in seconds.
func plainValue(v any) object {
	switch v := v.(type) {
	case keyword:
		return anyValue(string(v))
	case time.Duration:
		return anyValue(v.Seconds())
	}
	return anyValue(v)
}

// tags lists where attributes stand in the last hour's requests.
func tags(a ask) (any, error) {
	seen := map[string]map[string]bool{"resource": {}, "span": {}, "event": {}}
	add := func(scope string, attrs []Attr) {
		for _, at := range attrs {
			seen[scope][at.Key] = true
		}
	}
	for steps := range a.traces(max(a.from, a.to-int64(time.Hour)), a.to) {
		for _, s := range steps {
			add("resource", s.Res.Attrs)
			add("span", s.Attrs)
			for _, e := range s.Events {
				add("event", e.Attrs)
			}
		}
	}
	scopes := []object{{"name": "intrinsic", "tags": []string{"duration", "kind", "name", "nestedSetParent", "rootName",
		"span:id", "span:parentID", "status", "statusMessage", "trace:duration", "trace:id"}}}
	for _, scope := range []string{"event", "resource", "span"} {
		names := []string{}
		for n := range seen[scope] {
			names = append(names, n)
		}
		slices.Sort(names)
		scopes = append(scopes, object{"name": scope, "tags": names})
	}
	return object{"scopes": scopes, "truncated": false}, nil
}

func values(a ask, tag string) (any, error) {
	p := &parser{toks: []string{tag}}
	f, err := p.field()
	if err != nil {
		return nil, err
	}
	type found struct{ typ, text string }
	seen := map[found]bool{}
	for steps := range a.traces(a.from, a.to) {
		for _, s := range steps {
			if v := f.of(s); v != nil && a.q.sets[0](s) {
				seen[found{typeOf(v), text(v)}] = true
			}
		}
	}
	out := []object{}
	for v := range seen {
		out = append(out, object{"type": v.typ, "value": v.text})
	}
	slices.SortFunc(out, func(x, y object) int { return cmp.Compare(x["value"].(string), y["value"].(string)) })
	return object{"tagValues": out, "truncated": false}, nil
}

func typeOf(v any) string {
	switch v.(type) {
	case int64:
		return "int"
	case float64:
		return "float"
	case bool:
		return "bool"
	case time.Duration:
		return "duration"
	case keyword:
		return "keyword"
	}
	return "string"
}

func text(v any) string { return fmt.Sprint(v) }
