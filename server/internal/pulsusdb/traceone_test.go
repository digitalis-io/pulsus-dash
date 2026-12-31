package pulsusdb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

const oneTrace = "0af7651916cd43dd8448eb211c80319c"

// spanJSON is a step of oneTrace; more are further members, each with a comma before it.
func spanJSON(id, parent int, name, more string) string {
	p := ""
	if parent > 0 {
		p = fmt.Sprintf("%016x", parent)
	}
	return fmt.Sprintf(`{"traceId":%q,"spanId":"%016x","parentSpanId":%q,"name":%q,"kind":2,"startTimeUnixNano":"%d","endTimeUnixNano":"%d"%s}`,
		oneTrace, id, p, name, 1_000_000+id, 9_000_000-id, more)
}

func attrJSON(key, value string) string { return `{"key":"` + key + `","value":` + value + `}` }

func strJSON(key, text string) string { return attrJSON(key, `{"stringValue":"`+text+`"}`) }

const placeA = `"resource":{"attributes":[{"key":"place","value":{"stringValue":"a"}}]}`

func blockJSON(resource string, spans ...string) string {
	list := `"scopeSpans":[{"scope":{"name":"lib","attributes":[{"key":"of the scope","value":{"stringValue":"x"}}]},"spans":[` + strings.Join(spans, ",") + `]}]`
	if resource == "" {
		return "{" + list + "}"
	}
	return "{" + resource + "," + list + "}"
}

func traceJSON(blocks ...string) string {
	return `{"resourceSpans":[` + strings.Join(blocks, ",") + `]}`
}

// readTrace asks a client with options o for oneTrace of a source that answers with h.
func readTrace(t *testing.T, h http.HandlerFunc, o Options, mod ...func(*TraceQuery)) (*Trace, *upstream, error) {
	t.Helper()
	u := newUpstream(t, h)
	q := TraceQuery{ID: oneTrace, AtMs: -1}
	for _, m := range mod {
		m(&q)
	}
	tr, err := New(o).Trace(ctxWithin(t, 60*time.Second), rcFor(testBinding(u.URL)), q)
	return tr, u, err
}

func mustRead(t *testing.T, body string, o Options) *Trace {
	t.Helper()
	tr, _, err := readTrace(t, answer(200, body), o)
	if err != nil {
		t.Fatalf("%v", err)
	}
	return tr
}

// attrText is an attribute as text: key, type, value.
func attrText(tr *Trace, attrs []TraceAttr) []string {
	out := []string{}
	for _, a := range attrs {
		out = append(out, fmt.Sprintf("%s %c %s", tr.Key(a.Key), a.Type, tr.Value(a.Value)))
	}
	return out
}

func detailOf(tr *Trace, i int) TraceDetail {
	var d TraceDetail
	tr.Detail(i, &d)
	return d
}

func has(list []string, part string) bool {
	return slices.ContainsFunc(list, func(s string) bool { return strings.Contains(s, part) })
}

// unit:trace-decode (T06-031, T04-020): a made-up trace is read with all that it has, in one GET decorated from the binding.
func TestTraceRead(t *testing.T) {
	made, _ := tracegen.Named("typical")
	var b strings.Builder
	if err := tracegen.WriteOTLP(&b, made); err != nil {
		t.Fatal(err)
	}
	id := tracegen.ID("typical")
	tr, u, err := readTrace(t, answer(200, b.String(), "X-Pulsus-Query-Id", "q-1"), Options{}, func(q *TraceQuery) { q.ID, q.AtMs = strings.ToUpper(id), 1767268800000 })
	if err != nil {
		t.Fatal(err)
	}
	const day = 86_400_000
	r := u.requests()
	if len(r) != 1 || r[0].Method != "GET" || r[0].Path != "/api/traces/v1/trace/"+id ||
		r[0].Form.Get("start") != fmt.Sprint(int64(1767268800000-day)*1e6) || r[0].Form.Get("end") != fmt.Sprint(int64(1767268800000+day)*1e6) {
		t.Errorf("asked %+v", r)
	}
	at := map[uint64]int{}
	for i := range tr.Len() {
		at[tr.Step(i).ID] = i
	}
	n, resources := 0, map[int32]bool{}
	for sp := range made.Spans {
		n++
		i, ok := at[mustHex(t, sp.ID)]
		if !ok {
			t.Fatalf("step %s is missing", sp.Name)
		}
		parent := uint64(0)
		if sp.Parent != "" {
			parent = mustHex(t, sp.Parent)
		}
		want := tracefacts.Step{ID: mustHex(t, sp.ID), Parent: parent, Start: sp.Start, End: sp.End, Kind: uint8(sp.Kind), Status: uint8(sp.Status)} //nolint:gosec // small
		if got := *tr.Step(i); got != want || string(tr.NameText(tr.Name(i))) != sp.Name {
			t.Errorf("%s: %+v, want %+v", sp.Name, got, want)
		}
		d := detailOf(tr, i)
		if string(tr.Value(d.Message)) != sp.Message || !slices.Equal(attrText(tr, d.Attrs), madeAttrs(sp.Attrs)) || len(d.Events) != len(sp.Events) {
			t.Errorf("%s: %q %q", sp.Name, attrText(tr, d.Attrs), tr.Value(d.Message))
		}
		for k, e := range d.Events {
			if w := sp.Events[k]; e.At != w.At || string(tr.Value(e.Name)) != w.Name || !slices.Equal(attrText(tr, e.Attrs), madeAttrs(w.Attrs)) {
				t.Errorf("%s: event %+v", sp.Name, e)
			}
		}
		res := tr.Resource(i)
		resources[res] = true
		if got := attrText(tr, tr.ResourceAttrs(res, nil)); !slices.Equal(got, madeAttrs(sp.Res.Attrs)) {
			t.Errorf("%s: resource %q", sp.Name, got)
		}
	}
	if tr.Len() != n || len(resources) != 8 || tr.Resources() != 8 || tr.Cut != "" || tr.ID != id {
		t.Errorf("%d steps of %d, %d resources, cut %q", tr.Len(), n, tr.Resources(), tr.Cut)
	}
	if c := tr.Completeness; c.Truncated || len(c.Warnings)+len(c.Infos) != 0 || c.QueryID != "q-1" {
		t.Errorf("%+v", c)
	}
}

func mustHex(t *testing.T, s string) (v uint64) {
	t.Helper()
	if _, err := fmt.Sscanf(s, "%016x", &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func madeAttrs(attrs []tracegen.Attr) []string {
	out := []string{}
	for _, a := range attrs {
		typ := map[string]string{"string": "s", "int64": "i", "float64": "d", "bool": "b"}[fmt.Sprintf("%T", a.Value)]
		out = append(out, fmt.Sprintf("%s %s %v", a.Key, typ, a.Value))
	}
	return out
}

// What a source may write in more than one way, and what it may leave out.
func TestTraceForms(t *testing.T) {
	odd := spanJSON(1, 0, "first", `,"attributes":[`+strings.Join([]string{
		attrJSON("whole", `{"intValue":"-7"}`), attrJSON("bare", `{"intValue":7}`), attrJSON("part", `{"doubleValue":1500000.5}`), attrJSON("nan", `{"doubleValue":"NaN"}`),
		attrJSON("yes", `{"boolValue":true}`), attrJSON("raw", `{"bytesValue":"AQID"}`), attrJSON("none", `{}`), attrJSON("null", `null`),
		attrJSON("list", `{"arrayValue":{"values":[{"stringValue":"a\"b"},{"intValue":"2"},{"arrayValue":{}},{"kvlistValue":{"values":[{"key":"k","value":{"boolValue":false}},{"value":{"doubleValue":0.5},"key":"l"}]}}]}}`),
		`{"value":{"stringValue":"turned"},"key":"after"}`, `{"value":{"stringValue":"of nothing"}}`}, ",")+
		`],"status":{"code":"STATUS_CODE_ERROR","message":"no"},"events":[{"name":"never","timeUnixNano":"0"},{"timeUnixNano":5,"attributes":[`+strJSON("e", "1")+`]}],
		"links":[{"traceId":"0AF7651916CD43DD","spanId":"00000000000000ff"},{"traceId":"../..","spanId":"00000000000000ff"},{"traceId":"0af7651916cd43dd"}],"unknown":{"a":[1,{"b":null}]}`)
	runs := `{"traceId":"` + oneTrace + `","spanId":"0000000000000002","parentSpanId":"zz","name":"goes on","kind":"SPAN_KIND_CONSUMER","startTimeUnixNano":1000000,"status":null,"attributes":null,"events":null,"links":null}`
	tr := mustRead(t, `{"more":[],"resourceSpans":[`+strings.Join([]string{
		blockJSON("", odd),
		`{"scopeSpans":[{"spans":[` + runs + `]}],` + placeA + `}`, // its resource comes last
		blockJSON(placeA, spanJSON(3, 1, "third", "")),
		blockJSON(`"resource":{}`, spanJSON(4, 1, "third", "")),
		blockJSON(placeA), `{}`,
	}, ",")+`]}`, Options{})
	if tr.Len() != 4 || tr.Cut != "" {
		t.Fatalf("%d steps, cut %q", tr.Len(), tr.Cut)
	}
	d := detailOf(tr, 0)
	want := []string{"whole i -7", "bare i 7", "part d 1500000.5", "nan d NaN", "yes b true", `raw x "AQID"`, "none x null", "null x null",
		`list x ["a\"b",2,[],{"k":false,"l":0.5}]`, "after s turned", " s of nothing"}
	if got := attrText(tr, d.Attrs); !slices.Equal(got, want) {
		t.Errorf("attributes\n%q, want\n%q", got, want)
	}
	if string(tr.Value(d.Message)) != "no" || tr.Step(0).Status != 2 || len(d.Events) != 2 || d.Events[0].At != 0 || d.Events[1].At != 5 || len(d.Events[1].Attrs) != 1 {
		t.Errorf("%+v, %+v", tr.Step(0), d.Events)
	}
	if !slices.Equal(d.Links, []TraceLink{{0, 0x0af7651916cd43dd, 0xff}}) {
		t.Errorf("links %+v", d.Links)
	}
	if s := tr.Step(1); s.Kind != tracefacts.Consumer || s.End != 0 || s.Parent != 0 || s.Flags != tracefacts.Orphan || s.Start != 1_000_000 {
		t.Errorf("what goes on: %+v", s)
	}
	if tr.Resource(0) != -1 || tr.Resource(1) != tr.Resource(2) || tr.Resource(3) == tr.Resource(2) || tr.Resource(3) < 0 || tr.Resources() != 2 {
		t.Errorf("resources %d %d %d %d", tr.Resource(0), tr.Resource(1), tr.Resource(2), tr.Resource(3))
	}
	if d := detailOf(tr, 2); len(d.Attrs)+len(d.Events)+len(d.Links) != 0 || len(tr.Value(d.Message)) != 0 {
		t.Errorf("a step without anything has %+v", d)
	}
	if c := tr.Completeness; !c.Truncated || !has(c.Warnings, "2 attributes, events and links were left out") {
		t.Errorf("two links that name nothing: %+v", c)
	}
}

// What is left out is counted and said.
func TestTraceCaps(t *testing.T) {
	var many []string
	for i := range 130 {
		many = append(many, strJSON(fmt.Sprintf("k%d", i), strings.Repeat("é", 2100)))
	}
	list := `[` + strings.Join(many, ",") + `]`
	event, link := `{"timeUnixNano":"5","name":"e"}`, `{"traceId":"`+oneTrace+`","spanId":"00000000000000ff"}`
	full := spanJSON(1, 0, strings.Repeat("n", 1100), `,"attributes":`+list+`,"events":[{"attributes":`+list+`}`+strings.Repeat(","+event, 299)+`],"links":[`+link+strings.Repeat(","+link, 199)+`]`)
	tr := mustRead(t, traceJSON(blockJSON(placeA, full, spanJSON(2, 1, "of another", `,"traceId":"ffff"`), spanJSON(0, 1, "no id", ""),
		`{"spanId":"0000000000000009"}`, `{"spanId":"no hex at all...","startTimeUnixNano":"7"}`)), Options{})
	d := detailOf(tr, 0)
	if tr.Len() != 1 || len(d.Attrs) != 128 || len(d.Events) != 256 || len(d.Events[0].Attrs) != 128 || len(d.Links) != 128 {
		t.Fatalf("%d steps, %d attributes, %d events, %d links", tr.Len(), len(d.Attrs), len(d.Events), len(d.Links))
	}
	if v := string(tr.Value(d.Attrs[0].Value)); v != strings.Repeat("é", 2048)+"…" {
		t.Errorf("a long value has %d bytes", len(v))
	}
	if v := string(tr.NameText(tr.Name(0))); v != strings.Repeat("n", 1024)+"…" {
		t.Errorf("a long name has %d bytes", len(v))
	}
	c := tr.Completeness
	for _, w := range []string{"120 attributes, events and links were left out", "257 long names and values were cut", "1 step of another trace was left out", "3 steps without a usable id or beginning were left out"} {
		if !has(c.Warnings, w) {
			t.Errorf("%q isn't said: %q", w, c.Warnings)
		}
	}
	if !c.Truncated {
		t.Error("not marked as truncated")
	}
}

// No string of the source leaves with the address or the credentials of the binding in it, nor with a part of them where it was cut.
func TestTraceRedacted(t *testing.T) {
	var host string
	const secret = "correct-horse-battery"
	h := func(w http.ResponseWriter, r *http.Request) {
		host = r.Host
		bad := "x " + host + " y " + secret
		// The end of a kept string falls into the secret, wherever that is.
		long := strings.Repeat("a", 4090) + secret
		var longer []string
		for i := range 40 {
			longer = append(longer, strJSON(fmt.Sprintf("l%d", i), strings.Repeat("a", (16<<10)-20+i)+secret))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, traceJSON(blockJSON(`"resource":{"attributes":[`+strJSON(bad, bad)+`]}`, spanJSON(1, 0, bad, `,"attributes":[`+strings.Join(append(longer, strJSON(bad, bad), strJSON("long", long),
			attrJSON("list", `{"arrayValue":{"values":[{"stringValue":"`+bad+`"},{"kvlistValue":{"values":[`+strJSON(bad, bad)+`]}}]}}`)), ",")+
			`],"events":[{"timeUnixNano":"5","name":"`+bad+`","attributes":[`+strJSON(bad, bad)+`]}],"status":{"message":"`+bad+`"}`))))
	}
	u := newUpstream(t, h)
	b := testBinding(u.URL)
	b.CredentialsRef = "ref"
	tr, err := New(Options{Secrets: func(string) (string, error) { return "reader:" + secret, nil }}).
		Trace(ctxWithin(t, 10*time.Second), rcFor(b), TraceQuery{ID: oneTrace, AtMs: -1})
	if err != nil {
		t.Fatal(err)
	}
	var all []string
	for i := range tr.Keys() {
		all = append(all, string(tr.Key(uint32(i)))) //nolint:gosec // few
	}
	for i := range tr.Values() {
		all = append(all, string(tr.Value(uint32(i)))) //nolint:gosec // few
	}
	all = append(all, string(tr.NameText(tr.Name(0))))
	red := 0
	for _, s := range all {
		if strings.Contains(s, host) || strings.Contains(s, "correct") || strings.HasSuffix(strings.TrimSuffix(s, "…"), "co") {
			t.Errorf("%d bytes with a secret: …%s", len(s), s[max(0, len(s)-40):])
		}
		if strings.Contains(s, redactedText) {
			red++
		}
	}
	if red < 4 {
		t.Errorf("%d of %d strings were redacted", red, len(all))
	}
}

// unit:trace-over (T06-031): a trace that is too large is no error: what is whole is kept, and the source is told to stop.
func TestTraceOver(t *testing.T) {
	ended := make(chan struct{}, 1)
	// An endless trace of one block. Its resource comes first or never.
	endless := func(resource string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			head := `{"resourceSpans":[{` + resource + `"scopeSpans":[{"spans":[`
			_, _ = io.WriteString(w, head+spanJSON(1, 0, "first", ""))
			for i := 2; r.Context().Err() == nil; i++ {
				if _, err := io.WriteString(w, ","+spanJSON(i, 1, "one", `,"attributes":[`+strJSON("n", fmt.Sprint(i))+`]`)); err != nil {
					break
				}
			}
			ended <- struct{}{}
		}
	}
	for _, c := range []struct {
		name, resource string
		limits         Limits
		cut            string
		steps          int
	}{
		{"bytes", placeA + ",", Limits{DataBody: 100_000}, CutBytes, 0}, {"bytes, no resource yet", "", Limits{DataBody: 100_000}, CutBytes, 0},
		{"steps", placeA + ",", Limits{TraceSpans: 3000}, CutSpans, 3000}, {"steps, no resource yet", "", Limits{TraceSpans: 3000}, CutSpans, 3000},
	} {
		tr, _, err := readTrace(t, endless(c.resource), Options{Limits: c.limits})
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		select {
		case <-ended:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: the source wasn't told to stop", c.name)
		}
		if tr.Cut != c.cut || c.steps > 0 && tr.Len() != c.steps || tr.Len() < 300 || !tr.Completeness.Truncated {
			t.Errorf("%s: %d steps, cut %q, %+v", c.name, tr.Len(), tr.Cut, tr.Completeness)
		}
		last := tr.Len() - 1
		if d := detailOf(tr, last); len(d.Attrs) != 1 || string(tr.Value(d.Attrs[0].Value)) != fmt.Sprint(last+1) || tr.Step(last).End == 0 {
			t.Errorf("%s: the last step isn't whole: %+v", c.name, tr.Step(last))
		}
		if known := tr.Resource(last) >= 0; known != (c.resource != "") || known == has(tr.Completeness.Warnings, "have no resource") {
			t.Errorf("%s: resource %d, %q", c.name, tr.Resource(last), tr.Completeness.Warnings)
		}
	}
	// As many steps as may be, and no more: whole.
	if tr := mustRead(t, traceJSON(blockJSON(placeA, spanJSON(1, 0, "a", ""), spanJSON(2, 1, "b", ""))), Options{Limits: Limits{TraceSpans: 2}}); tr.Cut != "" || tr.Len() != 2 {
		t.Errorf("just as many: %d, cut %q", tr.Len(), tr.Cut)
	}
	// Just as many bytes.
	whole := traceJSON(blockJSON(placeA, spanJSON(1, 0, "a", "")))
	if tr := mustRead(t, whole, Options{Limits: Limits{DataBody: int64(len(whole))}}); tr.Cut != "" {
		t.Errorf("just as many bytes: cut %q", tr.Cut)
	}
	// Not one whole step within the limit: nothing can be shown of it.
	if _, _, err := readTrace(t, answer(200, whole), Options{Limits: Limits{DataBody: 100}}); kindOf(err) != KindTooBroad {
		t.Errorf("no whole step: %v", err)
	}
	// A body that breaks off is an error, not a smaller trace.
	if _, _, err := readTrace(t, answer(200, whole[:len(whole)-10]), Options{}); kindOf(err) != KindProtocol {
		t.Errorf("broken off: %v", err)
	}
}

// After the room for attributes is used up steps come without theirs, but with their resource, whenever that comes.
func TestTraceAttributesRunOut(t *testing.T) {
	// Whatever it is that no longer fits: an attribute, the name of an event or one of its attributes, a message.
	forms := map[string]string{
		"attributes": `,"attributes":[%s,%s],"status":{"message":"why","code":2}`,
		"events":     `,"events":[{"name":"short","attributes":[%s,{"key":"n","value":{"intValue":"1"}}],"timeUnixNano":"7"},{"timeUnixNano":"8","name":"b","attributes":[%s]}],"attributes":[],"status":{"code":2}`,
		"names":      `,"events":[{"name":"%.700s","timeUnixNano":"7"},{"name":"%.700s","attributes":[],"timeUnixNano":"8"}],"status":{"code":2}`,
		"messages":   `,"status":{"message":"%.700s","code":1,"code":2},"links":[{"traceId":"%.0s"}]`,
	}
	for form, more := range forms {
		t.Run(form, func(t *testing.T) { runOut(t, form, more) })
	}
}

func runOut(t *testing.T, form, more string) {
	var spans []string
	for i := 1; i <= 400; i++ {
		text := func(k int) string {
			s := fmt.Sprintf("%d.%d %s", i, k, strings.Repeat("x", 900))
			if form == "attributes" || form == "events" {
				return strJSON("text", s)
			}
			return s
		}
		spans = append(spans, spanJSON(i, i-1, "step", fmt.Sprintf(more, text(1), text(2))))
	}
	said := 1
	if form == "messages" { // and the links that name nothing
		said = 2
	}
	list := `"scopeSpans":[{"spans":[` + strings.Join(spans, ",") + `]}]`
	for name, block := range map[string]string{"first": "{" + placeA + "," + list + "}", "last": "{" + list + "," + placeA + "}"} {
		tr := mustRead(t, traceJSON(block), Options{Limits: Limits{TraceAttrs: 100_000}})
		with := 0
		for i := range tr.Len() {
			if d := detailOf(tr, i); len(d.Attrs)+len(d.Events)+len(d.Links) > 0 || d.Message > 0 {
				with++
			}
			if s := tr.Step(i); s.Status != 2 || s.ID != uint64(i)+1 || s.Parent != uint64(i) { //nolint:gosec // few
				t.Fatalf("%s: step %d is %+v", name, i, s)
			}
			if r := tr.Resource(i); r < 0 || !slices.Equal(attrText(tr, tr.ResourceAttrs(r, nil)), []string{"place s a"}) {
				t.Fatalf("%s: step %d has resource %d", name, i, r)
			}
		}
		if tr.Len() != 400 || with < 30 || with > 150 || !has(tr.Completeness.Warnings, fmt.Sprintf("%d steps have no attributes", 400-with)) || len(tr.Completeness.Warnings) != said || !tr.Completeness.Truncated {
			t.Errorf("%s: %d steps, %d with attributes, %q", name, tr.Len(), with, tr.Completeness.Warnings)
		}
	}
}

// live is how much of the heap is in use.
func live() int {
	var m runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&m)
	return int(m.HeapAlloc) //nolint:gosec // small enough
}

// peakWhile is the most live heap while f runs, over what there was before.
func peakWhile(f func()) int {
	before := live()
	stop, done := make(chan struct{}), make(chan int)
	go func() {
		most := 0
		for {
			select {
			case <-stop:
				done <- most
				return
			case <-time.After(5 * time.Millisecond):
				most = max(most, live()-before)
			}
		}
	}()
	f()
	close(stop)
	return <-done
}

// Strings, numbers and nests without an end aren't kept: what is held while a block is being decoded is bounded.
func TestTraceHostile(t *testing.T) {
	const size = 60 << 20
	filled := func(before, fill, after string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, before)
			part := strings.Repeat(fill, (1<<20)/len(fill))
			for range size >> 20 {
				if _, err := io.WriteString(w, part); err != nil {
					return
				}
			}
			_, _ = io.WriteString(w, after)
		}
	}
	nested := func(before, key string, keyFirst bool) http.HandlerFunc {
		level := `{"kvlistValue":{"values":[{"key":"` + key + `","value":`
		if !keyFirst {
			level = `{"kvlistValue":{"values":[{"value":{"intValue":1},"key":"` + key + `"},{"value":`
		}
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, before)
			for range 240 {
				if _, err := io.WriteString(w, level); err != nil {
					return
				}
			}
			_ = http.NewResponseController(w).Flush()
			time.Sleep(500 * time.Millisecond)
		}
	}
	first := traceJSON(blockJSON(placeA, spanJSON(1, 0, "first", `,"attributes":[`+strJSON("a", "@")+`]`)))
	before, after, _ := strings.Cut(first, "@")
	nest, _, _ := strings.Cut(first, `{"stringValue"`)
	for name, c := range map[string]struct {
		h  http.HandlerFunc
		ok bool
	}{
		"a string":      {filled(before, "x", after), true},
		"escapes":       {filled(before, `\u00e9`, after), true},
		"a number":      {filled(nest+`{"intValue":1`, "1", ""), false},
		"lists":         {filled(nest+`{"arrayValue":`, `[`, ""), false},
		"values":        {filled(nest, `{"arrayValue":{"values":[`, ""), false},
		"a key":         {filled(`{"`, "k", `":1}`), false},
		"unknown lists": {filled(`{"a":`, "[", ""), false},
		"empty blocks":  {filled(strings.TrimSuffix(first, "]}")+",", "{},", "{}]}"), true},
		"no steps":      {filled(strings.TrimSuffix(first, "]}")+",", `{"scopeSpans":[{"spans":[]}]},`, "{}]}"), true},
		// 240 levels, each with a key as long as one may be, and then nothing for a while.
		"nested keys":               {nested(nest, strings.Repeat("k", traceString), true), false},
		"nested keys to escape":     {nested(nest, strings.Repeat(`\u0001`, traceString), true), false},
		"nested keys, values first": {nested(nest, strings.Repeat("k", traceString), false), false},
	} {
		var tr *Trace
		var err error
		most := peakWhile(func() { tr, _, err = readTrace(t, c.h, Options{}) })
		if (err == nil) != c.ok || c.ok && tr.Len() != 1 {
			t.Errorf("%s: %v", name, err)
		}
		t.Logf("%s: %.1f MB held at most", name, float64(most)/1e6)
		if most > 6<<20 {
			t.Errorf("%s: %d bytes were held", name, most)
		}
	}
}

// What is counted of a trace is no less than what is held, however badly its parts fit the places they are kept in.
func TestTraceCounted(t *testing.T) {
	// Steps of 256 events of 90 attributes each, whose values have high places; 170 KB each as they are kept.
	attrs := make([]string, 90)
	for k := range attrs {
		attrs[k] = strJSON(fmt.Sprint("key ", 200+k), fmt.Sprint(17_000+k))
	}
	event := `{"name":"e","attributes":[` + strings.Join(attrs, ",") + `]}`
	big := `,"events":[` + strings.TrimSuffix(strings.Repeat(event+",", 256), ",") + `]`
	many := func(n int, text func(i int) string) string {
		var b strings.Builder
		for i := range n {
			if i > 0 {
				b.WriteString(",")
			}
			b.WriteString(text(i))
		}
		return b.String()
	}
	for name, write := range map[string]func(w io.Writer){
		"parts that don't fill their place": func(w io.Writer) {
			for i := range 200 { // 100 keys and 100 values each
				_, _ = io.WriteString(w, ","+spanJSON(i+2, 1, "one", `,"attributes":[`+many(100, func(k int) string {
					return strJSON(fmt.Sprint("key ", (i*100+k)%400), fmt.Sprint(i*100+k))
				})+`]`))
			}
			for i := range 100 {
				_, _ = io.WriteString(w, ","+spanJSON(i+300, 1, "one", big))
			}
		},
		"a little of everything": func(w io.Writer) {
			for i := range 6000 {
				_, _ = io.WriteString(w, ","+spanJSON(i+2, 1, fmt.Sprint("name ", i), `,"attributes":[`+strJSON(fmt.Sprint("key ", i), fmt.Sprint(i))+`]`))
			}
		},
	} {
		u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"resourceSpans":[{`+placeA+`,"scopeSpans":[{"spans":[`+spanJSON(1, 0, "first", ""))
			write(w)
			_, _ = io.WriteString(w, `]}]}]}`)
		})
		client := New(Options{})
		tr, err := client.Trace(ctxWithin(t, 60*time.Second), rcFor(testBinding(u.URL)), TraceQuery{ID: oneTrace, AtMs: -1})
		if err != nil {
			t.Fatal(err)
		}
		n, counted, held := tr.Len(), tr.Kept(), live()
		runtime.KeepAlive(tr)
		tr = nil
		held -= live()
		t.Logf("%s: %d steps, %d bytes counted, %d held", name, n, counted, held)
		if held > counted {
			t.Errorf("%s: %d bytes counted, %d held", name, counted, held)
		}
	}
}

// Keys have a room of their own: what comes with a key for which there is none is left out and counted, all else is kept.
func TestTraceKeysRunOut(t *testing.T) {
	var spans []string
	for i := 1; i <= 60; i++ {
		var attrs []string
		for k := range 100 {
			attrs = append(attrs, strJSON(fmt.Sprintf("%d.%d %s", i, k, strings.Repeat("k", 1000)), "own"))
		}
		spans = append(spans, spanJSON(i, i-1, "step", `,"attributes":[`+strJSON("known", fmt.Sprint(i))+","+strings.Join(attrs, ",")+","+`{"value":{"stringValue":"turned"},"key":"known"}],"status":{"message":"why"}`))
	}
	tr := mustRead(t, traceJSON(`{"scopeSpans":[{"spans":[`+strings.Join(spans, ",")+`]}],`+placeA+`}`), Options{})
	n, size := 0, 0
	for i := range tr.Len() {
		d := detailOf(tr, i)
		n += len(d.Attrs) - 2
		if got := attrText(tr, d.Attrs); got[0] != fmt.Sprintf("known s %d", i+1) || got[len(got)-1] != "known s turned" || string(tr.Value(d.Message)) != "why" {
			t.Fatalf("step %d lost what there was room for: %.200q", i+1, got)
		}
		if got := attrText(tr, tr.ResourceAttrs(tr.Resource(i), nil)); !slices.Equal(got, []string{"place s a"}) {
			t.Fatalf("step %d has the resource %q", i+1, got)
		}
	}
	for i := range tr.Keys() {
		size += len(tr.Key(uint32(i))) //nolint:gosec // few
	}
	if size > 4_000_000 || size < 3_000_000 || n < 3000 || !has(tr.Completeness.Warnings, fmt.Sprintf("%d attributes were left out: the trace has too many different keys", 6000-n)) || !tr.Completeness.Truncated {
		t.Errorf("%d bytes of keys, %d attributes, %q", size, n, tr.Completeness.Warnings)
	}
}

// Keys and names count as long as they are written, escapes and all.
func TestTraceEscapesCount(t *testing.T) {
	var spans []string
	for i := 1; i <= 2000; i++ {
		text := fmt.Sprintf("%d%s", i, strings.Repeat(`\u0001`, 1000))
		spans = append(spans, strings.Replace(spanJSON(i, 0, "@", `,"attributes":[`+strJSON(text, "v")+`]`), "@", text, 1))
	}
	tr := mustRead(t, traceJSON(blockJSON(placeA, spans...)), Options{})
	names, keys := 0, 0
	for i := range tr.Names() {
		names += len(appendJSONString(nil, tr.NameText(uint32(i)))) //nolint:gosec // few
	}
	for i := range tr.Keys() {
		keys += len(appendJSONString(nil, tr.Key(uint32(i)))) //nolint:gosec // few
	}
	if names > 4_000_000 || keys > 4_000_000 || names < 3_000_000 || keys < 3_000_000 {
		t.Errorf("%d bytes of names, %d of keys", names, keys)
	}
}

// A value that can't be read is kept as it was written, or as null, and takes nothing else with it.
func TestTraceOddValues(t *testing.T) {
	odd := []struct{ value, want string }{
		{`{"doubleValue":null}`, "x null"}, {`{"doubleValue":1e999}`, "x 1e999"}, {`{"doubleValue":"many"}`, `x "many"`}, {`{"intValue":null}`, "x null"},
		{`{"intValue":"99999999999999999999"}`, `x "99999999999999999999"`}, {`{"intValue":99999999999999999999}`, "x 99999999999999999999"}, {`{"intValue":1.5}`, "x 1.5"},
		{`{"intValue":{"a":[1]}}`, "x null"}, {`{"boolValue":null}`, "x null"}, {`{"boolValue":"yes"}`, `x "yes"`}, {`{"stringValue":5}`, "x 5"}, {`{"stringValue":true}`, "x true"},
		{`{"arrayValue":7}`, "x []"}, {`{"arrayValue":{"values":{}}}`, "x []"}, {`{"arrayValue":{"values":[null,3,{"intValue":null},{"doubleValue":1e999},{"bytesValue":[]}]}}`, "x [null,null,null,1e999,null]"},
		{`{"kvlistValue":{"values":[null,{"key":"a","value":5},{"key":"b"},{"value":{"intValue":1}},{"key":"c","value":{"intValue":2},"key":"d"}]}}`, `x {"a":null,"b":null,"":1,"d":2}`},
		{`{"kvlistValue":{"values":[{"key":"a","value":{"intValue":1},"value":{"intValue":2,"stringValue":"t"}}]}}`, `x {"a":"t"}`}, {`"bare"`, "x null"}, {`[1]`, "x null"},
	}
	var attrs, want []string
	for _, o := range odd {
		attrs, want = append(attrs, attrJSON("k", o.value)), append(want, "k "+o.want)
	}
	tr := mustRead(t, traceJSON(blockJSON(placeA, spanJSON(1, 0, "first", `,"attributes":[`+strings.Join(attrs, ",")+`]`), spanJSON(2, 1, "second", ""))), Options{})
	if got := attrText(tr, detailOf(tr, 0).Attrs); tr.Len() != 2 || !slices.Equal(got, want) {
		t.Errorf("%d steps\n%q, want\n%q", tr.Len(), got, want)
	}
}

// Ends that say nothing sensible are told: before the beginning, and what is no time at all.
func TestTraceOddEnds(t *testing.T) {
	step := func(id int, end string) string {
		return fmt.Sprintf(`{"spanId":"%016x","name":"s","startTimeUnixNano":"1000"%s}`, id, end)
	}
	tr := mustRead(t, traceJSON(blockJSON(placeA, step(1, `,"endTimeUnixNano":"9000"`), step(2, `,"endTimeUnixNano":"999"`), step(3, `,"endTimeUnixNano":"9223372036854775808"`),
		step(4, `,"endTimeUnixNano":"-5"`), step(5, `,"endTimeUnixNano":"0"`), step(6, ""), step(7, `,"endTimeUnixNano":null`))), Options{})
	c := tr.Completeness
	if tr.Len() != 7 || c.Truncated || !slices.Equal(c.Warnings, []string{"1 step ends before it begins, and is shown without a length", "2 steps have an end that can't be read, and are taken as still running"}) {
		t.Errorf("%d steps, %+v", tr.Len(), c)
	}
}

// Large is asked once, before more is kept than a small read may, and the read stands still until it answers.
func TestTraceLarge(t *testing.T) {
	steps := func(n int) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"resourceSpans":[{`+placeA+`,"scopeSpans":[{"spans":[`+spanJSON(1, 0, "first", ""))
			for i := 2; i <= n; i++ {
				if _, err := io.WriteString(w, ","+spanJSON(i, 1, "one", `,"attributes":[`+strJSON("n", strings.Repeat("x", 200)+fmt.Sprint(i))+`]`)); err != nil {
					return
				}
			}
			_, _ = io.WriteString(w, `]}]}]}`)
		}
	}
	limits := Options{Limits: Limits{TraceSmall: 400_000}}
	asked := 0
	ask := func(q *TraceQuery) { q.Large = func(context.Context) error { asked++; return nil } }
	small, _, err := readTrace(t, steps(500), limits, ask)
	if err != nil || asked != 0 || small.Kept() > 400_000 || small.Kept() < 150_000 {
		t.Fatalf("small: %v, asked %d, kept %d", err, asked, small.Kept())
	}
	large, _, err := readTrace(t, steps(5000), limits, ask)
	if err != nil || asked != 1 || large.Len() != 5000 || large.Kept() < 1_500_000 {
		t.Fatalf("large: %v, asked %d", err, asked)
	}
	full := &Error{Kind: KindBusy, Message: "full", Reason: "large"}
	if _, _, err := readTrace(t, steps(5000), limits, func(q *TraceQuery) { q.Large = func(context.Context) error { return full } }); !errors.Is(err, full) {
		t.Errorf("refused: %v", err)
	}
}

// A source that says nothing, or never comes to an end, is waited for as long as is allowed, and once a body has begun
// it isn't asked again.
func TestTraceTimes(t *testing.T) {
	o := Options{TenantConcurrency: 1, Timeouts: Timeouts{TraceFirst: 150 * time.Millisecond, TraceRead: 500 * time.Millisecond}, Jitter: func() float64 { return 0 }}
	silent := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(200)
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
	}
	slow := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		for r.Context().Err() == nil {
			_, _ = io.WriteString(w, " ")
			_ = http.NewResponseController(w).Flush()
			time.Sleep(20 * time.Millisecond)
		}
	}
	for name, c := range map[string]struct {
		h           http.HandlerFunc
		least, most time.Duration
	}{"no head": {func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }, 150 * time.Millisecond, 450 * time.Millisecond},
		"no byte": {silent, 150 * time.Millisecond, 450 * time.Millisecond}, "a byte now and then": {slow, 500 * time.Millisecond, 2 * time.Second}} {
		u := newUpstream(t, c.h)
		client := New(o)
		for range 2 { // the tenant's one place is free again
			start := time.Now()
			_, err := client.Trace(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceQuery{ID: oneTrace, AtMs: -1})
			if took := time.Since(start); kindOf(err) != KindTimeout || took < c.least || took > c.most {
				t.Errorf("%s: %v after %v", name, err, took)
			}
		}
		if n := len(u.requests()); n != 2 {
			t.Errorf("%s: asked %d times", name, n)
		}
	}
	// The caller went away.
	ctx, cancel := context.WithCancel(context.Background())
	u := newUpstream(t, func(w http.ResponseWriter, r *http.Request) { cancel(); silent(w, r) })
	if _, err := New(o).Trace(ctx, rcFor(testBinding(u.URL)), TraceQuery{ID: oneTrace, AtMs: -1}); !errors.Is(err, context.Canceled) {
		t.Errorf("gone: %v", err)
	}
	// Asked once more when the source isn't there for a moment, and not a third time.
	u = newUpstream(t, answer(503, `{"errorType":"unavailable"}`))
	client := New(Options{Jitter: func() float64 { return 0 }})
	for range 30 { // a budget for retries
		client.budget.record(budgetKey(clusterKey(u.URL), classInteractive), time.Now(), false)
	}
	if _, err := client.Trace(ctxWithin(t, 10*time.Second), rcFor(testBinding(u.URL)), TraceQuery{ID: oneTrace, AtMs: -1}); kindOf(err) != KindUnavailable || len(u.requests()) != 2 {
		t.Errorf("unavailable: %v after %d requests", err, len(u.requests()))
	}
}

// An id is checked before anything is asked; a trace that isn't there, and an answer without a step, are the same.
func TestTraceNotThere(t *testing.T) {
	for _, id := range []string{"", "ab", strings.Repeat("g", 32), strings.Repeat("a", 33), "../../../../etc/", "0af7651916cd43dd?q=x"} {
		_, u, err := readTrace(t, answer(200, `{}`), Options{}, func(q *TraceQuery) { q.ID = id })
		if err == nil || errors.Is(err, ErrNoTrace) || len(u.requests()) != 0 {
			t.Errorf("%q: %v, asked %d times", id, err, len(u.requests()))
		}
	}
	for name, h := range map[string]http.HandlerFunc{"404": answer(404, `trace not found`), "nothing": answer(200, `{}`), "no steps": answer(200, traceJSON(blockJSON(placeA))),
		"another's": answer(200, traceJSON(blockJSON(placeA, spanJSON(1, 0, "x", `,"traceId":"ffff"`))))} {
		if _, _, err := readTrace(t, h, Options{}); !errors.Is(err, ErrNoTrace) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// What isn't "no such trace": an address without this route, and steps none of which can be used.
	for name, h := range map[string]http.HandlerFunc{"no route": answer(404, "404 page not found\n", "Content-Type", "text/plain; charset=utf-8"), "a page": answer(404, "<html><title>Not found</title></html>", "Content-Type", "text/html")} {
		if _, _, err := readTrace(t, h, Options{}); errors.Is(err, ErrNoTrace) || kindOf(err) != KindProtocol {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, _, err := readTrace(t, answer(200, traceJSON(blockJSON(placeA, spanJSON(0, 1, "no id", "")))), Options{}); kindOf(err) != KindTooBroad || !strings.Contains(err.Error(), "usable id") {
		t.Errorf("no usable step: %v", err)
	}
	u := newUpstream(t, answer(200, `{}`))
	rc := rcFor(testBinding(u.URL))
	rc.Scope = core.DataScope{}
	if _, err := New(Options{}).Trace(ctxWithin(t, time.Second), rc, TraceQuery{ID: oneTrace, AtMs: -1}); kindOf(err) != KindScopeDenied || len(u.requests()) != 0 {
		t.Errorf("a restricted scope: %v", err)
	}
}

// unit:trace-over at the real limits: the largest that is kept, as one block with its resource at the end, stays within its place.
func TestTraceLargest(t *testing.T) {
	if raceOn {
		t.Skip("250,000 steps take too long with the race detector")
	}
	pad := strings.Repeat("0123456789", 25)
	for name, parent := range map[string]func(i int) int{"a bush": func(i int) int { return i / 3 }, "a chain, each held by the next": func(i int) int { return i - 1 }} {
		u := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"resourceSpans":[{"scopeSpans":[{"spans":[`+spanJSON(1, 0, "first", ""))
			for i := 2; i <= 250_100; i++ {
				if _, err := io.WriteString(w, ","+spanJSON(i, parent(i), fmt.Sprintf("a step %d", i), `,"attributes":[`+strJSON("a", fmt.Sprintf("%d%s", i, pad))+`,`+strJSON("b", fmt.Sprint(i))+`,`+attrJSON("c", `{"intValue":"5"}`)+`]`)); err != nil {
					return
				}
			}
			_, _ = io.WriteString(w, `]}],`+placeA+`}]}`)
		})
		client := New(Options{})
		var tr *Trace
		// While it is read, what the source makes up in this process is in the way, so that is a rough number; afterwards it is exact.
		reading := peakWhile(func() {
			var err error
			if tr, err = client.Trace(ctxWithin(t, 85*time.Second), rcFor(testBinding(u.URL)), TraceQuery{ID: oneTrace, AtMs: -1}); err != nil {
				t.Fatal(err)
			}
		})
		var c *tracefacts.Choice
		read := live()
		choosing := peakWhile(func() { c = tracefacts.NewTree(tr.Len(), tr.Step).Choose(100_000, 20_000) })
		n, cut, counted := tr.Len(), tr.Cut, tr.Kept()
		runtime.KeepAlive(tr)
		tr = nil
		read -= live()
		t.Logf("%s: %d steps, counted %d bytes; while it was read about %d, then %d, and %d more to choose from them", name, n, counted, reading, read, choosing)
		if n != 250_000 || cut != CutSpans || len(c.Sent) != 100_000 || counted > 96_000_000 || read+choosing > counted || reading > 110_000_000 {
			t.Errorf("%s: %d steps, cut %q, counted %d, held %d and %d", name, n, cut, counted, read, choosing)
		}
	}
}
