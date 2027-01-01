package listgen

import (
	"bytes"
	"errors"
	"slices"
	"strings"
	"time"
)

// What the source refuses of a selector with a pattern of names (its PROMQL_MAX_METRIC_FANOUT and PROMQL_MAX_CACHE_SCAN).
const (
	mostNames   = 1000
	mostEntries = 200_000
)

var errTooBroad = errors.New("query too broad: narrow the matcher of the name")

// selector is a selector, read. A metric fits if its name does; then its series fit that fit every condition.
type selector struct {
	never   bool
	metrics []int // those that the name leaves; nil: all
	pattern bool  // of the name
	conds   []*cond
}

// cond is a condition on a label. Of a label with few values it is worked out once for each.
type cond struct {
	l     *labelData
	exact int              // the one number that fits, or -1
	none  bool             // a series without the label fits
	fits  func(n int) bool // nil: every value
}

func (c *cond) takes(n int) bool {
	if c.exact >= 0 {
		return c.exact == n
	}
	return c.fits == nil || c.fits(n)
}

// selectorOf reads the matchers. With too many names it says so, as the source does.
func (w *World) selectorOf(ms []matcher) (selector, error) {
	var s selector
	for _, m := range ms {
		if m.name == metricName {
			continue
		}
		l := w.label(m.name)
		if l == nil {
			s.never = s.never || !m.matches("")
			continue
		}
		c := &cond{l: l, exact: -1, none: m.matches("")}
		switch {
		case m.op == "!=" && m.value == "":
		case m.op != "=" || m.value == "":
			c.fits = fitting(m, &l.Label)
		default:
			if c.exact = l.number(m.value); c.exact < 0 {
				s.never = true
			}
		}
		s.conds = append(s.conds, c)
	}
	for _, m := range ms {
		switch {
		case m.name != metricName:
		case m.op == "=":
			if i := w.metric(m.value); i < 0 {
				s.never = true
			} else {
				s.keep([]int{i})
			}
		case m.op == "!=" && m.value == "":
		default:
			s.pattern = true
		}
	}
	if !s.pattern {
		return s, nil
	}
	fits := func(i int) bool {
		name := w.Name(i)
		return !slices.ContainsFunc(ms, func(m matcher) bool { return m.name == metricName && !m.matches(name) })
	}
	if s.metrics != nil {
		s.metrics = slices.DeleteFunc(s.metrics, func(i int) bool { return !fits(i) })
		return s, nil
	}
	s.metrics = []int{}
	entries := int64(w.spec.Metrics)
	if entries > mostEntries {
		return s, errTooBroad
	}
	for i := range w.spec.Metrics {
		if fits(i) {
			s.metrics = append(s.metrics, i)
			entries += w.SeriesOf(i)
		}
	}
	if len(s.metrics) > mostNames || entries > mostEntries {
		return s, errTooBroad
	}
	return s, nil
}

func (s *selector) keep(metrics []int) {
	if s.metrics == nil {
		s.metrics = metrics
		return
	}
	s.metrics = slices.DeleteFunc(slices.Clone(s.metrics), func(i int) bool { return !slices.Contains(metrics, i) })
}

// plainPart is the text that a pattern of a part looks for, and whether it has to begin with it: `(?i).*text.*` and `(?i)text.*`, as
// our server writes them. Going through a million values with them has to be quick.
func plainPart(pattern string) (part string, begins, ok bool) {
	rest, ok := strings.CutPrefix(pattern, "(?i)")
	if !ok {
		return "", false, false
	}
	rest, inside := strings.CutPrefix(rest, ".*")
	rest, ok = strings.CutSuffix(rest, ".*")
	var b strings.Builder
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		switch {
		case c == '\\' && i+1 < len(rest):
			i++
			c = rest[i]
			ok = ok && !isLetter(c)
		case strings.IndexByte(`.+*?()|[]{}^$\`, c) >= 0 || c >= 0x80:
			ok = false
		}
		b.WriteByte(c)
	}
	return strings.ToLower(b.String()), !inside, ok
}

func isLetter(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z'
}

// fitting tells of each value whether it fits. Made-up values are lower case but for +Inf.
func fitting(m matcher, l *Label) func(int) bool {
	var b []byte
	if part, begins, ok := plainPart(m.value); ok && m.op == "=~" {
		find := []byte(part)
		return func(n int) bool {
			b = bytes.ToLower(l.text(b[:0], n))
			if begins {
				return bytes.HasPrefix(b, find)
			}
			return bytes.Contains(b, find)
		}
	}
	known := map[int]bool{}
	return func(n int) bool {
		yes, ok := known[n]
		if !ok {
			yes = m.matches(l.Value(n))
			known[n] = yes
		}
		return yes
	}
}

// run is some series of a metric that fit: each step-th from from on, n of them.
type run struct {
	metric        int
	from, step, n int64
}

// runs gives the series that fit one of the selectors and live in the window, each once, the metrics of a selector in order.
func (w *World) runs(sels []selector, from, to time.Time, give func(run)) {
	whole, single := map[int]bool{}, map[[2]int64]bool{}
	out := give
	if len(sels) > 1 {
		out = func(r run) {
			switch {
			case whole[r.metric]:
			case r.step == 1 && r.n == w.SeriesOf(r.metric) && len(single) == 0:
				whole[r.metric] = true
				give(r)
			default:
				for k := r.from; r.n > 0; k, r.n = k+r.step, r.n-1 {
					if at := [2]int64{int64(r.metric), k}; !single[at] {
						single[at] = true
						give(run{r.metric, k, 1, 1})
					}
				}
			}
		}
	}
	for _, s := range sels {
		w.runsOf(s, from, to, out)
	}
}

func (w *World) runsOf(s selector, from, to time.Time, give func(run)) {
	if s.never {
		return
	}
	on := make([]int64, len(s.conds)) // the number of the metric's first series in each condition's label; -1: it hasn't got it
	try := func(i int) {
		if !w.lives(i, from, to) {
			return
		}
		r, tested := run{i, 0, 1, w.SeriesOf(i)}, false
		for k, c := range s.conds {
			first, ok := w.on(c.l, i)
			if !ok {
				if !c.none {
					return
				}
				on[k] = -1
				continue
			}
			on[k] = first
			if c.exact >= 0 && r.step == 1 { // each Values-th
				of := int64(c.l.Values)
				r.from = (int64(c.exact) - first%of + of) % of
				if r.from >= r.n {
					return
				}
				r.n, r.step = (r.n-r.from+of-1)/of, of
				on[k] = -1
				continue
			}
			if c.exact < 0 && c.fits == nil {
				on[k] = -1
				continue
			}
			tested = true
		}
		if !tested {
			give(r)
			return
		}
		for k, n := r.from, r.n; n > 0; k, n = k+r.step, n-1 {
			ok := true
			for x, c := range s.conds {
				if on[x] >= 0 {
					ok = ok && c.takes(int((on[x]+k)%int64(c.l.Values)))
				}
			}
			if ok {
				give(run{i, k, 1, 1})
			}
		}
	}
	// Through the shortest list that has them all.
	var shortest *labelData
	for _, c := range s.conds {
		if !c.none && c.l.first != nil && (shortest == nil || len(c.l.metrics) < len(shortest.metrics)) {
			shortest = c.l
		}
	}
	switch {
	case s.metrics != nil:
		for _, i := range s.metrics {
			try(i)
		}
	case shortest != nil:
		for _, i := range shortest.metrics {
			try(int(i))
		}
	default:
		for i := range w.spec.Metrics {
			try(i)
		}
	}
}

// bits are numbers, each there or not.
type bits []uint64

func newBits(n int) bits      { return make(bits, (n+63)/64) }
func (b bits) set(n int64)    { b[n/64] |= 1 << (n % 64) }
func (b bits) has(n int) bool { return b[n/64]&(1<<(n%64)) != 0 }
func (b bits) setRange(a, z int64) { // from a until before z
	for ; a < z && a%64 != 0; a++ {
		b.set(a)
	}
	for ; a+64 <= z; a += 64 {
		b[a/64] = ^uint64(0)
	}
	for ; a < z; a++ {
		b.set(a)
	}
}

// valuesIn adds the values that a run has of a label, of which the metric's first series has number first.
func valuesIn(into bits, r run, first int64, values int) {
	of := int64(values)
	if r.step == 1 {
		if r.n >= of {
			into.setRange(0, of)
			return
		}
		a := (first + r.from) % of
		z := min(a+r.n, of)
		into.setRange(a, z)
		into.setRange(0, a+r.n-z)
		return
	}
	for k, n := r.from, r.n; n > 0; k, n = k+r.step, n-1 {
		into.set((first + k) % of)
	}
}
