// Package pulsusfake is a PulsusDB stand-in that replays recorded transcripts and records what
// it received, including cancellation (plan #62 §4.7). Tests get it strict through fakeharness;
// cmd/pulsus-fake serves it for the dev stack with the generator on.
package pulsusfake

import (
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/listgen"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusfake/tracegen"
)

// Options configure a Fake. Generate answers an unmatched /api/v1/query_range or /api/v1/query
// with one generated series instead of a 404 (dev stack only). MaxRecords > 0 keeps only the
// newest MaxRecords records: the oldest is dropped when one is added (plan #63 §3.6).
type Options struct {
	Generate   bool
	MaxRecords int
	// ClipToGrid answers a query_range transcript's matrix with only its samples on the request's
	// grid (start ≤ t ≤ end, on the step), as a real PulsusDB does (#304: the range store asks for
	// neighbouring windows and coarser steps of a recorded query).
	ClipToGrid bool
	// Flip, when set, makes the generator answer an instant query with Flip's series (nil: the
	// one sin series).
	Flip *Flip
	// GenerateDelay is waited before every generated answer; a request cancelled meanwhile is
	// recorded as for a transcript's DelayMs.
	GenerateDelay time.Duration
	// Traces answers what no transcript answers under /api/traces/v1/ from the made-up traces of tracegen.
	Traces bool
	// Lists answers what no transcript answers of the lists of metrics, labels and values from a made-up source of listgen.
	Lists *listgen.Source
}

// Flip makes the generator answer an instant query (/api/v1/query) with Series series
// {series="<i>"}, i < Series, and series i's value at form time t (seconds) for query q:
//
//	k = ⌊t / IntervalS⌋;  h = fnv32a(q ‖ 0x00 ‖ decimal(i)) mod Period
//	v = ⌊(k + h) / (Period/2)⌋ mod 2          (0 or 1)
//
// so each instance changes value once every Period/2 ticks: 2/Period of them per tick (#591).
// Period is even and ≥ 2. Range queries are unchanged.
type Flip struct {
	Series, Period int
	IntervalS      int64
}

// Recorded is one request the fake received.
type Recorded struct {
	Transcript           string // "" when none matched, "generated" for the generator
	Method, Path         string
	Form                 url.Values
	Header               http.Header
	ReceivedAt           time.Time
	Cancelled, Completed bool
	CancelledAt          time.Time
}

// unexpectedBody answers a request no transcript matches.
const unexpectedBody = `{"status":"error","errorType":"not_found","error":"pulsus-fake: unexpected request"}`

// Fake serves transcripts. It is safe for concurrent use.
type Fake struct {
	ts      []Transcript
	o       Options
	mu      sync.Mutex
	recs    []*Recorded
	changed chan struct{} // closed and replaced on every record change
}

// New returns a fake serving ts.
func New(ts []Transcript, o Options) *Fake {
	return &Fake{ts: ts, o: o, changed: make(chan struct{})}
}

// ServeHTTP answers one request.
func (f *Fake) ServeHTTP(w http.ResponseWriter, r *http.Request) { f.Serve(w, r) }

// Serve answers one request and returns its record as it ended (cmd/pulsus-fake logs it).
func (f *Fake) Serve(w http.ResponseWriter, r *http.Request) Recorded {
	_ = r.ParseForm()
	rec := &Recorded{Method: r.Method, Path: r.URL.Path, Form: r.Form, Header: r.Header.Clone(), ReceivedAt: time.Now()}
	var t *Transcript
	for i := range f.ts {
		if f.ts[i].matches(r.Method, r.URL.Path, r.Form) && (f.ts[i].Match.Query != nil || f.ts[i].Match.QueryPrefix != nil) {
			t = &f.ts[i]
			break
		}
	}
	if t == nil {
		for i := range f.ts {
			if f.ts[i].Match.Query == nil && f.ts[i].Match.QueryPrefix == nil && f.ts[i].matches(r.Method, r.URL.Path, r.Form) {
				t = &f.ts[i]
				break
			}
		}
	}
	lists := t == nil && f.o.Lists != nil && listgen.Serves(r)
	generate := t == nil && !lists && f.o.Generate && (r.URL.Path == "/api/v1/query_range" || r.URL.Path == "/api/v1/query")
	traces := t == nil && !lists && f.o.Traces && tracegen.Serves(r.URL.Path)
	switch {
	case t != nil:
		rec.Transcript = t.Name
	case lists, generate, traces:
		rec.Transcript = "generated"
	}
	f.add(rec)
	switch {
	case t != nil:
		f.replay(w, r, rec, t.Response)
	case generate:
		f.generate(w, r, rec)
	case lists, traces:
		if lists {
			f.o.Lists.ServeHTTP(w, r)
		} else {
			tracegen.Serve(w, r)
		}
		if r.Context().Err() != nil {
			f.cancelled(rec)
			break
		}
		f.update(rec, func(x *Recorded) { x.Completed = true })
	default:
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, unexpectedBody)
		f.update(rec, func(x *Recorded) { x.Completed = true })
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	return *rec
}

func (f *Fake) replay(w http.ResponseWriter, r *http.Request, rec *Recorded, resp Response) {
	if resp.Hang {
		<-r.Context().Done()
		f.cancelled(rec)
		return
	}
	if resp.DelayMs > 0 {
		t := time.NewTimer(time.Duration(resp.DelayMs) * time.Millisecond)
		defer t.Stop()
		select {
		case <-t.C:
		case <-r.Context().Done():
			f.cancelled(rec)
			return
		}
	}
	for k, v := range resp.Headers {
		w.Header().Set(k, v)
	}
	w.WriteHeader(resp.Status)
	switch {
	case resp.Generate != nil:
		_, _ = io.WriteString(w, generated(r, *resp.Generate))
	case resp.BodyText != nil:
		_, _ = io.WriteString(w, *resp.BodyText)
	case f.o.ClipToGrid && r.URL.Path == "/api/v1/query_range" && resp.Status == http.StatusOK:
		_, _ = w.Write(clipMatrix(r, resp.Body))
	default:
		_, _ = w.Write(resp.Body)
	}
	if resp.HangAfterBody {
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
		f.cancelled(rec)
		return
	}
	f.update(rec, func(x *Recorded) { x.Completed = true })
}

// generate answers one series {fake="generated"} with sin(t_s / 600) on the request's grid
// (query_range) or at its time (query), or with Options.Flip an instant query with the flip
// series; Options.GenerateDelay is waited first.
func (f *Fake) generate(w http.ResponseWriter, r *http.Request, rec *Recorded) {
	if f.o.GenerateDelay > 0 {
		t := time.NewTimer(f.o.GenerateDelay)
		defer t.Stop()
		select {
		case <-t.C:
		case <-r.Context().Done():
			f.cancelled(rec)
			return
		}
	}
	num := func(k string, def float64) float64 {
		v, err := strconv.ParseFloat(r.Form.Get(k), 64)
		if err != nil {
			return def
		}
		return v
	}
	val := func(t float64) string { return strconv.FormatFloat(math.Sin(t/600), 'g', -1, 64) }
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Pulsus-Query-Id", "fake-generated")
	var body string
	switch {
	case r.URL.Path == "/api/v1/query" && f.o.Flip != nil:
		at := num("time", float64(time.Now().Unix()))
		body = flipBody(*f.o.Flip, r.Form.Get("query"), at)
	case r.URL.Path == "/api/v1/query":
		at := num("time", float64(time.Now().Unix()))
		body = fmt.Sprintf(`{"status":"success","data":{"resultType":"vector","result":[{"metric":{"fake":"generated"},"value":[%s,%q]}]}}`,
			strconv.FormatFloat(at, 'f', -1, 64), val(at))
	default:
		start, end, step := num("start", 0), num("end", 0), num("step", 15)
		if step <= 0 {
			step = 15
		}
		points := ""
		for i := 0; start+float64(i)*step <= end && i < 11001; i++ {
			t := start + float64(i)*step
			if i > 0 {
				points += ","
			}
			points += fmt.Sprintf("[%s,%q]", strconv.FormatFloat(t, 'f', -1, 64), val(t))
		}
		body = `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"fake":"generated"},"values":[` + points + `]}]}}`
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, body)
	f.update(rec, func(x *Recorded) { x.Completed = true })
}

// flipBody is the vector body of the flip series of query q at time at (seconds, ≥ 0): series i is
// ⌊(k + h) / (Period/2)⌋ mod 2 with k = ⌊at / IntervalS⌋ and h = fnv32a(q ‖ 0x00 ‖ decimal(i))
// mod Period.
func flipBody(fl Flip, q string, at float64) string {
	k := int64(math.Floor(at / float64(fl.IntervalS)))
	half := int64(fl.Period / 2)
	ts := strconv.FormatFloat(at, 'f', -1, 64)
	var b strings.Builder
	b.Grow(64 + fl.Series*48)
	b.WriteString(`{"status":"success","data":{"resultType":"vector","result":[`)
	h := fnv.New32a()
	for i := range fl.Series {
		h.Reset()
		_, _ = h.Write([]byte(q))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(strconv.Itoa(i)))
		hv := int64(h.Sum32() % uint32(fl.Period)) //nolint:gosec // Period is validated ≥ 2
		v := ((k + hv) / half) % 2
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `{"metric":{"series":"%d"},"value":[%s,"%d"]}`, i, ts, v)
	}
	b.WriteString("]}}")
	return b.String()
}

// clipMatrix is body with every matrix series' samples outside the request's grid dropped (every
// other member kept as it was); a body that is not a success matrix is returned unchanged.
func clipMatrix(r *http.Request, body []byte) []byte {
	var top map[string]json.RawMessage
	var data map[string]json.RawMessage
	var result []map[string]json.RawMessage
	if json.Unmarshal(body, &top) != nil || string(top["status"]) != `"success"` ||
		json.Unmarshal(top["data"], &data) != nil || string(data["resultType"]) != `"matrix"` ||
		json.Unmarshal(data["result"], &result) != nil {
		return body
	}
	num := func(k string) (float64, bool) {
		v, err := strconv.ParseFloat(r.Form.Get(k), 64)
		return v, err == nil
	}
	start, ok1 := num("start")
	end, ok2 := num("end")
	step, ok3 := num("step")
	if !ok1 || !ok2 || !ok3 || step <= 0 {
		return body
	}
	for _, s := range result {
		var values [][]json.RawMessage
		if json.Unmarshal(s["values"], &values) != nil {
			return body
		}
		kept := values[:0]
		for _, p := range values {
			if len(p) != 2 {
				continue
			}
			t, err := strconv.ParseFloat(string(p[0]), 64)
			if err != nil || t < start || t > end || math.Abs(math.Remainder(t-start, step)) > 1e-6 {
				continue
			}
			kept = append(kept, p)
		}
		v, err := json.Marshal(kept)
		if err != nil {
			return body
		}
		s["values"] = v
	}
	var err error
	if data["result"], err = json.Marshal(result); err != nil {
		return body
	}
	if top["data"], err = json.Marshal(data); err != nil {
		return body
	}
	out, err := json.Marshal(top)
	if err != nil {
		return body
	}
	return out
}

// generated is the matrix body of g on the request's grid (start, end and step in seconds), or
// for an instant query (/api/v1/query) the vector of g at the request's time.
func generated(r *http.Request, g Generate) string {
	num := func(k string) float64 {
		v, err := strconv.ParseFloat(r.Form.Get(k), 64)
		if err != nil {
			return 0
		}
		return v
	}
	labels := g.Labels
	if len(labels) == 0 {
		for i := range max(g.Series, 1) {
			labels = append(labels, map[string]string{"series": strconv.Itoa(i)})
		}
	}
	instant := r.URL.Path == "/api/v1/query"
	start, end, step := num("start"), num("end"), num("step")
	level := 0.0
	if !instant {
		level = float64(rollupLevel(g.Rollups, int64(end-start)))
	}
	value := func(i int, ts int64) float64 {
		v := 1 + float64(i) + float64((ts/60)%60)/10
		switch g.Fn {
		case "ratio":
			v = burnRatio(ts)
		case "level":
			v = level
		}
		if g.Spike != nil && ts == g.Spike.AtS {
			v += g.Spike.Value
		}
		return v
	}
	if instant {
		return generatedVector(labels, int64(num("time")), value)
	}
	if step <= 0 {
		step = 15
	}
	var b strings.Builder
	b.WriteString(`{"status":"success","data":{"resultType":"matrix","result":[`)
	for i, ls := range labels {
		if i > 0 {
			b.WriteByte(',')
		}
		m, _ := json.Marshal(ls) // a map of strings always marshals
		b.WriteString(`{"metric":`)
		b.Write(m)
		b.WriteString(`,"values":[`)
		for k := 0; start+float64(k)*step <= end && k < 11001; k++ {
			ts := int64(start + float64(k)*step)
			v := value(i, ts)
			if k > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, "[%d,%q]", ts, strconv.FormatFloat(v, 'g', -1, 64))
		}
		b.WriteString("]}")
	}
	b.WriteString("]}}")
	return b.String()
}

// rollupLevel is the level in seconds of a request lengthS long: that of the last rollup whose from
// is at most lengthS, else 0 (raw samples).
func rollupLevel(rollups [][2]int64, lengthS int64) int64 {
	level := int64(0)
	for _, r := range rollups {
		if r[0] <= lengthS {
			level = r[1]
		}
	}
	return level
}

// burnRatio is the "ratio" fn (#684): an error ratio with two bursts every 6 hours, rising by
// 0.07 % a minute through hour 0 (to 4.13 %) and by 0.03 % a minute through hour 3 (to 1.77 %),
// else 0. Hour 0's burst burns a 99.9 % budget past 14.4× over an hour, hour 3's only past 6×,
// and six hours together stay below 6×.
func burnRatio(ts int64) float64 {
	m := float64((ts / 60) % 60)
	switch (ts / 3600) % 6 {
	case 0:
		return 7 * m / 10000
	case 3:
		return 3 * m / 10000
	}
	return 0
}

// generatedVector is the vector body of one sample per label set at ts (#450: a table of many
// rows from one instant query).
func generatedVector(labels []map[string]string, ts int64, value func(int, int64) float64) string {
	var b strings.Builder
	b.WriteString(`{"status":"success","data":{"resultType":"vector","result":[`)
	for i, ls := range labels {
		if i > 0 {
			b.WriteByte(',')
		}
		m, _ := json.Marshal(ls) // a map of strings always marshals
		b.WriteString(`{"metric":`)
		b.Write(m)
		fmt.Fprintf(&b, `,"value":[%d,%q]}`, ts, strconv.FormatFloat(value(i, ts), 'g', -1, 64))
	}
	b.WriteString("]}}")
	return b.String()
}

func (f *Fake) cancelled(rec *Recorded) {
	at := time.Now()
	f.update(rec, func(x *Recorded) { x.Cancelled, x.CancelledAt = true, at })
}

// add lists rec. A record dropped by MaxRecords is no longer listed; its request goroutine still
// updates its own *Recorded under f.mu.
func (f *Fake) add(rec *Recorded) {
	f.mu.Lock()
	f.recs = append(f.recs, rec)
	for f.o.MaxRecords > 0 && len(f.recs) > f.o.MaxRecords {
		f.recs[0] = nil
		f.recs = f.recs[1:]
	}
	f.notifyLocked()
	f.mu.Unlock()
}

func (f *Fake) update(rec *Recorded, fn func(*Recorded)) {
	f.mu.Lock()
	fn(rec)
	f.notifyLocked()
	f.mu.Unlock()
}

func (f *Fake) notifyLocked() {
	close(f.changed)
	f.changed = make(chan struct{})
}

// Requests returns a copy of the recorded requests, in arrival order.
func (f *Fake) Requests() []Recorded {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]Recorded, 0, len(f.recs))
	for _, r := range f.recs {
		out = append(out, *r)
	}
	return out
}

// WaitCancelled waits until a request answered by transcript was cancelled, or ctx is done.
func (f *Fake) WaitCancelled(ctx context.Context, transcript string) (Recorded, error) {
	for {
		f.mu.Lock()
		for _, r := range f.recs {
			if r.Transcript == transcript && r.Cancelled {
				rec := *r
				f.mu.Unlock()
				return rec, nil
			}
		}
		ch := f.changed
		f.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return Recorded{}, fmt.Errorf("pulsusfake: no cancelled %s request: %w", transcript, ctx.Err())
		}
	}
}

// Unexpected returns the requests no transcript matched (and the generator did not answer).
func (f *Fake) Unexpected() []Recorded {
	var out []Recorded
	for _, r := range f.Requests() {
		if r.Transcript == "" {
			out = append(out, r)
		}
	}
	return out
}

// Reset forgets the recorded requests; requests in flight still complete.
func (f *Fake) Reset() {
	f.mu.Lock()
	f.recs = nil
	f.notifyLocked()
	f.mu.Unlock()
}
