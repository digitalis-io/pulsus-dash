package pdbsource_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/digitalis-io/pulsus-dash/server/internal/alertcore"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/eval"
	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/pdbsource"
	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The burn source's tests (#684 §4.2, §5): a recording PulsusDB stand-in that answers range
// queries from a data function, and the source's buffer, caps, slots and budget.

const minute = int64(60_000)

// hourPair is the tests' one window pair.
var hourPair = []rulespec.BurnWindowSpec{{Long: "1h", Short: "5m", Factor: 6}}

func pair(long string) []rulespec.BurnWindowSpec {
	return []rulespec.BurnWindowSpec{{Long: long, Short: "1m", Factor: 2}}
}

// burnRule is an SLO burn rule on query (rate off, so its text is sent as written), objective
// 99.9, every minute, with its own id.
func burnRule(t *testing.T, url, query string, windows []rulespec.BurnWindowSpec) *eval.Rule {
	t.Helper()
	s := rulespec.Rule{Title: "burn", OwnerTeam: "team", Kind: "sloBurn",
		Queries:   []rulespec.Query{{Ref: "A", Lang: "promql", Text: query, Rate: ptr("off")}},
		Condition: rulespec.Condition{Type: "sloBurn", Ref: ptr("A"), Objective: ptr(99.9), Windows: windows},
		Interval:  "1m", For: "0", Severity: "SEV1"}
	r := ruleOf(t, s, url)
	r.ID = uuid.New()
	return r
}

// rangeRead is one range query an upstream received: its text and its grid, in ms.
type rangeRead struct {
	Query            string
	Start, End, Step int64
}

func (r rangeRead) String() string {
	return fmt.Sprintf("%s [%d, %d]/%d", r.Query, r.Start, r.End, r.Step)
}

// mser is one series of an answer: its labels and its value at a grid time (false: no point).
type mser struct {
	labels map[string]string
	at     func(ms int64) (float64, bool)
}

func constant(v float64) func(int64) (float64, bool) {
	return func(int64) (float64, bool) { return v, true }
}

// secsOf writes ms as the PromQL API does: seconds, .mmm when not whole.
func secsOf(ms int64) string {
	s := strconv.FormatInt(ms/1000, 10)
	if r := ms % 1000; r != 0 {
		s += "." + strconv.FormatInt(1000+r, 10)[1:]
	}
	return s
}

func msOf(t *testing.T, v string) int64 {
	t.Helper()
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		t.Errorf("time %q: %v", v, err)
		return 0
	}
	return int64(math.Round(f * 1000))
}

// matrix is the range answer of ss on the grid of r.
func matrix(ss []mser, r rangeRead) string {
	var b strings.Builder
	b.WriteString(`{"status":"success","data":{"resultType":"matrix","result":[`)
	first := true
	for _, s := range ss {
		var pts []string
		for ms := r.Start; ms <= r.End; ms += r.Step {
			if v, ok := s.at(ms); ok {
				pts = append(pts, "["+secsOf(ms)+`,"`+strconv.FormatFloat(v, 'g', -1, 64)+`"]`)
			}
		}
		if len(pts) == 0 {
			continue
		}
		if !first {
			b.WriteByte(',')
		}
		first = false
		m, _ := json.Marshal(s.labels)
		b.WriteString(`{"metric":` + string(m) + `,"values":[` + strings.Join(pts, ",") + `]}`)
	}
	b.WriteString(`]}}`)
	return b.String()
}

// burnUp is a PulsusDB stand-in for range reads: it records each, answers it with answer, holds
// it while hold returns an open channel, and counts reads in flight by class.
type burnUp struct {
	*httptest.Server
	t      *testing.T
	mu     sync.Mutex
	reads  []rangeRead
	answer func(r rangeRead) (int, string)
	hold   func(r rangeRead) <-chan struct{}
	class  func(r rangeRead) string
	now    map[string]int
	most   map[string]int
	during func() // called with each read in flight (after counting)
}

func newBurnUp(t *testing.T, answer func(rangeRead) (int, string)) *burnUp {
	t.Helper()
	u := &burnUp{t: t, answer: answer, now: map[string]int{}, most: map[string]int{}}
	u.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		_ = req.ParseForm()
		if req.URL.Path == "/api/v1/metadata" {
			reply(w, 200, `{"status":"success","data":{}}`)
			return
		}
		if req.URL.Path != "/api/v1/query_range" {
			reply(w, 400, `{"status":"error","errorType":"bad_data","error":"range reads only"}`)
			return
		}
		r := rangeRead{Query: req.Form.Get("query"), Start: msOf(t, req.Form.Get("start")), End: msOf(t, req.Form.Get("end")),
			Step: msOf(t, req.Form.Get("step"))}
		u.mu.Lock()
		u.reads = append(u.reads, r)
		class := ""
		if u.class != nil {
			class = u.class(r)
		}
		u.now[class]++
		u.most[class] = max(u.most[class], u.now[class])
		hold, during := u.hold, u.during
		u.mu.Unlock()
		if during != nil {
			during()
		}
		if hold != nil {
			if ch := hold(r); ch != nil {
				<-ch
			}
		}
		u.mu.Lock()
		u.now[class]--
		u.mu.Unlock()
		status, body := u.answer(r)
		reply(w, status, body)
	}))
	t.Cleanup(u.Close)
	return u
}

func (u *burnUp) taken() []rangeRead {
	u.mu.Lock()
	defer u.mu.Unlock()
	out := slices.Clone(u.reads)
	u.reads = nil
	return out
}

func (u *burnUp) inFlight(class string) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.now[class]
}

// waitFor polls cond every 5 ms for at most 10 s.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// burnSource is a Source over a fresh client with budget, series cap S and its own registry.
func burnSource(budget int64, maxSeries int) (*pdbsource.Source, *prometheus.Registry) {
	reg := prometheus.NewRegistry()
	src, _ := source(nil, func(o *pdbsource.Options) {
		o.BurnBudgetBytes, o.BurnMaxSeries, o.Registerer = budget, maxSeries, reg
	})
	return src, reg
}

const defaultBudget = int64(512 << 20)

// metric is the value of a gauge or counter of reg with the given labels (0 when absent).
func metric(t *testing.T, reg *prometheus.Registry, name string, labels map[string]string) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != name {
			continue
		}
	next:
		for _, m := range mf.GetMetric() {
			for _, lp := range m.GetLabel() {
				if labels[lp.GetName()] != lp.GetValue() {
					continue next
				}
			}
			if m.GetGauge() != nil {
				return m.GetGauge().GetValue()
			}
			return m.GetCounter().GetValue()
		}
	}
	return 0
}

func gauge(t *testing.T, reg *prometheus.Registry) float64 {
	t.Helper()
	return metric(t, reg, "dash_alerting_burn_buffer_bytes", nil)
}

func refused(t *testing.T, reg *prometheus.Registry, reason string) float64 {
	t.Helper()
	return metric(t, reg, "dash_alerting_burn_refused_total", map[string]string{"reason": reason})
}

func evalAt(t *testing.T, src *pdbsource.Source, r *eval.Rule, at int64) (eval.Answer, error) {
	t.Helper()
	return src.Eval(ctxWithin(t, 20*time.Second), r, time.UnixMilli(at))
}

func mustEval(t *testing.T, src *pdbsource.Source, r *eval.Rule, at int64) eval.Answer {
	t.Helper()
	a, err := evalAt(t, src, r, at)
	if err != nil {
		t.Fatalf("Eval at %d: %v", at, err)
	}
	return a
}

// afterPhase is a tick 1 m after one of r's reconcile points (the next one is 14 m later).
func afterPhase(r *eval.Rule) int64 {
	p := pdbsource.BurnPhase(r.ID).Milliseconds()
	base := tick.UnixMilli() - tick.UnixMilli()%(15*minute)
	return base + p + minute
}

func sameReads(t *testing.T, what string, got []rangeRead, want ...rangeRead) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("%s: reads %v, want %v", what, got, want)
	}
}

// TestBurnBuffer (T16 §4.1, §4.2): a cold read of the longest window, then each tick re-reads the
// last Lb = 5 ticks; a rerun reads nothing; a new version reads cold; a catch-up tick reads its
// whole range and installs nothing.
func TestBurnBuffer(t *testing.T) {
	u := newBurnUp(t, nil)
	u.answer = func(r rangeRead) (int, string) {
		return 200, matrix([]mser{{map[string]string{"svc": "a"}, constant(0.0001)}}, r)
	}
	src, _ := burnSource(defaultBudget, 1000)
	r := burnRule(t, u.URL, "ratio_buffer", hourPair)
	t0 := afterPhase(r)
	rd := func(from, to int64) rangeRead { return rangeRead{"ratio_buffer", from, to, minute} }

	mustEval(t, src, r, t0)
	sameReads(t, "t0", u.taken(), rd(t0-59*minute, t0))
	mustEval(t, src, r, t0+minute)
	sameReads(t, "t0+1m", u.taken(), rd(t0-4*minute, t0+minute))
	mustEval(t, src, r, t0+minute)
	sameReads(t, "rerun", u.taken())
	mustEval(t, src, r, t0+5*minute)
	sameReads(t, "t0+5m", u.taken(), rd(t0-3*minute, t0+5*minute))
	v2 := *r
	v2.Version = 2
	mustEval(t, src, &v2, t0+6*minute)
	sameReads(t, "new version", u.taken(), rd(t0-53*minute, t0+6*minute))
	mustEval(t, src, &v2, t0-3*minute)
	sameReads(t, "catch-up", u.taken(), rd(t0-62*minute, t0-3*minute))
	// The catch-up installed nothing: the buffer still ends at t0+6m.
	mustEval(t, src, &v2, t0+7*minute)
	sameReads(t, "after the catch-up", u.taken(), rd(t0+2*minute, t0+7*minute))
}

// TestBurnScopeChange (T16-023): a narrower scope is a new key, read cold under the new request
// context (which the client refuses), never answered from the old buffer; a binding of another
// organisation reads nothing, drops the buffer and is a PlanError.
func TestBurnScopeChange(t *testing.T) {
	u := newBurnUp(t, func(r rangeRead) (int, string) {
		return 200, matrix([]mser{{map[string]string{"svc": "a"}, constant(0.0001)}}, r)
	})
	scope := core.FullTenantScope()
	reg := prometheus.NewRegistry()
	src, _ := source(nil, func(o *pdbsource.Options) {
		o.BurnBudgetBytes, o.BurnMaxSeries, o.Registerer = defaultBudget, 1000, reg
		o.Scope = func(uuid.UUID) core.DataScope { return scope }
	})
	r := burnRule(t, u.URL, "ratio_scope", hourPair)
	t0 := afterPhase(r)
	if a := mustEval(t, src, r, t0); len(a.Series) != 1 {
		t.Fatalf("tick 1: %+v", a)
	}
	u.taken()
	if gauge(t, reg) == 0 {
		t.Fatal("tick 1 holds no buffer")
	}
	scope = core.ScopedTenant(core.ScopeClause{Attrs: map[string][]string{"team": {"a"}}})
	a, err := evalAt(t, src, r, t0+minute)
	var de *pulsusdb.Error
	if !errors.As(err, &de) || de.Kind != pulsusdb.KindScopeDenied || len(a.Series) != 0 {
		t.Errorf("tick 2: %+v, %v; want the narrower scope's refusal, no cached answer", a, err)
	}
	sameReads(t, "tick 2", u.taken())
	if g := gauge(t, reg); g != 0 {
		t.Errorf("tick 2: the old buffer is still held (%v B)", g)
	}
	scope = core.FullTenantScope()
	mustEval(t, src, r, t0+2*minute)
	u.taken()
	other := *r
	other.Tenant.OrgID = otherOrg
	_, err = evalAt(t, src, &other, t0+3*minute)
	var pe *pdbsource.PlanError
	if !errors.As(err, &pe) {
		t.Errorf("tick 3: %v, want a PlanError", err)
	}
	sameReads(t, "tick 3", u.taken())
	if g := gauge(t, reg); g != 0 {
		t.Errorf("tick 3: the buffer is still held (%v B)", g)
	}
}

// expectScore is the score at `at` of a series with values f, as the core computes it over the
// L ticks ending at `at`.
func expectScore(t *testing.T, r *eval.Rule, f func(int64) (float64, bool), at int64, l int) float64 {
	t.Helper()
	vs := make([]float64, l)
	for i := range vs {
		ms := at - int64(l-1-i)*minute
		vs[i] = math.NaN()
		if v, ok := f(ms); ok {
			vs[i] = v
		}
	}
	out := make([]float64, l)
	alertcore.BurnScores(vs, r.Core.Cond, out)
	return out[l-1]
}

// TestBurnLateSample (r1 #3): a sample written later than Lb is missed until the next reconcile
// point; one 3 minutes late is read at the first tick after it is written.
func TestBurnLateSample(t *testing.T) {
	var now int64
	var mu sync.Mutex
	u := newBurnUp(t, nil)
	r := burnRule(t, u.URL, "ratio_late", hourPair)
	t0 := afterPhase(r) + 14*minute - 30*minute // a reconcile point at t0+30m (and t0+15m)
	late := map[int64]int64{t0 + 2*minute: t0 + 20*minute, t0 + 40*minute: t0 + 43*minute}
	written := func(upTo int64) func(int64) (float64, bool) {
		return func(ms int64) (float64, bool) {
			if from, ok := late[ms]; ok {
				return 0, upTo >= from
			}
			return 0.02, true
		}
	}
	u.answer = func(r rangeRead) (int, string) {
		mu.Lock()
		defer mu.Unlock()
		return 200, matrix([]mser{{map[string]string{"svc": "a"}, written(now)}}, r)
	}
	src, _ := burnSource(defaultBudget, 1000)
	for k := int64(0); k <= 45; k++ {
		at := t0 + k*minute
		mu.Lock()
		now = at
		mu.Unlock()
		a := mustEval(t, src, r, at)
		// The first sample is written at t0+20m but read only at the reconcile point t0+30m.
		seen := at
		if k >= 20 && k <= 29 {
			seen = t0 + 19*minute
		}
		want := expectScore(t, r, written(seen), at, 60)
		switch {
		case math.IsNaN(want) && len(a.Series) != 0:
			t.Errorf("t0+%dm: %+v, want no series (no point yet)", k, a.Series)
		case math.IsNaN(want):
		case len(a.Series) != 1:
			t.Errorf("t0+%dm: %+v, want one series", k, a.Series)
		case a.Series[0].Value != want:
			t.Errorf("t0+%dm: score %v, want %v", k, a.Series[0].Value, want)
		}
	}
	if without, with := expectScore(t, r, written(t0+19*minute), t0+29*minute, 60), expectScore(t, r, written(t0+20*minute), t0+29*minute, 60); without == with {
		t.Fatal("the late sample does not change the score: the test proves nothing")
	}
}

// TestBurnHighCardinality (r3 #4): a read with more series than Se stops at the extra one.
func TestBurnHighCardinality(t *testing.T) {
	for _, c := range []struct {
		long string
		n    int
	}{{"1h", 1001}, {"5000m", 201}} {
		u := newBurnUp(t, func(r rangeRead) (int, string) {
			ss := make([]mser, c.n)
			for i := range ss {
				ss[i] = mser{map[string]string{"i": strconv.Itoa(i)}, func(ms int64) (float64, bool) { return 0.0001, ms == r.End }}
			}
			return 200, matrix(ss, r)
		})
		src, reg := burnSource(defaultBudget, 1000)
		r := burnRule(t, u.URL, "ratio_card", pair(c.long))
		if _, err := evalAt(t, src, r, afterPhase(r)); !errors.Is(err, pdbsource.ErrBurnTooLarge) {
			t.Errorf("%s, %d series: %v, want ErrBurnTooLarge", c.long, c.n, err)
		}
		if got := refused(t, reg, "rule_cap"); got != 1 {
			t.Errorf("%s: refused_total{rule_cap} %v, want 1", c.long, got)
		}
		if g := gauge(t, reg); g != 0 {
			t.Errorf("%s: gauge %v after the refusal, want 0", c.long, g)
		}
	}
}

// TestBurnLabelHeavy (r3 #4): a series over 4 KiB of labels or 32 labels, and a body over its
// cap, each stop decoding and release the reservation.
func TestBurnLabelHeavy(t *testing.T) {
	heavy := map[string]string{"a": strings.Repeat("x", 4096)} // 1 + 4096 bytes
	many := map[string]string{}
	for i := range 33 {
		many[fmt.Sprintf("l%02d", i)] = "v"
	}
	cases := map[string]func(r rangeRead) string{
		"4097 label bytes": func(r rangeRead) string { return matrix([]mser{{heavy, constant(0.0001)}}, r) },
		"33 labels":        func(r rangeRead) string { return matrix([]mser{{many, constant(0.0001)}}, r) },
		"body past the cap": func(r rangeRead) string {
			// The cap of Se = 1 000, k = 60: n × 64 + Se × 25 KiB + 64 KiB; one byte past it.
			body := matrix([]mser{{map[string]string{"a": "b"}, constant(0.0001)}}, r)
			pad := 60_000*64 + 1000*(25<<10) + (64 << 10) + 1 - len(body)
			return body[:len(body)-1] + strings.Repeat(" ", pad) + "}"
		},
	}
	for name, body := range cases {
		u := newBurnUp(t, func(r rangeRead) (int, string) { return 200, body(r) })
		src, reg := burnSource(defaultBudget, 1000)
		r := burnRule(t, u.URL, "ratio_labels", hourPair)
		if _, err := evalAt(t, src, r, afterPhase(r)); !errors.Is(err, pdbsource.ErrBurnTooLarge) {
			t.Errorf("%s: %v, want ErrBurnTooLarge", name, err)
		}
		if g := gauge(t, reg); g != 0 {
			t.Errorf("%s: gauge %v, want 0 (reservation released)", name, g)
		}
	}
}

// seriesN is n series i=0…n−1 with a point at every tick.
func seriesN(n int, v float64) []mser {
	out := make([]mser, n)
	for i := range out {
		out[i] = mser{map[string]string{"i": strconv.Itoa(i)}, constant(v)}
	}
	return out
}

// TestBurnIncrementalNewSeries (r4 #4): an incremental read reserves rings for the series it may
// add, by the closed form, and picks its slot by the reservation.
func TestBurnIncrementalNewSeries(t *testing.T) {
	const seriesBytes, sample, decode = int64(4<<10 + 1536), int64(48), int64(1 << 20)
	for _, c := range []struct {
		name      string
		long      string
		maxSeries int
		se, l     int64
		slot      string
	}{
		{"L 10 000 (Se 100)", "10000m", 1000, 100, 10_000, "small"},
		{"S 10 000, L 60 (Se 10 000)", "1h", 10_000, 10_000, 60, "large"},
	} {
		n := 10
		u := newBurnUp(t, func(r rangeRead) (int, string) { return 200, matrix(seriesN(n, 0.0001), r) })
		src, reg := burnSource(defaultBudget, c.maxSeries)
		r := burnRule(t, u.URL, "ratio_new", pair(c.long))
		t0 := afterPhase(r)
		mustEval(t, src, r, t0)
		n = 100
		if a := mustEval(t, src, r, t0+minute); len(a.Series) != 100 {
			t.Errorf("%s: %d series answered, want 100", c.name, len(a.Series))
		}
		const k, h = int64(6), int64(10)
		want := c.se*seriesBytes + min(c.se*k, 1_000_000)*sample + (c.se-h)*(c.l*8+seriesBytes) + decode +
			c.l*32 + c.se*64 // the scoring scratch: 32 B per tick, 64 B per answered series
		reserve, slot := src.BurnLastRead()
		if reserve != want || slot != c.slot {
			t.Errorf("%s: reserve %d in a %s slot, want %d in a %s slot", c.name, reserve, slot, want, c.slot)
		}
		if o := src.BurnOverdrafts(); o != 0 {
			t.Errorf("%s: %d draws past the reservation", c.name, o)
		}
		if g, held := gauge(t, reg), float64(100*seriesBytes+100*c.l*8); g != held {
			t.Errorf("%s: gauge %v after install, want the held %v", c.name, g, held)
		}
	}
}

// TestBurnFullCapBody (r4 #8): the longest legal body of Se = 100 series and k = 60 pairs, padded
// to the cap − 1 B and to the cap, is accepted; one byte past the cap is refused.
func TestBurnFullCapBody(t *testing.T) {
	const at = int64(253402300799999) // 9999-12-31T23:59:59.999Z
	escape := func(s string) string {
		var b strings.Builder
		for _, c := range []byte(s) {
			fmt.Fprintf(&b, `\u%04x`, c)
		}
		return b.String()
	}
	body := func(r rangeRead, extra int) string {
		var b strings.Builder
		b.WriteString(`{"status":"success","data":{"resultType":"matrix","result":[`)
		for i := range 100 {
			if i > 0 {
				b.WriteByte(',')
			}
			value := fmt.Sprintf("%03d", i) + strings.Repeat("x", 4092)
			b.WriteString(`{"metric":{"` + escape("l") + `":"` + escape(value) + `"},"values":[`)
			for ms := r.Start; ms <= r.End; ms += r.Step {
				if ms > r.Start {
					b.WriteByte(',')
				}
				b.WriteString(`[` + secsOf(ms) + `,"-1.2345678901234567e-308"]`)
			}
			b.WriteString(`]}`)
		}
		b.WriteString(`]}`)
		limit := 6000*64 + 100*(25<<10) + (64 << 10)
		if b.Len()+1 > limit {
			t.Fatalf("the full body is %d bytes, over the cap %d", b.Len()+1, limit)
		}
		b.WriteString(strings.Repeat(" ", limit-1-b.Len()-1+extra))
		b.WriteString(`}`)
		return b.String()
	}
	for _, extra := range []int{0, 1, 2} {
		u := newBurnUp(t, func(r rangeRead) (int, string) { return 200, body(r, extra) })
		src, reg := burnSource(defaultBudget, 100)
		r := burnRule(t, u.URL, "ratio_full", hourPair)
		a, err := evalAt(t, src, r, at)
		switch {
		case extra < 2 && (err != nil || len(a.Series) != 100):
			t.Errorf("cap − %d B: %d series, %v; want all 100", 1-extra, len(a.Series), err)
		case extra == 2 && !errors.Is(err, pdbsource.ErrBurnTooLarge):
			t.Errorf("cap + 1 B: %v, want ErrBurnTooLarge", err)
		}
		if extra == 2 && gauge(t, reg) != 0 {
			t.Error("cap + 1 B: the reservation is still held")
		}
	}
}

// TestBurnBudget (r2 #4): a cold read evicts an idle buffer to fit; a read that still does not fit
// sends nothing and is ErrBurnBudget.
func TestBurnBudget(t *testing.T) {
	release := make(chan struct{})
	u := newBurnUp(t, func(r rangeRead) (int, string) {
		ss := make([]mser, 0, 1000)
		n := 1
		if r.Query == "ratio_a" {
			n = 1000
		}
		for i := range n {
			ss = append(ss, mser{map[string]string{"i": strconv.Itoa(i)}, func(ms int64) (float64, bool) { return 0.0001, ms == r.End }})
		}
		return 200, matrix(ss, r)
	})
	u.hold = func(r rangeRead) <-chan struct{} {
		if r.Query == "ratio_b" {
			return release
		}
		return nil
	}
	src, reg := burnSource(64<<20, 1000)
	a := burnRule(t, u.URL, "ratio_a", pair("1000m"))
	b := burnRule(t, u.URL, "ratio_b", pair("1000m"))
	c := burnRule(t, u.URL, "ratio_c", pair("1000m"))
	at := afterPhase(a)
	mustEval(t, src, a, at)
	if g := gauge(t, reg); g != 1000*(4<<10+1536)+8*1000*1000 {
		t.Fatalf("A holds %v B, want 13 632 000", g)
	}
	done := make(chan error, 1)
	go func() {
		_, err := evalAt(t, src, b, at)
		done <- err
	}()
	waitFor(t, "B's read", func() bool { return u.inFlight("") == 1 })
	if got := metric(t, reg, "dash_alerting_burn_evicted_total", nil); got != 1 {
		t.Errorf("evicted_total %v, want 1 (A)", got)
	}
	u.taken()
	if _, err := evalAt(t, src, c, at); !errors.Is(err, pdbsource.ErrBurnBudget) {
		t.Errorf("C: %v, want ErrBurnBudget", err)
	}
	sameReads(t, "C", u.taken())
	if got := refused(t, reg, "budget"); got != 1 {
		t.Errorf("refused_total{budget} %v, want 1", got)
	}
	close(release)
	if err := <-done; err != nil {
		t.Errorf("B: %v", err)
	}
	if g := gauge(t, reg); g != 1*(4<<10+1536)+8*1000 {
		t.Errorf("after B: gauge %v, want B's held bytes", g)
	}
}

// TestBurnPressure (r3 #4): reads take a slot by their reservation, at most 2 large and 4 small
// in flight; the gauge never passes the budget; all install once released.
func TestBurnPressure(t *testing.T) {
	release := make(chan struct{})
	var held sync.Once
	u := newBurnUp(t, func(r rangeRead) (int, string) {
		return 200, matrix([]mser{{map[string]string{"i": "0"}, constant(0.0001)}}, r)
	})
	u.class = func(r rangeRead) string { return strings.SplitN(r.Query, "_", 2)[0] }
	src, reg := burnSource(defaultBudget, 1000)
	var cold, warm []*eval.Rule
	for i := range 6 {
		cold = append(cold, burnRule(t, u.URL, fmt.Sprintf("cold_%d", i), pair("1000m")))
	}
	for i := range 10 {
		warm = append(warm, burnRule(t, u.URL, fmt.Sprintf("inc_%d", i), hourPair))
	}
	at := afterPhase(cold[0])
	for _, r := range warm {
		mustEval(t, src, r, at)
	}
	u.taken()
	var maxGauge float64
	var gmu sync.Mutex
	u.during = func() {
		g := gauge(t, reg)
		gmu.Lock()
		maxGauge = max(maxGauge, g)
		gmu.Unlock()
	}
	u.mu.Lock()
	u.most = map[string]int{}
	u.mu.Unlock()
	u.hold = func(rangeRead) <-chan struct{} { return release }
	var wg sync.WaitGroup
	errs := make(chan error, 16)
	for _, r := range slices.Concat(cold, warm) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := evalAt(t, src, r, at+minute)
			errs <- err
		}()
	}
	waitFor(t, "6 reads in flight", func() bool { return u.inFlight("cold")+u.inFlight("inc") == 6 })
	time.Sleep(50 * time.Millisecond)
	held.Do(func() { close(release) })
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Errorf("a read failed: %v", err)
		}
	}
	u.mu.Lock()
	most := maps(u.most)
	u.mu.Unlock()
	if most["cold"] != 2 || most["inc"] != 4 {
		t.Errorf("most in flight: %v, want 2 large (cold) and 4 small (inc)", most)
	}
	if maxGauge > float64(defaultBudget) || maxGauge == 0 {
		t.Errorf("gauge peaked at %v, budget %d", maxGauge, defaultBudget)
	}
	if n := len(u.taken()); n != 16 {
		t.Errorf("%d reads, want 16", n)
	}
	if o := src.BurnOverdrafts(); o != 0 {
		t.Errorf("%d draws past a reservation", o)
	}
}

func maps(m map[string]int) map[string]int {
	out := make(map[string]int, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// TestBurnGapRecovery (r2 #7): after reads failed for longer than the window, the next success is
// one cold read of the window, answering as a fresh source does.
func TestBurnGapRecovery(t *testing.T) {
	var failing bool
	var mu sync.Mutex
	f := func(ms int64) (float64, bool) { return 0.00005 * float64(1+(ms/minute)%7), true }
	u := newBurnUp(t, func(r rangeRead) (int, string) {
		mu.Lock()
		defer mu.Unlock()
		if failing {
			return 400, `{"status":"error","errorType":"bad_data","error":"down"}`
		}
		return 200, matrix([]mser{{map[string]string{"svc": "a"}, f}}, r)
	})
	src, _ := burnSource(defaultBudget, 1000)
	r := burnRule(t, u.URL, "ratio_gap", hourPair)
	t0 := afterPhase(r)
	mustEval(t, src, r, t0)
	mu.Lock()
	failing = true
	mu.Unlock()
	for k := int64(1); k <= 70; k++ {
		if _, err := evalAt(t, src, r, t0+k*minute); err == nil {
			t.Fatalf("t0+%dm: no error", k)
		}
	}
	mu.Lock()
	failing = false
	mu.Unlock()
	u.taken()
	a := mustEval(t, src, r, t0+71*minute)
	sameReads(t, "t0+71m", u.taken(), rangeRead{"ratio_gap", t0 + 12*minute, t0 + 71*minute, minute})
	fresh, _ := burnSource(defaultBudget, 1000)
	b := mustEval(t, fresh, r, t0+71*minute)
	if len(a.Series) != 1 || len(b.Series) != 1 || a.Series[0].Value != b.Series[0].Value {
		t.Errorf("answers %+v, a fresh source's %+v", a, b)
	}
}

// TestBurnConcurrent (T16-008): a failed read keeps the buffer; an older read that finishes last
// installs nothing; every reservation is released.
func TestBurnConcurrent(t *testing.T) {
	var mu sync.Mutex
	fail := map[int64]bool{}
	gates := map[int64]chan struct{}{}
	u := newBurnUp(t, func(r rangeRead) (int, string) {
		mu.Lock()
		defer mu.Unlock()
		if fail[r.End] {
			return 400, `{"status":"error","errorType":"bad_data","error":"down"}`
		}
		return 200, matrix([]mser{{map[string]string{"svc": "a"}, constant(0.0001)}}, r)
	})
	u.hold = func(r rangeRead) <-chan struct{} {
		mu.Lock()
		defer mu.Unlock()
		return gates[r.End]
	}
	src, reg := burnSource(defaultBudget, 1000)
	r := burnRule(t, u.URL, "ratio_conc", hourPair)
	t0 := afterPhase(r)
	rd := func(from, to int64) rangeRead { return rangeRead{"ratio_conc", from, to, minute} }
	mustEval(t, src, r, t0)
	heldBytes := gauge(t, reg)
	mu.Lock()
	fail[t0+minute] = true
	mu.Unlock()
	if _, err := evalAt(t, src, r, t0+minute); err == nil {
		t.Fatal("t0+1m: the failed read gave no error")
	}
	u.taken()
	mustEval(t, src, r, t0+2*minute)
	sameReads(t, "after the failure", u.taken(), rd(t0-4*minute, t0+2*minute))

	gate := make(chan struct{})
	mu.Lock()
	gates[t0+3*minute] = gate
	mu.Unlock()
	older := make(chan error, 1)
	go func() {
		_, err := evalAt(t, src, r, t0+3*minute)
		older <- err
	}()
	waitFor(t, "the older read", func() bool { return u.inFlight("") == 1 })
	mustEval(t, src, r, t0+4*minute)
	close(gate)
	if err := <-older; err != nil {
		t.Errorf("the older read: %v", err)
	}
	u.taken()
	mustEval(t, src, r, t0+5*minute)
	sameReads(t, "the newer end kept", u.taken(), rd(t0, t0+5*minute))
	if g := gauge(t, reg); g != heldBytes {
		t.Errorf("gauge %v, want the held %v (reservations released)", g, heldBytes)
	}
}

// TestBurnAnswer (T16 §4.1): a series with a point at the tick answers its score; one without is
// no series.
func TestBurnAnswer(t *testing.T) {
	var at int64
	u := newBurnUp(t, func(r rangeRead) (int, string) {
		return 200, matrix([]mser{
			{map[string]string{"svc": "a"}, constant(0.012)},
			{map[string]string{"svc": "b"}, func(ms int64) (float64, bool) { return 0.012, ms != at }},
		}, r)
	})
	src, _ := burnSource(defaultBudget, 1000)
	r := burnRule(t, u.URL, "ratio_answer", hourPair)
	at = afterPhase(r)
	a := mustEval(t, src, r, at)
	if len(a.Series) != 1 || a.Series[0].Value != 2 || len(a.Series[0].Labels) != 1 || a.Series[0].Labels[0].Value != "a" {
		t.Errorf("answer %+v, want [svc=a: 2]", a.Series)
	}
}
