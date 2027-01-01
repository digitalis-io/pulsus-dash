package gateway

import (
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// stripOf reads a strip back.
func stripOf(t *testing.T, h api.TraceHeld) (out []heldStretch) {
	t.Helper()
	for _, raw := range h.Strip {
		var x []json.RawMessage
		var v *struct{ Type, Value string }
		var s heldStretch
		if json.Unmarshal(raw, &x) != nil || len(x) != 3 || json.Unmarshal(x[0], &v) != nil || json.Unmarshal(x[1], &s.from) != nil || json.Unmarshal(x[2], &s.to) != nil {
			t.Fatalf("a stretch: %s", raw)
		}
		if v != nil {
			s.value = pulsusdb.TraceValue{Type: v.Type, Value: v.Value}
		}
		out = append(out, s)
	}
	return out
}

// pathOf is who held a named trace, from all of its steps, by the path of its page.
func pathOf(t *testing.T, name string) (out []heldStretch, errors int) {
	t.Helper()
	tr, _ := tracegen.Named(name)
	return pathIn(t, tr)
}

func pathIn(t *testing.T, tr tracegen.Trace) (out []heldStretch, errors int) {
	t.Helper()
	var steps []tracefacts.Step
	var values []pulsusdb.TraceValue
	id := func(s string) uint64 { n, _ := strconv.ParseUint(s, 16, 64); return n }
	for sp := range tr.Spans {
		steps = append(steps, tracefacts.Step{ID: id(sp.ID), Parent: id(sp.Parent), Start: sp.Start, End: sp.End, Kind: uint8(sp.Kind)}) //nolint:gosec // few kinds
		var v pulsusdb.TraceValue
		for _, a := range sp.Res.Attrs {
			if a.Key == "service.name" {
				v = pulsusdb.TraceValue{Type: "string", Value: a.Value.(string)}
			}
		}
		values = append(values, v)
		if sp.Status == pulsusdb.StatusFailed {
			errors++
		}
	}
	tree := tracefacts.NewTree(len(steps), func(i int) *tracefacts.Step { return &steps[i] })
	for _, x := range tree.Path() {
		s := heldStretch{from: x.From, to: x.To}
		if x.Step >= 0 {
			s.value = values[tree.Order[x.Step]]
		}
		if n := len(out); n > 0 && out[n-1].value == s.value {
			out[n-1].to = s.to
			continue
		}
		out = append(out, s)
	}
	return out, errors
}

// unit:held-parity: the strip of a trace is the path of its page, whether a search answered it or it was read whole; one that is too
// large for that is "about".
func TestTraceHeld(t *testing.T) {
	fake, h := madeUp(t)
	names := []string{"typical", "wide", "broken", "deep", "plain", "quick"}
	var ids []string
	for _, n := range names {
		ids = append(ids, tracegen.ID(n))
	}
	x := ofList[api.TraceHeldResponse](t, h, "held", heldBody(byPlace, append(slices.Clone(ids), ids[0], "0af7651916cd43dd8448eb211c80319c")...))
	if len(x.Traces) != 6 || x.Completeness.Truncated {
		t.Fatalf("%d traces, %+v", len(x.Traces), x.Completeness)
	}
	var wholes []string
	for _, r := range fake.Requests() {
		if id, ok := strings.CutPrefix(r.Path, "/api/traces/v1/trace/"); ok {
			wholes = append(wholes, id)
		}
	}
	slices.Sort(wholes)
	want := []string{tracegen.ID("deep"), tracegen.ID("broken")}
	if slices.Sort(want); !slices.Equal(wholes, want) || len(fake.Requests()) != 3 {
		t.Errorf("read whole: %v, %d reads", wholes, len(fake.Requests()))
	}
	for i, name := range names {
		got := x.Traces[i]
		if got.TraceId != ids[i] || got.About != (name == "wide") {
			t.Fatalf("%s: %s, about: %t", name, got.TraceId, got.About)
		}
		strip := stripOf(t, got)
		for j, s := range strip {
			if s.to < s.from || j > 0 && s.from != strip[j-1].to {
				t.Errorf("%s: a gap at %d", name, j)
			}
		}
		if got.About {
			continue
		}
		if want, errors := pathOf(t, name); !slices.Equal(strip, want) || got.Errors != errors {
			t.Errorf("%s: %+v\nwant %+v, %d errors of %d", name, strip, want, got.Errors, errors)
		}
	}
	if m := x.Traces[0].Most; m == nil || m.Value.Value != "made-up-fraud" || math.Abs(float64(m.Share)-3*589.0/2840) > 0.001 || x.Traces[0].DurationNs != 2840e6 {
		t.Errorf("typical: %+v", m)
	}
	if m := x.Traces[4].Most; m == nil || m.Value != nil { // steps without the attribute held it
		t.Errorf("plain: %+v", m)
	}
	byName := ofList[api.TraceHeldResponse](t, h, "held", heldBody(`{"intrinsic":"name"}`, ids[0]))
	if m := byName.Traces[0].Most; m == nil || *m.Value != (api.TraceValue{Type: "string", Value: "wait for connection"}) {
		t.Errorf("by the name: %+v", m)
	}
	byNumber := ofList[api.TraceHeldResponse](t, h, "held", heldBody(`{"scope":"span","key":"attempt"}`, ids[0]))
	if s := stripOf(t, byNumber.Traces[0]); !slices.ContainsFunc(s, func(x heldStretch) bool { return x.value == pulsusdb.TraceValue{Type: "int", Value: "2"} }) {
		t.Errorf("by a number: %+v", s)
	}
}

// The examples of who held a trace (T23-040, T23-045) as a search answers them: who is named, or nobody, is as on the page.
func TestHeldExamples(t *testing.T) {
	files, _ := filepath.Glob("../../../wire/fixtures/trace-held/*.json")
	if len(files) != 29 {
		t.Fatalf("%d examples", len(files))
	}
	for _, f := range files {
		b, err := os.ReadFile(f) //nolint:gosec // a fixture
		if err != nil {
			t.Fatal(err)
		}
		var c struct {
			StartNs string `json:"start_ns"`
			Steps   []struct {
				Name, Lane string
				Parent     int
				Kind       uint8
				StartMs    float64  `json:"start_ms"`
				EndMs      *float64 `json:"end_ms"`
				Flags      uint8
			}
			Expect struct{ Sentence string }
		}
		if err := json.Unmarshal(b, &c); err != nil {
			t.Fatal(err)
		}
		start, _ := strconv.ParseInt(c.StartNs, 10, 64)
		tr := &pulsusdb.StepsOf{StartNs: start, Matched: len(c.Steps)}
		for i, s := range c.Steps {
			x := pulsusdb.StepOf{Name: s.Name, Values: []pulsusdb.TraceValue{{Type: "string", Value: s.Lane}}}
			x.Step = tracefacts.Step{ID: uint64(i) + 1, Parent: uint64(s.Parent + 1), Start: start + int64(math.Round(s.StartMs*1e6)), Kind: s.Kind} //nolint:gosec // few
			if s.EndMs != nil {
				x.End = start + int64(math.Round(*s.EndMs*1e6))
			}
			if s.Flags&tracefacts.Orphan != 0 {
				x.Parent = 0xdead
			}
			for k, y := range c.Steps {
				if s.Flags&tracefacts.Ring != 0 && y.Parent == i {
					x.Parent = uint64(k) + 1 //nolint:gosec // few
				}
			}
			tr.Steps = append(tr.Steps, x)
		}
		who, _, _ := strings.Cut(c.Expect.Sentence, " ")
		h := heldOf(heldIn(tr, traceplan.Attribute{Scope: "span", Key: "lane"}))
		if named := h.most != nil; named != (who != "For") || named && h.most.Value.Value != who {
			t.Errorf("%s: %+v, the page says %q", filepath.Base(f), h.most, c.Expect.Sentence)
		}
	}
}

// One whole trace that hangs takes three seconds; it is "about", and the strips of the others are exact.
func TestTraceHeldHanging(t *testing.T) {
	up := proxied(t, func(w http.ResponseWriter, r *http.Request, next http.Handler) {
		if strings.HasSuffix(r.URL.Path, tracegen.ID("deep")) {
			<-r.Context().Done()
			return
		}
		next.ServeHTTP(w, r)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	start := time.Now()
	x := ofList[api.TraceHeldResponse](t, h, "held", heldBody(byPlace, tracegen.ID("deep"), tracegen.ID("broken"), tracegen.ID("typical")))
	if d := time.Since(start); d < 2900*time.Millisecond || d > 10*time.Second {
		t.Errorf("%v", d)
	}
	if !x.Traces[0].About || x.Traces[1].About || x.Traces[2].About || x.Traces[0].DurationNs != 1000e6 {
		t.Errorf("%+v", x)
	}
	for i, name := range []string{"broken", "typical"} {
		if want, _ := pathOf(t, name); !slices.Equal(stripOf(t, x.Traces[i+1]), want) {
			t.Errorf("%s isn't exact", name)
		}
	}
}

// A trace whose first step has no length has a strip without stretches: an empty list, never null.
func TestTraceHeldInstant(t *testing.T) {
	id := strings.Repeat("b", 32)
	for name, whole := range map[string]string{
		"not read whole": "",
		"read whole":     fmt.Sprintf(`{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":%q,"spanId":"0000000000000001","name":"x","startTimeUnixNano":"%d","endTimeUnixNano":"%d"}]}]}]}`, id, listFrom*1e6, listFrom*1e6),
	} {
		up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			switch {
			case !isWhole(r.URL.Path):
				writeJSONBody(w, fmt.Sprintf(`{"traces":[{"traceID":%q,"startTimeUnixNano":"%d","durationMs":0,"spanSets":[{"matched":1,"spans":[%s]}]}]}`, id, listFrom*1e6, madeStep("01", "", listFrom, 0)))
			case whole == "":
				w.WriteHeader(http.StatusNotFound)
			default:
				writeJSONBody(w, whole)
			}
		})
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		x := ofList[api.TraceHeldResponse](t, h, "held", heldBody(byPlace, id))
		if len(x.Traces) != 1 || x.Traces[0].Strip == nil || len(x.Traces[0].Strip) != 0 || x.Traces[0].Most != nil || x.Traces[0].DurationNs != 0 {
			t.Errorf("%s: %+v", name, x.Traces)
		}
	}
}

// A step without an id or a beginning is left out and counted; its trace is "about", also when it was read whole, and the others are as
// they would be without it.
func TestTraceHeldBadStep(t *testing.T) {
	good, bad, none := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("c", 32)
	noStart := strings.Replace(madeStep("09", "01", listFrom, 5), fmt.Sprintf(`"startTimeUnixNano":"%d",`, listFrom*1e6), "", 1)
	found := func(id string, steps ...string) string {
		return fmt.Sprintf(`{"traceID":%q,"startTimeUnixNano":"%d","durationMs":100,"spanSets":[{"matched":%d,"spans":[%s]}]}`, id, listFrom*1e6, len(steps), strings.Join(steps, ","))
	}
	ofWhole := func(id string) string {
		return fmt.Sprintf(`{"traceId":%q,"spanId":%q,"name":"step","startTimeUnixNano":"%d","endTimeUnixNano":"%d"}`, bad, id, listFrom*1e6, (listFrom+100)*1e6)
	}
	for _, whole := range []bool{false, true} {
		up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
			switch {
			case !isWhole(r.URL.Path):
				writeJSONBody(w, `{"traces":[`+strings.Join([]string{found(bad, madeStep("01", "", listFrom, 100), madeStep("0000000000000000", "01", listFrom, 5), noStart),
					found(none, madeStep("", "", listFrom, 5)), found(good, madeStep("01", "", listFrom, 100))}, ",")+`]}`)
			case whole:
				writeJSONBody(w, `{"resourceSpans":[{"scopeSpans":[{"spans":[`+ofWhole("0000000000000001")+`,`+ofWhole("0000000000000000")+`]}]}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		})
		h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
		x := ofList[api.TraceHeldResponse](t, h, "held", heldBody(byPlace, good, bad, none))
		if len(x.Traces) != 2 || x.Traces[0].About || !x.Traces[1].About {
			t.Fatalf("read whole: %t: %+v", whole, x.Traces)
		}
		for _, tr := range x.Traces {
			if want := []heldStretch{{from: 0, to: 100e6}}; !slices.Equal(stripOf(t, tr), want) || tr.DurationNs != 100e6 {
				t.Errorf("read whole: %t: %+v", whole, tr)
			}
		}
		left := map[bool]string{false: "3 steps without a usable id or beginning were left out", true: "2 steps without a usable id or beginning were left out"}[whole]
		if x := x.Completeness.Infos; !slices.Contains(x, left) || !slices.Contains(x, "1 trace has no step that can be used") || slices.ContainsFunc(x, func(s string) bool { return strings.Contains(s, "no longer kept") }) {
			t.Errorf("read whole: %t: %q", whole, x)
		}
	}
}

// At most ten are read whole, those first of which a part is missing; what stays open is said.
func TestTraceHeldMany(t *testing.T) {
	var ids, out []string
	for i := range 30 {
		id, matched, took := fmt.Sprintf("%032x", i+1), 2, int64(5)
		switch i % 3 {
		case 0:
			matched = 200
		case 2:
			took = 0
		}
		ids = append(ids, id)
		out = append(out, fmt.Sprintf(`{"traceID":%q,"startTimeUnixNano":"%d","durationMs":100,"spanSets":[{"matched":%d,"spans":[%s,%s]}]}`, id, listFrom*1e6, matched,
			madeStep("01", "", listFrom, 100), madeStep("02", "01", listFrom, took)))
	}
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if isWhole(r.URL.Path) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		writeJSONBody(w, `{"traces":[`+strings.Join(out, ",")+`]}`)
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	x := ofList[api.TraceHeldResponse](t, h, "held", heldBody(byPlace, ids...))
	for i, tr := range x.Traces {
		if tr.About != (i%3 == 0) {
			t.Errorf("trace %d is about: %t", i, tr.About)
		}
	}
	for i, r := range up.requests()[1:] {
		if id := r.Path[len(r.Path)-32:]; slices.Index(ids, id)%3 != 0 {
			t.Errorf("read %d is of a trace of which nothing is missing", i)
		}
	}
	if len(up.requests()) != 11 || len(x.Completeness.Infos) != 2 {
		t.Errorf("%d reads, %q", len(up.requests()), x.Completeness.Infos)
	}
}

// A strip has at most 64 stretches and covers the same time as the path; the longest one stays.
func TestShortened(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 3)) //nolint:gosec // the same strips each time
	for range 500 {
		var strip []heldStretch
		at := int64(r.IntN(5))
		for range 1 + r.IntN(300) {
			to := at + int64(r.IntN(1000))
			strip = append(strip, heldStretch{value: pulsusdb.TraceValue{Type: "string", Value: string(rune('a' + r.IntN(4)))}, from: at, to: to}) //nolint:gosec // one of four
			at = to
		}
		first, last := strip[0].from, strip[len(strip)-1].to
		joined := shortened(slices.Clone(strip), len(strip))
		if len(joined) == 0 {
			t.Fatal("nothing is left")
		}
		longest := slices.MaxFunc(joined, func(a, b heldStretch) int { return cmp.Compare(a.to-a.from, b.to-b.from) })
		out := shortened(slices.Clone(strip), 64)
		if len(out) > 64 || out[0].from != first || out[len(out)-1].to != last {
			t.Fatalf("%d stretches from %d to %d", len(out), out[0].from, out[len(out)-1].to)
		}
		found := false
		for i, x := range out {
			if i > 0 && (x.from != out[i-1].to || x.value == out[i-1].value) {
				t.Fatalf("stretch %d: %+v after %+v", i, x, out[i-1])
			}
			found = found || x.value == longest.value && x.from <= longest.from && x.to >= longest.to
		}
		if !found {
			t.Fatal("the longest is gone")
		}
	}
}
