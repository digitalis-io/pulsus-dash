package gateway

import (
	"encoding/base64"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// madeRequest is a made-up request: a first step, and steps below it with attributes.
type madeRequest struct {
	id           string
	atMs, tookMs int64
	inner        []map[string]any
	matched      int  // 0: as many as there are
	lost         bool // not answered by its id
}

// madeSource answers what the comparison asks, about these requests.
type madeSource []madeRequest

var (
	idsIn   = regexp.MustCompile(`trace:id =~ "([^"]*)"`)
	overIn  = regexp.MustCompile(`trace:duration > (\d+)s`)
	underIn = regexp.MustCompile(`trace:duration <= (\d+)s`)
	timesIn = regexp.MustCompile(`, (\d+), (\d+), (\d+)\)$`)
)

func typedLabel(key string, v any) string {
	if n, ok := v.(int); ok {
		return lbl(key, "intValue", strconv.Itoa(n))
	}
	return lbl(key, "stringValue", v)
}

func madeStep(id, parent string, atMs, tookMs int64, attrs ...string) string {
	attrs = append([]string{lbl("span:parentID", "stringValue", parent), lbl("kind", "stringValue", "internal"), lbl("status", "stringValue", "unset")}, attrs...)
	return fmt.Sprintf(`{"spanID":%q,"name":"step","startTimeUnixNano":"%d","durationNanos":"%d","attributes":[%s]}`, id, atMs*1e6, tookMs*1e6, strings.Join(attrs, ","))
}

func (m madeSource) serve(w http.ResponseWriter, r *http.Request) {
	q := r.Form.Get("q")
	num := func(s string) int64 { n, _ := strconv.ParseInt(s, 10, 64); return n }
	first := func(re *regexp.Regexp, none int64) int64 {
		if x := re.FindStringSubmatch(q); x != nil {
			return num(x[1]) * 1000
		}
		return none
	}
	over, under := first(overIn, -1), first(underIn, math.MaxInt64)
	if strings.Contains(q, "||") { // outside the selection
		over, under = under, over
	}
	inside := func(x madeRequest) bool { return x.tookMs > over && x.tookMs <= under }
	var out []string
	if strings.Contains(q, "| compare(") {
		x := timesIn.FindStringSubmatch(q)
		for _, side := range []string{"selection", "baseline"} {
			total, values := 0, map[string]int{}
			for _, v := range m {
				if at := v.atMs * 1e6; (inside(v) && at >= num(x[2]) && at < num(x[3])) != (side == "selection") {
					continue
				}
				total++
				if strings.Contains(q, "nestedSetParent") {
					continue
				}
				for _, attrs := range v.inner {
					total++
					for k, a := range attrs {
						values[typedLabel("span."+k, a)]++
					}
				}
			}
			meta := lbl("__meta_type", "stringValue", side)
			for l, n := range values {
				out = append(out, series(n, meta, l))
			}
			// What the source says beside: how many steps there are, what no attribute is, and the text nil for steps without one.
			out = append(out, series(total, lbl("__meta_type", "stringValue", side+"_total"), lbl("kind", "stringValue", "nil")),
				series(3, meta, lbl("rootName", "stringValue", "x")), series(over, meta, lbl("span.note", "stringValue", "nil")))
		}
		writeJSONBody(w, `{"series":[`+strings.Join(out, ",")+`]}`)
		return
	}
	limit, ids := int(num(r.Form.Get("limit"))), idsIn.FindStringSubmatch(q)
	from, to := num(r.Form.Get("start"))/1e6, num(r.Form.Get("end"))/1e6
	for _, v := range slices.Backward(m) {
		steps := []string{madeStep("01", "0000000000000000", v.atMs, v.tookMs)}
		if ids != nil {
			if !slices.Contains(strings.Split(ids[1], "|"), v.id) || v.lost {
				continue
			}
			for i, attrs := range v.inner {
				var own []string
				for k, a := range attrs {
					if strings.Contains(q, "span."+k) {
						own = append(own, typedLabel(k, a))
					}
				}
				steps = append(steps, madeStep(fmt.Sprintf("%02x", i+2), "01", v.atMs+1, 1, own...))
			}
		} else if v.atMs < from || v.atMs >= to || len(out) >= limit || strings.Contains(q, "trace:duration") && inside(v) == strings.Contains(q, "||") {
			continue
		}
		out = append(out, fmt.Sprintf(`{"traceID":%q,"startTimeUnixNano":"%d","durationMs":%d,"spanSets":[{"matched":%d,"spans":[%s]}]}`,
			v.id, v.atMs*1e6, v.tookMs, max(v.matched, len(steps)), strings.Join(steps, ",")))
	}
	writeJSONBody(w, `{"traces":[`+strings.Join(out, ",")+`]}`)
}

// madeRequests are 400, every second one slow. One inner step of 98 % of the slow and of 6 % of the others carries three values.
func madeRequests() (m madeSource) {
	for i := range 400 {
		v := madeRequest{id: fmt.Sprintf("%032x", i+1), atMs: listFrom + int64(i)*9000, tookMs: 100 + int64(i)}
		for range 30 {
			v.inner = append(v.inner, map[string]any{"same": "x"})
		}
		with, nth := 12, i/2
		if i%2 == 1 {
			v.tookMs, with = 3000+int64(i), 196
		}
		if nth < with {
			v.inner[7] = map[string]any{"version": 231, "note": "with it", "other": "x y"}
		} else {
			v.inner[7] = map[string]any{"version": "231"} // looks alike, and is another value
		}
		v.inner[8] = map[string]any{"unique": strconv.Itoa(i)}
		m = append(m, v)
	}
	return m
}

func carries(v madeRequest, attribute, typ, text string) bool {
	for _, attrs := range v.inner {
		for k, a := range attrs {
			is := "string"
			if _, number := a.(int); number {
				is = "int"
			}
			if "span."+k == attribute && is == typ && fmt.Sprint(a) == text {
				return true
			}
		}
	}
	return false
}

// unit:compare-requests (SRF-041): the shares are of requests, whatever their number of steps, and `has` marks the same requests.
func TestTraceCompare(t *testing.T) {
	m := madeRequests()
	up := newLogUpstream(t, m.serve)
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	body := listBody(firstSteps, `,"of":"requests",`+slowOnes)
	x := ofList[api.TraceCompareResponse](t, h, "compare", body)
	if n := len(up.requests()); n != 14 { // two for the candidates, eight for the sample, four for its steps
		t.Errorf("%d reads", n)
	}
	if x.Selected != 200 || x.Others != 200 || x.Sample.Selected != 200 || x.Sample.Others != 200 || len(x.Sample.AtMs) != 400 || len(x.Sample.DurationNs) != 400 || x.Completeness.Truncated || len(x.Rows) != 4 {
		t.Fatalf("%d and %d, sample %d and %d, %d rows, %+v", x.Selected, x.Others, x.Sample.Selected, x.Sample.Others, len(x.Rows), x.Completeness)
	}
	for i, row := range x.Rows {
		at, typ, text := attributeOf(t, row.Attribute), string(row.Value.Type), row.Value.Value
		if want := []float32{0.98, 0.06, 2}; i < 3 && (row.Selected != want[0] || row.Others != want[1] || len(row.With) != 2) || i == 3 && (row.Selected != 0.02 || row.Others != 0.94 || typ != "string" || len(row.With) != 0) {
			t.Errorf("row %d: %s %+v", i, at, row)
		}
		bits, err := base64.StdEncoding.DecodeString(row.Has)
		if err != nil || len(bits) != 50 {
			t.Fatalf("%q: %v", row.Has, err)
		}
		for k, atMs := range x.Sample.AtMs {
			v := m[(atMs-listFrom)/9000]
			if got := bits[k/8]&(1<<(k%8)) != 0; got != carries(v, at, typ, text) {
				t.Fatalf("row %d says of the request at %d: %t", i, atMs, got)
			}
			if (v.tookMs > 1000) != (k < 200) || x.Sample.DurationNs[k] != v.tookMs*1e6 {
				t.Fatalf("request %d of the sample took %d ms", k, v.tookMs)
			}
		}
	}
	if x.Same != 1 { // `same` is on all of them; each `unique` is on one
		t.Errorf("%d values are the same", x.Same)
	}

	// A request that isn't answered by its id isn't in the sample, and one with many steps is said.
	m[1].lost, m[2].lost, m[3].matched = true, true, 500
	x = ofList[api.TraceCompareResponse](t, h, "compare", body)
	if x.Sample.Selected != 199 || x.Sample.Others != 199 || len(x.Sample.AtMs) != 398 || !slices.ContainsFunc(x.Completeness.Infos, func(s string) bool { return strings.HasPrefix(s, "1 request has over 100 steps") }) {
		t.Errorf("sample %d and %d, %+v", x.Sample.Selected, x.Sample.Others, x.Completeness)
	}
	if r := x.Rows[0]; math.Abs(float64(r.Selected)-195.0/199) > 1e-6 || math.Abs(float64(r.Others)-11.0/199) > 1e-6 {
		t.Errorf("without two that had it: %v and %v", r.Selected, r.Others)
	}
	// Nothing selected, or nothing else: nothing to compare.
	for _, sel := range []string{`"min_ns":90000000000,"max_ns":99000000000`, `"min_ns":0,"max_ns":99000000000`} {
		up.reset()
		x = ofList[api.TraceCompareResponse](t, h, "compare", listBody(firstSteps, fmt.Sprintf(`,"of":"requests","selection":{"from":%d,"to":%d,%s}`, listFrom, listTo, sel)))
		if len(x.Rows) != 0 || len(up.requests()) != 2 || x.Selected+x.Others != 400 {
			t.Errorf("%s: %+v after %d reads", sel, x, len(up.requests()))
		}
	}
}

// On the made-up world: the slow payments are those of one region in some minutes, and the sample is of the times asked for.
func TestTraceCompareWorld(t *testing.T) {
	fake, h := madeUp(t)
	const from, to = listFrom + 1_200_000, listFrom + 2_400_000
	x := ofList[api.TraceCompareResponse](t, h, "compare", listBody(firstSteps, fmt.Sprintf(`,"of":"requests","selection":{"from":%d,"to":%d,"min_ns":1000000000,"max_ns":10000000000}`, from, to)))
	if n := len(fake.Requests()); n > 14 {
		t.Errorf("%d reads", n)
	}
	times := [3]int{}
	for i, at := range x.Sample.AtMs {
		took := x.Sample.DurationNs[i]
		if in := at >= from && at < to && took > 1e9; in != (i < x.Sample.Selected) || at < listFrom || at >= listTo {
			t.Errorf("request %d of the sample: at %d for %d", i, at, took)
		}
		if i >= x.Sample.Selected {
			times[(at-listFrom)/1_200_000]++
		}
	}
	if slices.Min(times[:]) == 0 {
		t.Errorf("the others are not of all times: %v", times)
	}
	rows := map[string]api.TraceCompareRow{}
	for i, r := range x.Rows {
		rows[attributeOf(t, r.Attribute)+" "+r.Value.Value] = r
		if by := func(r api.TraceCompareRow) float64 { return math.Abs(float64(r.Selected - r.Others)) }; i > 0 && by(r) > by(x.Rows[i-1])+1e-6 {
			t.Error("not by the difference")
		}
	}
	if r := rows["resource.cloud.region eu-west"]; r.Selected != 1 || r.Others > 0.5 {
		t.Errorf("the region: %+v", r)
	}
	if r := rows["span.attempt 3"]; r.Selected != 1 || r.Others != 0 || r.Value.Type != "int" {
		t.Errorf("the attempts: %+v", r)
	}
	steps := ofList[api.TraceCompareResponse](t, h, "compare", listBody(`{ }`, `,"of":"steps","selection":{"from":1767268800000,"to":1767272400000,"min_ns":588000000,"max_ns":605000000}`))
	if steps.Selected == 0 || steps.Sample.Selected == 0 {
		t.Errorf("%+v", steps)
	}
	for i, took := range steps.Sample.DurationNs {
		if in := took > 588e6 && took <= 605e6; in != (i < steps.Sample.Selected) {
			t.Fatalf("step %d of the sample took %d", i, took)
		}
	}
}

// What stands on steps that don't meet the query's other conditions isn't found, and that is said.
func TestTraceCompareNarrow(t *testing.T) {
	_, h := madeUp(t)
	for _, c := range []struct {
		query, extra string
		said         bool
	}{{firstSteps, "", false}, {`{ }`, "", false}, {`{ nestedSetParent < 0 && resource.service.name = "made-up-edge" }`, "", true}, {firstSteps, `,"filters":[{"name":"cloud.region","value":"eu-west"}]`, true}, {`{ kind = server }`, "", true}} {
		x := ofList[api.TraceCompareResponse](t, h, "compare", listBody(c.query, c.extra+`,"of":"requests",`+slowOnes))
		if got := slices.ContainsFunc(x.Completeness.Infos, func(s string) bool { return strings.Contains(s, "other conditions") }); got != c.said {
			t.Errorf("%s%s: said: %t, %q", c.query, c.extra, got, x.Completeness.Infos)
		}
	}
}

// Of what differs most the list has one of each kind first, however many values always go together.
func TestCompareRows(t *testing.T) {
	c := &requestCount{sides: [2]int{100, 100}, sample: make([]sampledRequest, 200)}
	put := func(key string, n int) {
		var s requestSet
		for i := range n {
			s.add(i)
		}
		c.keys = append(c.keys, traceplan.Attribute{Scope: "span", Key: key})
		c.each = append(c.each, map[pulsusdb.TraceValue]*requestSet{{Type: "string", Value: "v"}: &s})
	}
	for i := range 14 {
		put(fmt.Sprintf("twin%02d", i), 90)
	}
	put("own", 50)
	put("just", 5)
	put("little", 4)
	rows, same, differ := c.rows()
	keys := []string{}
	for _, r := range rows {
		keys = append(keys, attributeOf(t, r.Attribute))
	}
	if len(rows) != 12 || same != 0 || differ != 16 || keys[10] != "span.own" || keys[11] != "span.just" || len(rows[0].With) != 9 || len(rows[10].With) != 0 {
		t.Errorf("%q, %d the same, %d differ", keys, same, differ)
	}
}

// liveMeter tells how much heap is live while a made-up source answers, at moments when nothing happens: whoever writes an answer calls look now and then, and
// while one looks all others wait. So neither what the source throws away nor how busy the machine is counts, but only what is held.
type liveMeter struct {
	mu           sync.Mutex
	n            int
	every        int // one of so many calls looks
	before, most int64
}

func newLiveMeter(every int) *liveMeter {
	m := &liveMeter{every: every}
	m.before = m.still()
	return m
}

// still is the live heap once it changes no more: who reads the answers has then read all that was written.
func (m *liveMeter) still() int64 {
	last := int64(math.MaxInt64)
	for range 50 {
		var s runtime.MemStats
		runtime.GC()
		runtime.ReadMemStats(&s)
		now := int64(s.HeapAlloc) //nolint:gosec // far smaller
		if d := now - last; d > -64<<10 && d < 64<<10 {
			return min(now, last)
		}
		last = now
		time.Sleep(time.Millisecond)
	}
	return last
}

func (m *liveMeter) look() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.n++; m.n%m.every == 0 {
		m.most = max(m.most, m.still()-m.before)
	}
}

// held is the most that was live in a look; it fails a test in which nobody looked often enough to tell.
func (m *liveMeter) held(t *testing.T) int64 {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.n/m.every < 10 {
		t.Errorf("only %d looks at what is held", m.n/m.every)
	}
	return m.most
}

// Requests whose steps have long values, none like another: the answers are large, what is held isn't.
func TestTraceCompareMemory(t *testing.T) {
	if testing.Short() || raceOn {
		t.Skip("it measures")
	}
	long := strings.Repeat("v", 1000)
	var sent, n atomic.Int64
	meter := newLiveMeter(25)
	up := newLogUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		q := r.Form.Get("q")
		if strings.Contains(q, "| compare(") {
			var out []string
			for i, side := range []string{"selection", "baseline"} {
				out = append(out, series(5000, lbl("__meta_type", "stringValue", side+"_total"), lbl("kind", "stringValue", "nil")))
				for k := range 12 {
					out = append(out, series(4000*i+k, lbl("__meta_type", "stringValue", side), lbl(fmt.Sprintf("span.key%02d", k), "stringValue", "x")))
				}
			}
			writeJSONBody(w, `{"series":[`+strings.Join(out, ",")+`]}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"traces":[`))
		ids, steps := make([]string, 50), 1
		for i := range ids {
			ids[i] = fmt.Sprintf("%032x", n.Add(1))
		}
		if x := idsIn.FindStringSubmatch(q); x != nil {
			ids, steps = strings.Split(x[1], "|"), 40
		}
		for i, id := range ids {
			_, _ = fmt.Fprintf(w, `%s{"traceID":%q,"startTimeUnixNano":"1767268800000000000","durationMs":5,"spanSets":[{"matched":%d,"spans":[`, strings.Repeat(",", min(1, i)), id, steps) //nolint:gosec // made-up numbers of a test
			for s := range steps {
				if s == steps/2 {
					meter.look()
				}
				var own []string
				for k := range 12 * min(1, steps-1) {
					own = append(own, lbl(fmt.Sprintf("key%02d", k), "stringValue", strconv.FormatInt(n.Add(1), 10)+long))
				}
				b, _ := fmt.Fprint(w, strings.Repeat(",", min(1, s))+madeStep(fmt.Sprintf("%x", s+1), "", listFrom, 5, own...))
				sent.Add(int64(b))
			}
			_, _ = w.Write([]byte(`]}]}`))
		}
		_, _ = w.Write([]byte(`]}`))
	})
	h, _ := queryGateway(t, up.URL, pulsusdb.Options{})
	var x api.TraceCompareResponse
	x = ofList[api.TraceCompareResponse](t, h, "compare", listBody(`{ }`, `,"of":"requests",`+slowOnes))
	held := meter.held(t)
	t.Logf("%d MB answered by the source, at most %.1f MB live", sent.Load()>>20, float64(held)/(1<<20))
	if sent.Load() < 90<<20 || held > 30<<20 {
		t.Errorf("%d bytes answered, %d live", sent.Load(), held)
	}
	if len(x.Rows) != 0 || !slices.ContainsFunc(x.Completeness.Infos, func(s string) bool { return strings.Contains(s, "very many values") }) {
		t.Errorf("%d rows, %+v", len(x.Rows), x.Completeness)
	}
}
