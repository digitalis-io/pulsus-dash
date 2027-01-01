// Package listgen makes up sources of any size for the lists of the query pages: what metrics, labels and
// values there are is worked out by a rule, so that one of 100 million series needs no more memory than its metrics.
// Each read takes the time that it was measured or reckoned to take at a source of that size (cost.go), and the
// limits that refuse a read or cut its answer are the source's, so that what would fail at such a source fails here.
// All names and values are invented.
package listgen

import (
	"fmt"
	"slices"
	"strconv"
	"sync"
	"time"
)

// Spec says what a source has.
type Spec struct {
	Metrics int
	Series  int64 // of all metrics together, about
	Largest int64 // of one metric in the middle of the names; 0: none stands out
	// Least is how many series the smallest metric has. Below 21 half of the metrics have at most 20.
	Least  int
	Labels []Label
	// Lives are the metrics, by their place among the names, that aren't there all the time.
	Lives map[int]Life
	// Logs and Traces are the labels of log streams and the attributes of steps.
	Logs, Traces []Label
}

// Life is when a metric has series: from From until before To; a zero time is no bound.
type Life struct{ From, To time.Time }

// Label is a label of series. Its values stand in the order of their numbers.
type Label struct {
	Name   string
	Values int
	// Series is how many series have it: those of Metrics metrics that are spread evenly over the names, and, where that isn't enough,
	// of large ones too. 0 is all there are.
	Series  int64
	Metrics int
	Buckets bool // only the buckets of histograms have it
	// Text writes the value of a number behind b. nil: a prefix and the number, with the zeros that keep the order.
	Text func(b []byte, n int) []byte
	// Alike: its values are all numbers or ids, which a source of logs leaves out of its labels with numbers.
	Alike bool
}

func (l *Label) text(b []byte, n int) []byte {
	if l.Text != nil {
		return l.Text(b, n)
	}
	return padded(append(append(b, l.Name...), '-'), n, len(strconv.Itoa(l.Values-1)))
}

// Value is the text of value n.
func (l *Label) Value(n int) string { return string(l.text(nil, n)) }

// number is the value with this text, or -1.
func (l *Label) number(text string) int {
	n, found := sortFind(l.Values, func(b []byte, i int) []byte { return l.text(b, i) }, text)
	if !found {
		return -1
	}
	return n
}

// sortFind looks for text among n texts in order.
func sortFind(n int, at func(b []byte, i int) []byte, text string) (int, bool) {
	var b []byte
	lo, hi := 0, n
	for lo < hi {
		mid := (lo + hi) / 2
		if b = at(b[:0], mid); string(b) < text {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	return lo, lo < n && string(at(b[:0], lo)) == text
}

func padded(b []byte, n, width int) []byte {
	var d [20]byte
	i := len(d)
	for ; n > 0 || len(d)-i < width; n /= 10 {
		i--
		d[i] = byte('0' + n%10)
	}
	return append(b, d[i:]...)
}

func oneOf(texts ...string) func([]byte, int) []byte {
	return func(b []byte, n int) []byte { return append(b, texts[n]...) }
}

// syllables are made-up names of three syllables, a million of them: "joh" is in a thousand, "johana" is one.
func syllables(b []byte, n int) []byte {
	const consonants, vowels = "bcdfghjklmnprstvwxyz", "aeiou"
	for _, s := range [3]int{n / 10_000, n / 100 % 100, n % 100} {
		b = append(b, consonants[s/5], vowels[s%5])
	}
	return b
}

// World is a source's metrics and labels. It isn't changed once made.
type World struct {
	spec   Spec
	labels []*labelData // by name
	// first[i] is how many series the metrics before i have; the last entry is the number of all.
	first    []int64
	families int
	largest  []int // at least the 10,000 with most series of those that live at any time
}

// labelData is a label with the metrics that have it. Its series are numbered through them, and series n has value n mod Values.
type labelData struct {
	Label
	metrics []int32 // in order; nil: all
	first   []int64 // how many of its series those before have
}

var (
	areas  = []string{"audit", "billing", "cache", "catalogue", "checkout", "delivery", "gateway", "identity", "inventory", "ledger", "mail", "orders", "payments", "pricing", "queue", "search", "session", "stock", "storage", "warehouse"}
	things = []string{"batch", "connection", "disk", "error", "event", "handler", "job", "lock", "memory", "message", "pool", "query", "reply", "request", "retry", "session", "task", "thread", "timeout", "worker"}
	// ends are the metrics of eight families in a row.
	ends = []string{"_seconds_bucket", "_seconds_count", "_seconds_sum", "_total", "_bytes", "_bytes_total", "_ratio", "_errors_total", "_current", "_seconds_total"}
)

// famOf is the family of metric i and its ending.
func famOf(i int) (family int, end string) {
	block, k := i/len(ends)*8, i%len(ends)
	return block + max(0, k-2), ends[k]
}

// name writes the name of metric i: an area, a thing, the number of its family and an ending.
func (w *World) name(b []byte, i int) []byte {
	f, end := famOf(i)
	return append(w.family(b, f), end...)
}

func (w *World) family(b []byte, f int) []byte {
	kind := f * len(areas) * len(things) / w.families
	b = append(append(b, areas[kind/len(things)]...), '_')
	b = append(append(b, things[kind%len(things)]...), '_')
	return padded(b, f, len(strconv.Itoa(w.families-1)))
}

// Name is the name of metric i; they are in order.
func (w *World) Name(i int) string { return string(w.name(nil, i)) }

// Metrics is how many there are, with those that don't live now.
func (w *World) Metrics() int { return w.spec.Metrics }

// SeriesOf is how many series metric i has.
func (w *World) SeriesOf(i int) int64 { return w.first[i+1] - w.first[i] }

// Label is the label with this name; nil: there is none.
func (w *World) Label(name string) *Label {
	if l := w.label(name); l != nil {
		return &l.Label
	}
	return nil
}

func (w *World) label(name string) *labelData {
	i, ok := slices.BinarySearchFunc(w.labels, name, func(l *labelData, n string) int {
		if l.Name < n {
			return -1
		} else if l.Name > n {
			return 1
		}
		return 0
	})
	if !ok {
		return nil
	}
	return w.labels[i]
}

// metric is the metric with this name, or -1.
func (w *World) metric(name string) int {
	i, found := sortFind(w.spec.Metrics, w.name, name)
	if !found {
		return -1
	}
	return i
}

func mixed(i int) int { return int(uint32(i) * 2654435761 >> 8) } //nolint:gosec // only spreads

// large reports whether metric i is one of the hundredth with most series.
func large(i int) bool { return mixed(i)%100 == 0 }

// New makes the world of a spec.
func New(spec Spec) *World {
	w := &World{spec: spec, first: make([]int64, spec.Metrics+1), families: (spec.Metrics + len(ends) - 1) / len(ends) * 8}
	size := func(i int) int64 {
		switch h := mixed(i); {
		case spec.Least > 20:
			return int64(spec.Least + h/100%1000)
		case h%100 < 50:
			return int64(max(spec.Least, 1) + h/100%(21-max(spec.Least, 1)))
		default:
			return int64(21 + h/100%80)
		}
	}
	middle, many, rest := spec.Metrics/2, int64(0), spec.Series
	for i := range spec.Metrics {
		switch {
		case i == middle && spec.Largest > 0:
			rest -= spec.Largest
		case large(i):
			many++
		default:
			rest -= size(i)
		}
	}
	for i := range spec.Metrics {
		n := size(i)
		if i == middle && spec.Largest > 0 {
			n = spec.Largest
		} else if large(i) {
			n = max(n, rest/many)
		}
		w.first[i+1] = w.first[i] + n
	}
	keys := make([]int64, spec.Metrics) // by size, then by name
	for i := range keys {
		keys[i] = w.SeriesOf(i)<<32 | int64(spec.Metrics-i)
	}
	slices.Sort(keys)
	for n := range min(len(keys), 10_000+len(spec.Lives)) {
		w.largest = append(w.largest, spec.Metrics-int(keys[len(keys)-1-n]&(1<<32-1)))
	}
	for _, l := range spec.Labels {
		w.labels = append(w.labels, w.spread(l))
	}
	slices.SortFunc(w.labels, func(a, b *labelData) int {
		if a.Name < b.Name {
			return -1
		}
		return 1
	})
	return w
}

// spread chooses the metrics that have a label.
func (w *World) spread(l Label) *labelData {
	d := &labelData{Label: l}
	if l.Series == 0 && !l.Buckets {
		return d
	}
	has := make([]bool, w.spec.Metrics)
	left := l.Series
	if l.Buckets {
		for i := range has {
			has[i] = i%len(ends) == 0
		}
	} else {
		add := func(i int) {
			if n := w.SeriesOf(i); !has[i] && n <= left && n != w.spec.Largest {
				has[i], left = true, left-n
			}
		}
		n := min(max(l.Metrics, 1), w.spec.Metrics)
		shift := mixed(len(l.Name)*31+int(l.Name[0])) % max(1, w.spec.Metrics/n)
		for k := range n {
			add(min(k*w.spec.Metrics/n+shift, w.spec.Metrics-1))
		}
		for i := 0; i < len(has) && left > 0; i++ {
			if large(i) {
				add(i)
			}
		}
	}
	d.first = []int64{0}
	for i, yes := range has {
		if yes {
			d.metrics = append(d.metrics, int32(i)) //nolint:gosec // fewer than 2^31 metrics
			d.first = append(d.first, d.first[len(d.first)-1]+w.SeriesOf(i))
		}
	}
	d.Values = max(1, min(d.Values, int(w.seriesWith(d)))) // each is there
	return d
}

// on is the number that the first series of metric i has among those with the label; false: the metric hasn't got it.
func (w *World) on(l *labelData, i int) (int64, bool) {
	if l.first == nil {
		return w.first[i], true
	}
	k, ok := slices.BinarySearch(l.metrics, int32(i)) //nolint:gosec // fewer than 2^31 metrics
	if !ok {
		return 0, false
	}
	return l.first[k], true
}

// seriesWith is how many series have the label.
func (w *World) seriesWith(l *labelData) int64 {
	if l.first == nil {
		return w.first[len(w.first)-1]
	}
	return l.first[len(l.first)-1]
}

// lives reports whether metric i has samples in an hour that the window touches. A zero end is all the time.
func (w *World) lives(i int, from, to time.Time) bool {
	l, ok := w.spec.Lives[i]
	if !ok {
		return true
	}
	from, to = from.Truncate(time.Hour), to.Truncate(time.Hour).Add(time.Hour)
	return (l.From.IsZero() || l.From.Before(to)) && (l.To.IsZero() || l.To.After(from))
}

var le = oneOf("+Inf", "0.005", "0.01", "0.025", "0.05", "0.1", "0.25", "0.5", "1", "10", "2.5", "5")

// others are n more labels, from common ones with few values to rare ones.
func others(n, metrics, most int, series int64) []Label {
	out := make([]Label, n)
	for i := range out {
		name := fmt.Sprintf("%s_%s", things[i%len(things)], areas[i/len(things)%len(areas)])
		if i >= len(things)*len(areas) {
			name += "_id"
		}
		out[i] = Label{Name: name, Values: 1 + mixed(i)%(1+most*i/n), Metrics: max(1, metrics/(3+i)), Series: max(1000, series/int64(3+i))}
	}
	return out
}

// The logs and traces are the same at every size: a label of each kind.
var (
	someLogs = []Label{{Name: "app", Values: 40}, {Name: "level", Values: 5, Text: oneOf("debug", "error", "fatal", "info", "warn")},
		{Name: "just_many", Values: 1000}, {Name: "over_many", Values: 1001}, {Name: "pod", Values: 10_000_000},
		{Name: "trace", Values: 400, Alike: true, Text: func(b []byte, n int) []byte { return padded(b, n, 6) }}}
	someTraces = []Label{{Name: "resource.service.name", Values: 40}, {Name: "span.just_many", Values: 1000}, {Name: "span.over_many", Values: 1001},
		{Name: "span.order", Values: 10_000_000}}
)

// The worlds of the tests, each made once.
var (
	// Small is as large as the source that the costs were measured on.
	Small = sync.OnceValue(func() *World { return New(smallSpec()) })
	// Large has a million metrics and 100 million series.
	Large = sync.OnceValue(func() *World {
		return New(Spec{Metrics: 1_000_000, Series: 100_000_000, Largest: 5_000_000, Labels: append(others(196, 200_000, 2000, 2_000_000),
			Label{Name: "env", Values: 3, Series: 5_000_000, Metrics: 8000, Text: oneOf("a", "b", "c")},
			Label{Name: "user", Values: 1_000_000, Series: 4_000_000, Metrics: 8000, Text: syllables},
			Label{Name: "pod", Values: 10_000_000}, Label{Name: "le", Values: 12, Buckets: true, Text: le}), Logs: someLogs, Traces: someTraces})
	})
	// Skewed has no small metric.
	Skewed = sync.OnceValue(func() *World {
		return New(Spec{Metrics: 20_000, Series: 50_000_000, Least: 501, Labels: append(others(198, 10_000, 2000, 2_000_000),
			Label{Name: "pod", Values: 1_000_000}, Label{Name: "le", Values: 12, Buckets: true, Text: le}), Logs: someLogs, Traces: someTraces})
	})
)

func smallSpec() Spec {
	return Spec{Metrics: 7000, Series: 430_000, Labels: append(others(554, 3000, 2900, 150_000),
		Label{Name: "env", Values: 3, Series: 200_000, Metrics: 3000, Text: oneOf("a", "b", "c")},
		Label{Name: "instance", Values: 3000}, Label{Name: "le", Values: 12, Buckets: true, Text: le}), Logs: someLogs, Traces: someTraces}
}

// SmallWith is Small with metrics, by their place among the names, that don't live for ever.
func SmallWith(lives map[int]Life) *World {
	spec := smallSpec()
	spec.Lives = lives
	return New(spec)
}
