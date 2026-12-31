package gateway

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

func onePath(id string) string { return "/api/dash/v1/traces/trace/" + id + "?tenant=demo" }

type jsonAttr = [3]any

// oneRead is a trace as its lines say it.
type oneRead struct {
	kinds                                           []string // of the lines, in their order
	TraceID                                         string   `json:"trace_id"`
	StartNs                                         string   `json:"start_ns"`
	Spans, Total                                    int
	Names, Keys                                     []string
	Cut                                             *string
	texts                                           []string
	resources                                       [][]jsonAttr
	ids                                             []string
	parent, end, name, kind, status, res, hid, flag []int
	start, dur                                      []int64
	path                                            *struct {
		Span             []int
		From, To, Unsure []int64
	}
	attrs   [][]jsonAttr
	events  [][][3]any
	links   [][][2]string
	message []string
	done    struct {
		Truncated       bool
		Warnings, Infos []string
	}
	failed json.RawMessage
}

func (o *oneRead) said(attrs []jsonAttr) []string {
	out := []string{}
	for _, a := range attrs {
		out = append(out, fmt.Sprintf("%s %s %s", o.Keys[int(a[0].(float64))], a[1], o.texts[int(a[2].(float64))]))
	}
	return out
}

// readLines puts a body together as a reader must: each thing after what it needs, nothing missing.
func readLines(t *testing.T, body io.Reader) *oneRead {
	t.Helper()
	o := &oneRead{}
	need := func(ok bool, what string) {
		t.Helper()
		if !ok {
			t.Fatalf("line %d (%s): %s", len(o.kinds), o.kinds[len(o.kinds)-1], what)
		}
	}
	dec := json.NewDecoder(body)
	for {
		var raw json.RawMessage
		if err := dec.Decode(&raw); err == io.EOF {
			return o
		} else if err != nil {
			t.Fatalf("after %v: %v", o.kinds[max(0, len(o.kinds)-3):], err)
		}
		var l struct {
			T            string
			At           int
			V            []string
			SpanID       []string `json:"span_id"`
			Parent, End  []int
			Name, Kind   []int
			Status       []int
			Resource     []int
			Hidden       []int
			Flags        []int
			Start, Dur   []int64
			Links        [][][2]string
			Events       [][][3]any
			Message      []string
			Attrs        [][]jsonAttr
			Completeness json.RawMessage
			Error        json.RawMessage
		}
		var kind struct{ T string }
		_ = json.Unmarshal(raw, &kind)
		o.kinds = append(o.kinds, kind.T)
		switch kind.T {
		case "head":
			need(len(o.kinds) == 1, "not the first line")
			if err := json.Unmarshal(raw, o); err != nil {
				t.Fatal(err)
			}
			continue
		case "path":
			need(o.path == nil && len(o.ids) == o.Spans, "a path before the tree")
			if err := json.Unmarshal(raw, &o.path); err != nil {
				t.Fatal(err)
			}
			continue
		}
		if err := json.Unmarshal(raw, &l); err != nil {
			t.Fatal(err)
		}
		known := func(attrs []jsonAttr) {
			for _, a := range attrs {
				need(int(a[0].(float64)) < len(o.Keys) && int(a[2].(float64)) < len(o.texts), "an attribute before its text")
			}
		}
		switch l.T {
		case "texts":
			need(l.At == len(o.texts), "texts out of order")
			o.texts = append(o.texts, l.V...)
		case "resource":
			need(l.At == len(o.resources), "resources out of order")
			for _, a := range l.Attrs {
				known(a)
			}
			o.resources = append(o.resources, l.Attrs...)
		case "tree":
			n := len(l.SpanID)
			need(l.At == len(o.ids) && n > 0 && n <= 10_000, "steps out of order")
			for _, c := range [][]int{l.Parent, l.End, l.Name, l.Kind, l.Status, l.Resource, l.Hidden, l.Flags} {
				need(len(c) == n, "columns of different lengths")
			}
			need(len(l.Start) == n && len(l.Dur) == n, "columns of different lengths")
			for i, p := range l.Parent {
				need(p < l.At+i && l.End[i] > l.At+i && l.End[i] <= o.Spans && l.Name[i] < len(o.Names) && l.Resource[i] < len(o.resources), "a step that names what isn't there")
			}
			o.ids, o.parent, o.end, o.name = append(o.ids, l.SpanID...), append(o.parent, l.Parent...), append(o.end, l.End...), append(o.name, l.Name...)
			o.kind, o.status, o.res = append(o.kind, l.Kind...), append(o.status, l.Status...), append(o.res, l.Resource...)
			o.hid, o.flag, o.start, o.dur = append(o.hid, l.Hidden...), append(o.flag, l.Flags...), append(o.start, l.Start...), append(o.dur, l.Dur...)
		case "detail":
			n := len(l.Attrs)
			need(l.At == len(o.attrs) && n > 0 && n <= 2000 && len(l.Events) == n && len(l.Links) == n && len(l.Message) == n, "details out of order")
			for i := range l.Attrs {
				known(l.Attrs[i])
			}
			o.attrs, o.events, o.links, o.message = append(o.attrs, l.Attrs...), append(o.events, l.Events...), append(o.links, l.Links...), append(o.message, l.Message...)
		case "end":
			need(len(o.ids) == o.Spans && len(o.attrs) == o.Spans, "the end before all steps")
			if err := json.Unmarshal(l.Completeness, &o.done); err != nil {
				t.Fatal(err)
			}
		case "error":
			o.failed = l.Error
		default:
			need(false, "unknown")
		}
	}
}

func (o *oneRead) whole() bool { return len(o.kinds) > 0 && o.kinds[len(o.kinds)-1] == "end" }

// steps says each step in full, in the order of their ids, so that two bodies can be compared whatever their lists' order is.
func (o *oneRead) steps() []string {
	out := make([]string, 0, len(o.ids))
	for i, id := range o.ids {
		parent, res := "", []string{"none"}
		if p := o.parent[i]; p >= 0 {
			parent = o.ids[p]
		}
		if r := o.res[i]; r >= 0 {
			res = o.said(o.resources[r])
		}
		events := []string{}
		for _, e := range o.events[i] {
			var attrs []jsonAttr
			b, _ := json.Marshal(e[2])
			_ = json.Unmarshal(b, &attrs)
			events = append(events, fmt.Sprintf("%v %v %q", e[0], e[1], o.said(attrs)))
		}
		out = append(out, fmt.Sprintf("%s<%s %s +%d %d k%d s%d h%d f%d below %d res %q attrs %q events %q links %v %q", id, parent, o.Names[o.name[i]], o.start[i], o.dur[i],
			o.kind[i], o.status[i], o.hid[i], o.flag[i], o.end[i]-i, res, o.said(o.attrs[i]), events, o.links[i], o.message[i]))
	}
	slices.Sort(out)
	return out
}

func getOne(t *testing.T, h http.Handler, id string, hdr ...string) *oneRead {
	t.Helper()
	rec := do(h, "GET", onePath(id), hdr...)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "application/x-ndjson" || !strings.Contains(rec.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatalf("%s: %d %v %.300s", id, rec.Code, rec.Header(), rec.Body.String())
	}
	return readLines(t, rec.Body)
}

// unit:trace-lines (T04-020), the server's own writer: what it answers for the made-up traces is what the fixtures say, line by
// line of the API's schema.
func TestTraceOneLines(t *testing.T) {
	_, h := madeUp(t)
	s := traceSchema(t, "TraceLine")
	for _, name := range []string{"typical", "quick", "plain", "other", "broken"} {
		body := do(h, "GET", onePath(tracegen.ID(name))).Body.String()
		for i, l := range strings.Split(strings.TrimSpace(body), "\n") {
			v, err := jsonschema.UnmarshalJSON(strings.NewReader(l))
			if err != nil {
				t.Fatalf("%s line %d: %v: %.200s", name, i+1, err, l)
			}
			if err := s.Validate(v); err != nil {
				t.Errorf("%s line %d: %v", name, i+1, err)
			}
		}
		got := readLines(t, strings.NewReader(body))
		if !got.whole() || got.path != nil || got.Cut != nil || got.Total != got.Spans || got.done.Truncated || len(got.done.Warnings) != 0 {
			t.Errorf("%s: %v, %+v", name, got.kinds, got.done)
		}
		if name == "broken" {
			continue
		}
		f, err := os.Open("../../../wire/fixtures/trace-lines/" + name + ".ndjson") //nolint:gosec // a fixture
		if err != nil {
			t.Fatal(err)
		}
		want := readLines(t, f)
		_ = f.Close()
		if g, w := got.steps(), want.steps(); !slices.Equal(g, w) || got.StartNs != want.StartNs || got.TraceID != want.TraceID {
			for i := range min(len(g), len(w)) {
				if g[i] != w[i] {
					t.Fatalf("%s: step\n%s, want\n%s", name, g[i], w[i])
				}
			}
			t.Errorf("%s: %d steps, want %d", name, len(g), len(w))
		}
	}
	// What is wrong with a trace is said of its steps.
	o := getOne(t, h, tracegen.ID("broken"))
	flags := map[string]int{}
	for i := range o.ids {
		flags[o.Names[o.name[i]]] |= o.flag[i]
	}
	for name, want := range map[string]int{"GET /cart": 0, "POST /quote": 1, "ring one": 2, "ring two": 0, "hydrate items": 0, "hydrate items again": 4, "GET /stock": 8, "warm cache": 16} {
		if flags[name] != want {
			t.Errorf("%s has flags %d, want %d", name, flags[name], want)
		}
	}
	if o.parent[0] != -1 || o.Names[o.name[0]] != "GET /cart" {
		t.Errorf("the first step sent is %s", o.Names[o.name[0]])
	}
}

// Numbers that a page can't hold exactly, and an event without a time.
func TestTraceOneNumbers(t *testing.T) {
	const id = "0af7651916cd43dd8448eb211c80319c"
	step := func(n, parent int, start, end int64, more string) string {
		p := ""
		if parent > 0 {
			p = fmt.Sprintf("%016x", parent)
		}
		return fmt.Sprintf(`{"traceId":%q,"spanId":"%016x","parentSpanId":%q,"name":"s<\u2028>&\"%d","startTimeUnixNano":"%d","endTimeUnixNano":"%d"%s}`, id, n, p, n, start, end, more)
	}
	body := func(steps ...string) string {
		return `{"resourceSpans":[{"scopeSpans":[{"spans":[` + strings.Join(steps, ",") + `]}]}]}`
	}
	answer := ""
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { writeJSONBody(w, answer) }))
	defer up.Close()
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	const at, far = int64(1767268800000000001), int64(1) << 53
	answer = body(step(1, 0, at, at+far-1, `,"events":[{"timeUnixNano":"0","name":"a"},{"timeUnixNano":"`+fmt.Sprint(at-5)+`","name":"b"},{"timeUnixNano":"`+fmt.Sprint(at+far)+`","name":"c"}]`))
	o := getOne(t, h, id)
	if o.StartNs != fmt.Sprint(at) || o.dur[0] != far-1 || o.res[0] != -1 || o.Names[o.name[0]] != "s<\u2028>&\"1" {
		t.Errorf("%+v", o)
	}
	if e := o.events[0]; len(e) != 3 || e[0][0] != nil || e[1][0] != -5.0 || e[2][0] != nil || e[1][1] != "b" {
		t.Errorf("events %v", e)
	}
	answer = body(step(1, 0, at, at+far, ""))
	wantError(t, "over 104 days", do(h, "GET", onePath(id)), 422, "too_broad", "/id", "trace.too_long")
	answer = `{}`
	rec := do(h, "GET", onePath(id))
	wantError(t, "nothing", rec, 404, "not_found", "/id", "trace.not_found")
	ofSchema(t, "nothing", "ErrorEnvelope", rec, nil)
}

// A large trace: all of 100,000 steps; more are cut to 100,000 with the path of all; one that is too large to read is said to be so.
func TestTraceOneLarge(t *testing.T) {
	if testing.Short() {
		t.Skip("large traces")
	}
	_, h := madeUp(t)
	o := getOne(t, h, tracegen.ID("wide"))
	if trees := slices.Collect(func(yield func(string) bool) {
		for _, k := range o.kinds {
			if k == "tree" && !yield(k) {
				return
			}
		}
	}); !o.whole() || o.Spans != 100_000 || o.Total != 100_000 || len(trees) != 10 || o.path != nil || o.done.Truncated {
		t.Errorf("wide: %d of %d in %d trees, %+v", o.Spans, o.Total, len(trees), o.done)
	}
	o = getOne(t, h, tracegen.ID("over"))
	if !o.whole() || o.Cut == nil || o.Spans != 100_000 || o.Total < 150_000 || o.path != nil || !o.done.Truncated || len(o.done.Warnings) == 0 {
		t.Errorf("over: %d of %d, cut %v, %+v", o.Spans, o.Total, o.Cut, o.done)
	}
	hidden := 0
	for _, n := range o.hid {
		hidden += n
	}
	if hidden != o.Total-o.Spans {
		t.Errorf("over: %d hidden of %d", hidden, o.Total-o.Spans)
	}
	// 120,000 steps that are read whole.
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = tracegen.WriteOTLP(w, tracegen.Batches(tracegen.ID("wide"), 120_000, 0))
	}))
	defer up.Close()
	h, _ = queryGateway(t, up.URL, pulsusdb.Options{})
	o = getOne(t, h, tracegen.ID("wide"))
	if !o.whole() || o.Cut != nil || o.Spans != 100_000 || o.Total != 120_000 || o.path == nil || !o.done.Truncated {
		t.Fatalf("120,000: %d of %d, %v, %+v", o.Spans, o.Total, o.path, o.done)
	}
	at := int64(0)
	for i, from := range o.path.From {
		if from != at || o.path.To[i] <= from || o.path.Span[i] < 0 || o.path.Span[i] >= o.Spans {
			t.Fatalf("stretch %d from %d after %d", i, from, at)
		}
		at = o.path.To[i]
	}
	if at != o.dur[0] || len(o.path.Unsure) != len(o.path.From) {
		t.Errorf("the path ends at %d of %d", at, o.dur[0])
	}
}

// The body is zipped for whom that suits, each line readable as it comes.
func TestTraceOneZipped(t *testing.T) {
	_, h := madeUp(t)
	id := tracegen.ID("typical")
	plain := do(h, "GET", onePath(id))
	if plain.Header().Get("Content-Encoding") != "" || !plain.Flushed || plain.Header().Get("X-Accel-Buffering") != "no" { // a proxy hands each line on
		t.Errorf("not asked for: %v", plain.Header())
	}
	for accept, want := range map[string]string{"gzip": "gzip", "br, GZIP;q=0.5": "gzip", "gzip;q=0": "", "br": "", "*": ""} {
		rec := do(h, "GET", onePath(id), "Accept-Encoding", accept)
		if rec.Header().Get("Content-Encoding") != want {
			t.Errorf("%s: %q", accept, rec.Header().Get("Content-Encoding"))
			continue
		}
		b := rec.Body.Bytes()
		if want == "gzip" {
			z, err := gzip.NewReader(bytes.NewReader(b))
			if err != nil {
				t.Fatal(err)
			}
			if b, err = io.ReadAll(z); err != nil {
				t.Fatal(err)
			}
		}
		if !bytes.Equal(b, plain.Body.Bytes()) {
			t.Errorf("%s: another body", accept)
		}
	}
}

// What is refused before anything is asked, in the form of the other routes.
func TestTraceOneRefused(t *testing.T) {
	fake, h := madeUp(t)
	const good = "0af7651916cd43dd8448eb211c80319c"
	for _, c := range []struct{ name, path, pointer, key string }{
		{"no tenant", "/api/dash/v1/traces/trace/" + good, "", "tenant.invalid"},
		{"a short id", onePath("ab"), "/id", "field.pattern"},
		{"17 digits", onePath(good[:17]), "/id", "field.pattern"},
		{"no digits", onePath(strings.Repeat("g", 32)), "/id", "field.pattern"},
		{"a path", onePath("..%2F..%2Ftags%2F..%2F..%2F..%2Fabcdef"), "/id", "field.pattern"},
		{"a query", onePath("0af7651916cd4%3Fq"), "/id", "field.pattern"},
		{"only zeros", onePath(strings.Repeat("0", 32)), "/id", "field.pattern"},
		{"at", onePath(good) + "&at=soon", "/at", "field.type"},
		{"at before time", onePath(good) + "&at=-1", "/at", "field.range"},
		{"at beyond time", onePath(good) + "&at=9223372036855", "/at", "field.range"},
	} {
		rec := do(h, "GET", c.path)
		wantError(t, c.name, rec, 400, "invalid", c.pointer, c.key)
		ofSchema(t, c.name, "ErrorEnvelope", rec, nil)
	}
	if n := len(fake.Requests()); n != 0 {
		t.Errorf("%d requests for what is refused", n)
	}
	if rec := do(h, "GET", onePath(strings.ToUpper(tracegen.ID("typical")))+"&at=1767268800000"); rec.Code != 200 {
		t.Errorf("capitals: %d", rec.Code)
	}
	wantError(t, "of the world, not there", do(h, "GET", onePath(good)), 404, "not_found", "/id", "trace.not_found")
	r := fake.Requests()
	if len(r) != 2 || r[0].Path != "/api/traces/v1/trace/"+tracegen.ID("typical") || r[1].Form.Get("start") != "" {
		t.Errorf("asked %+v", r)
	}
}

// Nothing of a trace is in the log: no id, no value.
func TestTraceOneLog(t *testing.T) {
	f := httptest.NewServer(pulsusfake.New(nil, pulsusfake.Options{Traces: true}))
	defer f.Close()
	h, logs := queryGateway(t, f.URL, pulsusdb.Options{})
	for _, id := range []string{tracegen.ID("typical"), "0af7651916cd43dd8448eb211c80319c"} {
		do(h, "GET", onePath(id))
		if s := logs.String(); strings.Contains(s, id) || strings.Contains(s, "made-up") || !strings.Contains(s, "/api/dash/v1/traces/trace/{id}") {
			t.Errorf("the log: %s", s)
		}
	}
}
