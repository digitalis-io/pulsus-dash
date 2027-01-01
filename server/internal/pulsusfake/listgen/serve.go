package listgen

import (
	"bufio"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Options of a source.
type Options struct {
	// Faster makes every read and the source's own limit so many times shorter than they were: tests take 20, with limits of their own
	// that are as much shorter. 0 is 1.
	Faster int
	// Slower is how many times more than reckoned a read costs, as at a busy source. 0 is 1.
	Slower float64
	// On is called with each read before its time passes; it may change Cost, Status and Lost.
	On func(*Read)
	// MaxReads keeps only the newest of Reads. 0 is all.
	MaxReads int
	// Now is the time of the source, for what it knows of now. nil is time.Now.
	Now func() time.Time
}

// Read is one read of the source.
type Read struct {
	// Kind is names, labels, values, series, metadata, counts, top, log labels, log numbers, log values, tags or tag values.
	Kind, Label string
	Match       []string // or the query
	Found       bool     // values or names by a pattern
	Limit       int      // 0: none
	From, To    time.Time
	At          time.Time     // it began, by the clock of the machine
	Cost        time.Duration // not made faster
	Status      int           // of the answer
	Lost        bool          // the connection breaks, without an answer
	Left        bool          // the one who asked went before the answer
}

// Source answers as a source with the metrics of a World does. It is safe for concurrent use.
type Source struct {
	w       *World
	o       Options
	mu      sync.Mutex
	reads   []*Read
	working int
	most    int
}

// NewSource is a source over w.
func NewSource(w *World, o Options) *Source {
	o.Faster, o.Slower = cmp.Or(o.Faster, 1), cmp.Or(o.Slower, 1)
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Source{w: w, o: o}
}

// Reads are those since the last Reset, in the order in which they began.
func (s *Source) Reads() []Read {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Read, len(s.reads))
	for i, r := range s.reads {
		out[i] = *r
	}
	return out
}

// Working is how many reads the source works on, with those that nobody waits for any more, and the most at once since the last Reset.
func (s *Source) Working() (now, most int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.working, s.most
}

// Reset forgets the reads. Those under way go on.
func (s *Source) Reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reads, s.most = nil, s.working
}

// answer is what a read gives: a status and a body, which is written when its time has passed.
type answer struct {
	status int
	cost   time.Duration
	write  func(w *bufio.Writer)
}

var kinds = map[string]string{
	"/api/v1/labels": "labels", "/api/v1/series": "series", "/api/v1/metadata": "metadata", "/api/v1/status/tsdb": "counts",
	"/api/v1/query": "top", "/api/logs/v1/labels": "log labels", "/api/logs/v1/detected_labels": "log numbers", "/api/traces/v1/tags": "tags",
}

// kindOf is the kind of read that a request is, and the label it is about; "" for what listgen doesn't answer. The form is read.
func kindOf(r *http.Request) (kind, label string) {
	for prefix, k := range map[string]string{"/api/v1/label/": "values", "/api/logs/v1/label/": "log values", "/api/traces/v1/tag/": "tag values"} {
		if rest, ok := strings.CutPrefix(r.URL.Path, prefix); ok {
			label, ok = strings.CutSuffix(rest, "/values")
			if k == "values" && label == metricName {
				k = "names"
			}
			if ok {
				return k, label
			}
		}
	}
	kind = kinds[r.URL.Path]
	if kind == "top" {
		if _, ok := topOf(r.Form.Get("query")); !ok {
			return "", ""
		}
	}
	return kind, ""
}

// Serves reports whether a source answers r, whose form was read: the lists, and two queries for the highest of a metric.
func Serves(r *http.Request) bool {
	kind, _ := kindOf(r)
	return kind != ""
}

func (s *Source) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	_ = r.ParseForm()
	kind, label := kindOf(r)
	if kind == "" {
		http.NotFound(w, r)
		return
	}
	read := &Read{Kind: kind, Label: label, Match: r.Form["match[]"], At: time.Now()}
	if q := r.Form.Get("query") + r.Form.Get("q"); q != "" {
		read.Match = []string{q}
	}
	read.Limit, _ = strconv.Atoi(r.Form.Get("limit"))
	read.From, read.To = timeOf(r.Form.Get("start")), timeOf(r.Form.Get("end"))
	s.mu.Lock()
	if s.reads = append(s.reads, read); s.o.MaxReads > 0 {
		s.reads = slices.Clone(s.reads[max(0, len(s.reads)-s.o.MaxReads):])
	}
	s.working++
	s.most = max(s.most, s.working)
	s.mu.Unlock()
	a := s.answer(read, r)
	s.mu.Lock()
	read.Cost, read.Status = time.Duration(float64(a.cost)*s.o.Slower), a.status
	s.mu.Unlock()
	if s.o.On != nil {
		s.o.On(read)
	}
	s.mu.Lock()
	if read.Cost > ownLimit {
		read.Cost, read.Status = ownLimit, http.StatusServiceUnavailable
	}
	takes, status, lost := read.Cost/time.Duration(s.o.Faster)-time.Since(read.At), read.Status, read.Lost
	s.mu.Unlock()
	// The source works on, whoever waits.
	over := make(chan struct{})
	time.AfterFunc(max(0, takes), func() {
		s.mu.Lock()
		s.working--
		s.mu.Unlock()
		close(over)
	})
	select {
	case <-over:
	case <-r.Context().Done():
		s.mu.Lock()
		read.Left = true
		s.mu.Unlock()
		return
	}
	if lost {
		panic(http.ErrAbortHandler)
	}
	w.Header().Set("X-Pulsus-Query-Id", "fake-lists")
	if status != http.StatusOK {
		refuse(w, kind, status)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	b := bufio.NewWriterSize(w, 64<<10)
	a.write(b)
	_ = b.Flush() // the reader has gone
}

func refuse(w http.ResponseWriter, kind string, status int) {
	typ, why := "execution", errTooBroad.Error()
	switch status {
	case http.StatusServiceUnavailable:
		typ, why = "timeout", "the query took longer than the source allows"
	case http.StatusBadRequest:
		typ, why = "bad_data", "the request can't be read"
	}
	if strings.HasPrefix(kind, "log") || strings.HasPrefix(kind, "tag") {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, why)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `{"status":"error","errorType":%q,"error":%q}`, typ, why)
}

// timeOf reads seconds, or nanoseconds where there are over ten digits; zero without one.
func timeOf(text string) time.Time {
	v, err := strconv.ParseFloat(text, 64)
	if err != nil {
		return time.Time{}
	}
	if len(text) > 10 && !strings.Contains(text, ".") {
		n, _ := strconv.ParseInt(text, 10, 64)
		return time.Unix(0, n)
	}
	return time.UnixMilli(int64(v * 1000))
}

func (s *Source) answer(read *Read, r *http.Request) answer {
	bad := answer{status: http.StatusBadRequest}
	switch read.Kind {
	case "metadata":
		return s.w.metadata(read.Limit)
	case "counts":
		return s.w.counts(read.Limit, s.o.Now())
	case "top":
		t, _ := topOf(r.Form.Get("query"))
		return s.w.top(t, timeOf(r.Form.Get("time")))
	case "log labels", "log numbers", "log values", "tags", "tag values":
		return s.w.other(read)
	}
	s.mu.Lock()
	if read.To.IsZero() {
		read.To = s.o.Now()
	}
	s.mu.Unlock()
	var sels []selector
	byPattern := false
	for _, m := range read.Match {
		ms, ok := matchersOf(m)
		if !ok {
			return bad
		}
		own := read.Label
		if read.Kind == "names" {
			own = metricName
		}
		byPattern = byPattern || slices.ContainsFunc(ms, func(m matcher) bool { return m.name == own && m.op == "=~" })
		sel, err := s.w.selectorOf(ms)
		if err != nil {
			return answer{status: http.StatusUnprocessableEntity, cost: costInMemory}
		}
		sels = append(sels, sel)
	}
	s.mu.Lock()
	read.Found = byPattern
	s.mu.Unlock()
	if read.Kind == "series" && len(sels) == 0 {
		return bad
	}
	if sels == nil {
		sels = []selector{{}}
	}
	switch read.Kind {
	case "names":
		return s.w.names(sels, read)
	case "labels":
		return s.w.labelNames(sels, read)
	case "values":
		return s.w.values(sels, read)
	}
	return s.w.series(sels, read)
}

// listed writes texts as the answer of a list: those that next gives, until it says that there are no more or limit are written.
func listed(limit int, next func(b []byte) ([]byte, bool)) func(*bufio.Writer) {
	return func(w *bufio.Writer) {
		_, _ = w.WriteString(`{"status":"success","data":[`)
		var b []byte
		more := false
		for n := 0; ; n++ {
			var ok bool
			if b, ok = next(b[:0]); !ok {
				break
			}
			if limit > 0 && n == limit {
				more = true
				break
			}
			if n > 0 {
				_ = w.WriteByte(',')
			}
			_ = w.WriteByte('"') // made-up texts have nothing to escape
			_, _ = w.Write(b)
			_ = w.WriteByte('"')
		}
		_ = w.WriteByte(']')
		if more {
			_, _ = w.WriteString(`,"warnings":["results truncated due to limit"]`)
		}
		_ = w.WriteByte('}')
	}
}

// through gives the numbers in b one after the other.
func through(b bits, n int) func() (int, bool) {
	i := -1
	return func() (int, bool) {
		for i++; i < n; i++ {
			if b.has(i) {
				return i, true
			}
		}
		return 0, false
	}
}

func (w *World) names(sels []selector, read *Read) answer {
	has, fit, found := newBits(w.spec.Metrics), int64(0), false
	w.runs(sels, read.From, read.To, func(r run) { has.set(int64(r.metric)); fit += r.n })
	for _, s := range sels {
		found = found || s.pattern
	}
	cost := of(fit, costName)
	if found {
		cost = costPattern
	}
	next := through(has, w.spec.Metrics)
	return answer{http.StatusOK, cost, listed(read.Limit, func(b []byte) ([]byte, bool) {
		i, ok := next()
		if !ok {
			return b, false
		}
		return w.name(b, i), true
	})}
}

func (w *World) labelNames(sels []selector, read *Read) answer {
	has, fit := newBits(w.spec.Metrics), int64(0)
	w.runs(sels, read.From, read.To, func(r run) { has.set(int64(r.metric)); fit += r.n })
	var names []string
	for _, l := range w.labels {
		if l.first == nil && fit > 0 || slices.ContainsFunc(l.metrics, func(i int32) bool { return has.has(int(i)) }) {
			names = append(names, l.Name)
		}
	}
	if fit > 0 {
		names = append(names, metricName)
	}
	return answer{http.StatusOK, of(fit, costLabelName), listed(read.Limit, inOrder(names))}
}

func inOrder(names []string) func([]byte) ([]byte, bool) {
	slices.Sort(names)
	i := -1
	return func(b []byte) ([]byte, bool) {
		if i++; i >= len(names) {
			return b, false
		}
		return append(b, names[i]...), true
	}
}

func (w *World) values(sels []selector, read *Read) answer {
	l := w.label(read.Label)
	if l == nil {
		return answer{http.StatusOK, 0, listed(0, inOrder(nil))}
	}
	has, each := newBits(l.Values), costValue
	if read.Found {
		each = costValueFound
	}
	var fit int64
	for _, s := range sels {
		// What is asked of the label itself is asked of its values, not of each series.
		var own []*cond
		s.conds = slices.DeleteFunc(slices.Clone(s.conds), func(c *cond) bool {
			if c.l == l {
				own = append(own, c)
			}
			return c.l == l
		})
		s.conds = append(s.conds, &cond{l: l, exact: -1})
		some := has
		if len(own) > 0 {
			some = newBits(l.Values)
		}
		w.runs([]selector{s}, read.From, read.To, func(r run) {
			first, _ := w.on(l, r.metric)
			valuesIn(some, r, first, l.Values)
			fit += r.n
		})
		if len(own) == 0 || of(fit, each) > ownLimit {
			continue
		}
		next := through(some, l.Values)
		for n, ok := next(); ok; n, ok = next() {
			if !slices.ContainsFunc(own, func(c *cond) bool { return !c.takes(n) }) {
				has.set(int64(n))
			}
		}
	}
	next := through(has, l.Values)
	return answer{http.StatusOK, of(fit, each), listed(read.Limit, func(b []byte) ([]byte, bool) {
		n, ok := next()
		if !ok {
			return b, false
		}
		return l.text(b, n), true
	})}
}

func (w *World) series(sels []selector, read *Read) answer {
	type one struct {
		metric int
		k      int64
	}
	var some []one
	fit := int64(0)
	w.runs(sels, read.From, read.To, func(r run) {
		fit += r.n
		for k, n := r.from, r.n; n > 0 && (read.Limit == 0 || len(some) < read.Limit); k, n = k+r.step, n-1 {
			some = append(some, one{r.metric, k})
		}
	})
	return answer{http.StatusOK, of(fit, costSeries), func(b *bufio.Writer) {
		_, _ = b.WriteString(`{"status":"success","data":[`)
		for i, x := range some {
			if i > 0 {
				_ = b.WriteByte(',')
			}
			_, _ = b.Write(w.labelsOf(x.metric, x.k))
		}
		_ = b.WriteByte(']')
		if int64(len(some)) < fit {
			_, _ = b.WriteString(`,"warnings":["results truncated due to limit"]`)
		}
		_ = b.WriteByte('}')
	}}
}

// labelsOf is series k of a metric, as JSON.
func (w *World) labelsOf(metric int, k int64) []byte {
	m := map[string]string{metricName: w.Name(metric)}
	for _, l := range w.labels {
		if first, ok := w.on(l, metric); ok {
			m[l.Name] = l.Value(int((first + k) % int64(l.Values)))
		}
	}
	b, _ := json.Marshal(m) // texts alone
	return b
}

// metadata tells the type of 19 families in 20 and has a help for one in four.
func (w *World) metadata(limit int) answer {
	return answer{http.StatusOK, costMetadata, func(b *bufio.Writer) {
		_, _ = b.WriteString(`{"status":"success","data":{`)
		n := 0
		for i := 0; i < w.spec.Metrics && n < limit; i++ {
			f, end := famOf(i)
			if f%20 == 19 || end == "_seconds_count" || end == "_seconds_sum" {
				continue
			}
			name, kind, help := w.Name(i), "gauge", ""
			switch {
			case end == "_seconds_bucket":
				name, kind = string(w.family(nil, f))+"_seconds", "histogram"
			case strings.HasSuffix(end, "_total"):
				kind = "counter"
			}
			if f%4 == 0 {
				help = "Made up, number " + strconv.Itoa(f)
			}
			if n++; n > 1 {
				_ = b.WriteByte(',')
			}
			_, _ = fmt.Fprintf(b, `%q:[{"type":%q,"help":%q,"unit":""}]`, name, kind, help)
		}
		_, _ = b.WriteString(`}}`)
	}}
}

// counts are the metrics with most series now.
func (w *World) counts(limit int, now time.Time) answer {
	if limit < 1 || limit > 10_000 {
		return answer{status: http.StatusBadRequest}
	}
	all := w.first[len(w.first)-1]
	for i := range w.spec.Lives {
		if !w.lives(i, now, now) {
			all -= w.SeriesOf(i)
		}
	}
	some := slices.DeleteFunc(slices.Clone(w.largest), func(i int) bool { return !w.lives(i, now, now) })
	some = some[:min(limit, len(some))]
	return answer{http.StatusOK, costInMemory, func(b *bufio.Writer) {
		_, _ = fmt.Fprintf(b, `{"status":"success","data":{"headStats":{"numSeries":%d},"seriesCountByMetricName":[`, all)
		for n, i := range some {
			if n > 0 {
				_ = b.WriteByte(',')
			}
			_, _ = fmt.Fprintf(b, `{"name":%q,"value":%d}`, w.Name(i), w.SeriesOf(i))
		}
		_, _ = b.WriteString(`]}}`)
	}}
}

// top answers such a query. The value of series k of a metric is k+1.
func (w *World) top(t topQuery, at time.Time) answer {
	sel, err := w.selectorOf(t.matchers)
	if err != nil {
		return answer{status: http.StatusUnprocessableEntity, cost: costInMemory}
	}
	type row struct {
		labels string
		v      int64
	}
	var rows []row
	best := func() {
		slices.SortStableFunc(rows, func(a, b row) int { return cmp.Compare(b.v, a.v) })
		rows = rows[:min(t.k, len(rows))]
	}
	l, fit, without := w.label(t.by), int64(0), int64(0)
	var counts []int64
	if l != nil {
		counts = make([]int64, l.Values)
	}
	w.runs([]selector{sel}, at, at, func(r run) {
		fit += r.n
		first, on := int64(0), false
		if l != nil {
			first, on = w.on(l, r.metric)
		}
		for n := r.n - 1; n >= 0; n-- {
			k := r.from + n*r.step
			switch {
			case on:
				counts[(first+k)%int64(l.Values)]++
			case t.by != "":
				without++
			case n >= r.n-int64(t.k):
				rows = append(rows, row{string(w.labelsOf(r.metric, k)), k + 1})
			}
		}
		if t.by == "" {
			best()
		}
	})
	if without > 0 {
		rows = append(rows, row{"{}", without})
	}
	least := int64(0)
	for n, c := range counts {
		if c > least {
			rows = append(rows, row{fmt.Sprintf(`{%q:%q}`, l.Name, l.Value(n)), c})
			if len(rows) > 2*t.k+1000 {
				best()
				least = rows[len(rows)-1].v // as many are there that have more, or come first
			}
		}
	}
	best()
	return answer{http.StatusOK, of(fit, costTop), func(b *bufio.Writer) {
		_, _ = b.WriteString(`{"status":"success","data":{"resultType":"vector","result":[`)
		for i, r := range rows {
			if i > 0 {
				_ = b.WriteByte(',')
			}
			_, _ = fmt.Fprintf(b, `{"metric":%s,"value":[%d,"%d"]}`, r.labels, at.Unix(), r.v)
		}
		_, _ = b.WriteString(`]}}`)
	}}
}

// The sources of logs and traces know these bounds of their own.
const (
	mostLogValues = 100_000
	mostTagValues = 1000
	newestOfQuery = 50 // a read under a query goes through the newest steps only, and doesn't say so
)

var errNoLabel = errors.New("no such label")

// other answers for logs and traces, whose lists don't grow with the metrics.
func (w *World) other(read *Read) answer {
	named := func(ls []Label) (Label, error) {
		for _, l := range ls {
			if l.Name == read.Label {
				return l, nil
			}
		}
		return Label{}, errNoLabel
	}
	first := func(l Label, n int) func([]byte) ([]byte, bool) {
		i := -1
		return func(b []byte) ([]byte, bool) {
			if i++; i >= n {
				return b, false
			}
			return l.text(b, i), true
		}
	}
	var names []string
	switch read.Kind {
	case "log labels":
		for _, l := range w.spec.Logs {
			names = append(names, l.Name)
		}
		return answer{http.StatusOK, costLogLabels, listed(mostLogValues, inOrder(names))}
	case "log numbers":
		return answer{http.StatusOK, costLogNumbers, func(b *bufio.Writer) {
			type number struct {
				Label       string `json:"label"`
				Cardinality int    `json:"cardinality"`
			}
			out := []number{}
			for _, l := range w.spec.Logs {
				if !l.Alike {
					out = append(out, number{l.Name, l.Values})
				}
			}
			_ = json.NewEncoder(b).Encode(map[string]any{"detectedLabels": out})
		}}
	case "log values":
		l, err := named(w.spec.Logs)
		if err != nil {
			return answer{http.StatusOK, costLogLabels, listed(0, inOrder(nil))}
		}
		return answer{http.StatusOK, costLogLabels, listed(mostLogValues, first(l, l.Values))}
	case "tags":
		return answer{http.StatusOK, costTags, func(b *bufio.Writer) {
			of := map[string][]string{}
			for _, l := range w.spec.Traces {
				scope, key, _ := strings.Cut(l.Name, ".")
				of[scope] = append(of[scope], key)
			}
			_ = json.NewEncoder(b).Encode(map[string]any{"truncated": false, "scopes": []map[string]any{
				{"name": "resource", "tags": of["resource"]}, {"name": "span", "tags": of["span"]}}})
		}}
	}
	l, err := named(w.spec.Traces)
	if err != nil {
		l.Values = 0
	}
	n, cost := min(l.Values, mostTagValues), costTagValues
	if len(read.Match) > 0 && strings.Trim(read.Match[0], "{ }") != "" {
		n, cost = min(l.Values, newestOfQuery), costTagsOfQuery
	}
	return answer{http.StatusOK, cost, func(b *bufio.Writer) {
		out := []map[string]string{}
		for i := range n {
			out = append(out, map[string]string{"type": "string", "value": l.Value(i)})
		}
		_ = json.NewEncoder(b).Encode(map[string]any{"tagValues": out, "truncated": n == mostTagValues && l.Values > n})
	}}
}
