package gateway

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"math"
	"slices"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// The list of labels (T07-041), and what it shares with that of values (listvalues.go). Where the source can't give it whole, it has the
// labels of a sample of metrics and those of shared boards.

const (
	beyondHead     = headValues + 1 // values, and more: they aren't listed
	sampleMost     = 20_000         // series of a sample
	sampleLargest  = 50_000         // of a metric that may be in one
	guessedFrom    = 200            // values in the sample, on half as many series at least, make a label one with very many
	listRowKept    = 120            // bytes, beside its texts
	listedExamples = listPage
)

// listRow is a label or a value.
type listRow struct {
	name    string
	label   string // of a value that was looked for in all of them
	uses    int64
	n       int64 // by which it is put in order: metrics of the sample, or series. -1: not known
	checked bool
	count   *api.ListCount // of a label its values
	many    bool
}

// rowList is such a list, or what there is of one.
type rowList struct {
	rows    []listRow // in the order of listPlace
	whole   bool
	why     api.ListReason
	again   time.Time
	window  stretch
	at      time.Time
	least   int64 // not whole: there are so many at least
	minFind api.ListNamesResponseMinFind
	sampled int // metrics, where the entries are of the sample
	counted api.ListValuesResponseCounted
	miss    []api.ListMissing
	next    *string // of a list that was made for one page
	name    string
	parts
}

func (q *listAsk) place(x listRow) listPlace {
	p := listPlace{Uses: x.uses, Series: x.n, Name: x.name}
	if q.find != "" {
		p.Inside = insideOf(x.name, q.find)
	}
	return p
}

// ordered puts the rows in order, gives the list its name, and keeps it if it has more than a page.
func (q *listAsk) ordered(l *rowList) *rowList {
	slices.SortFunc(l.rows, func(a, b listRow) int { return q.place(a).compare(q.place(b)) })
	if len(l.rows) <= q.limit {
		return l
	}
	size, h := 0, sha256.New()
	for i := range l.rows {
		x := &l.rows[i]
		_, _ = fmt.Fprintln(h, x.name, x.uses, x.n, x.checked)
		size += listRowKept + len(x.name)
	}
	l.name = base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:12])
	q.p.lists.built.put(q.rc.Tenant.Binding.ID, q.rowsKey(l.name), found{v: l, size: size})
	return l
}

func (q *listAsk) rowsKey(name string) string {
	return q.key("rows", q.label, q.metric, q.find, q.m.Key(), strconv.FormatBool(q.uses), name)
}

// sameList is the list that the page before was of; nil: it isn't kept here, or this is the first page.
func (q *listAsk) sameList() *rowList {
	if q.after == nil {
		return nil
	}
	v, _, ok := q.p.lists.built.get(q.rowsKey(q.after.List), promStartOldest)
	if !ok {
		return nil
	}
	return v.(*rowList)
}

// fits is which names were asked for: certain ones, or those with a text, in any case.
func (q *listAsk) fits() func(string) bool {
	switch {
	case q.only != nil:
		return func(s string) bool { return slices.Contains(q.only, s) }
	case q.find != "":
		return containing(q.find).MatchString
	}
	return func(string) bool { return true }
}

// whole reports whether everything is listed that there is.
func (l *textList) whole() bool { return !l.cut && l.distinct == len(l.texts) }

// tooMany reports whether there are more than are read, and the source didn't say that it left something out itself.
func (l *textList) tooMany() bool { return l.cut && !l.partial }

func (q *listAsk) labels(ctx context.Context) (*rowList, error) {
	if l := q.sameList(); l != nil {
		return l, nil
	}
	var l *rowList
	var err error
	switch {
	case q.metric != "":
		l, err = q.ofMetric(ctx)
	case q.only != nil:
		l, err = q.numbers(ctx)
	default:
		l, err = q.allLabels(ctx)
	}
	if err != nil {
		return nil, err
	}
	return q.ordered(l), nil
}

// allLabels is the list, as far as it is known, with the text that is looked for.
func (q *listAsk) allLabels(ctx context.Context) (*rowList, error) {
	l := &rowList{window: q.window, minFind: 1}
	var names *textList
	var late error
	var sample *listSample
	var uses *boardUses
	key := q.key("labels", q.m.Key())
	within := time.Duration(0)
	if !q.narrow {
		within = q.p.lists.longest
	}
	l.miss = q.beside(ctx, func(ctx context.Context) {
		var v any
		if v, l.at, late = q.current(ctx, key, listWay{long: !q.narrow}, func(ctx context.Context) (found, error) { return q.readLabelNames(ctx, within) }); late == nil {
			names = v.(*textList)
		}
	}, []listPart{
		{api.ListMissingUses, func(ctx context.Context) (err error) { uses, err = q.boardUses(ctx); return err }},
		{api.ListMissingSeries, func(ctx context.Context) (err error) { sample, err = q.sample(ctx); return err }},
	})
	if late != nil {
		if err := q.instead(l, late); err != nil {
			return nil, err
		}
		old := q.before()
		if v, at, ok := q.p.kept.get(old.key("labels", q.m.Key()), promStartOldest); ok { // the hour before stands in
			names, l.at, l.window = v.(*textList), at, old.window
		}
	}
	l.whole = late == nil && names.whole()
	having := map[string]int{}
	if sample != nil {
		var err error
		if having, err = sample.labels(ctx, q); err != nil {
			return nil, err
		}
	}
	fits, seen := q.fits(), map[string]bool{}
	add := func(name string, checked bool) {
		if seen[name] || !fits(name) {
			return
		}
		seen[name] = true
		x := listRow{name: name, n: int64(having[name]), checked: checked}
		if uses != nil {
			x.uses = uses.labels[name]
		}
		l.rows = append(l.rows, x)
	}
	if names != nil {
		l.add(names.apart())
		for _, n := range names.texts {
			add(n, true)
		}
	} else if sample != nil {
		l.sampled, l.at = sample.metrics, sample.at
	}
	if !l.whole {
		for n := range having {
			add(n, true)
		}
		if uses != nil {
			for n := range uses.labels {
				if pulsusdb.CheckReserved("", n) == nil && !q.p.kept.has(q.absentValue(n, ""), promListAge) {
					add(n, false)
				}
			}
		}
	}
	return l, nil
}

// instead says in l why it isn't the list that was asked for; an error that isn't about that is given back.
func (q *listAsk) instead(l *rowList, late error) error {
	why, again, ok := q.whyNot(late)
	if !ok {
		return late
	}
	l.why, l.again = why, again
	return nil
}

// boardUses is what shared boards use, for who may see that; else nil.
func (q *listAsk) boardUses(ctx context.Context) (*boardUses, error) {
	if !q.uses {
		return nil, nil
	}
	return q.promAsk.uses(ctx)
}

// listSample is the series of some metrics, from which examples are taken where a list isn't whole (T07-037).
type listSample struct {
	metrics int
	tables  map[string]*pulsusdb.SeriesTable
	many    map[string]bool // labels that have very many values, by the look of it
	at      time.Time
}

// sample reads the sample, one for every matcher, of the last day of the window. Nil: there is none, or it isn't read for who doesn't wait.
func (q *listAsk) sample(ctx context.Context) (*listSample, error) {
	none, _ := promplan.ReadMatchers(nil, nil)
	all := q.lastDay()
	all.m = none
	k := all.key("sample")
	if v, _, ok := q.p.tables.get(k, promListAge); ok || !q.wait {
		s, _ := v.(*listSample)
		return s, nil
	}
	var counts map[string]int64
	var of apart
	err := q.sparing(countsKey, func() (err error) { counts, of, err = q.seriesCounts(ctx); return err })
	if err != nil {
		return nil, err
	}
	var names []string
	if v, _, ok := q.p.kept.get(q.key("names", "", none.Key()), promStartOldest); ok {
		names = v.(*textList).texts
	}
	some := sampleOf(names, counts, len(counts) < pulsusdb.MaxMetricCounts && !of.is)
	if len(some) == 0 {
		return nil, nil
	}
	var v any
	err = q.sparing(k, func() (err error) {
		v, _, err = all.onceIn(ctx, &q.p.tables, k, promListAge, true, func(ctx context.Context) (found, error) {
			match := make([]string, len(some))
			for i, n := range some {
				match[i] = ofMetric(n)
			}
			x, err := all.readTables(ctx, match, "")
			if err != nil {
				return x, err
			}
			s := &listSample{metrics: len(some), tables: x.v.(*seriesTables).of, many: map[string]bool{}, at: q.p.kept.now()}
			s.guess()
			x.v = s
			return x, nil
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	return v.(*listSample), nil
}

// sampleSoon is sample for who has waited for something else already: they get it if it comes in time. It is read to its end, since it
// serves everybody.
func (q *listAsk) sampleSoon(ctx context.Context) (*listSample, error) {
	if until, ok := ctx.Deadline(); ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, until.Add(-q.p.a.within/10))
		defer cancel()
	}
	type result struct {
		s   *listSample
		err error
	}
	done := make(chan result, 1)
	go func() {
		var r result
		r.err = q.p.a.caught(ctx, func() (err error) {
			r.s, err = q.sample(context.WithoutCancel(ctx))
			return err
		})
		done <- r
	}()
	select {
	case r := <-done:
		return r.s, r.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// lastDay is q for at most the last day of its window.
func (q *listAsk) lastDay() *listAsk {
	return q.over(stretch{max(q.window.from, q.window.to-dayMs), q.window.to})
}

// sampleOf chooses the metrics of a sample, evenly over the names: small ones if there are enough, else larger ones, up to 20,000 series
// together. Of a metric that isn't counted it is known that it has no more series than those that are, or none if all are.
func sampleOf(names []string, counts map[string]int64, all bool) []string {
	most := map[string]int64{}
	least := int64(math.MaxInt64)
	for n, c := range counts {
		if c > 0 && pulsusdb.CheckReserved("", n) == nil {
			most[n], least = c, min(least, c)
		}
	}
	for _, n := range names {
		if _, ok := counts[n]; !ok && !all && len(counts) > 0 && pulsusdb.CheckReserved("", n) == nil {
			most[n] = least
		}
	}
	for _, limit := range []int64{sampleSeries, 500, sampleLargest} {
		var fit []string
		for n, c := range most {
			if c <= limit {
				fit = append(fit, n)
			}
		}
		if len(fit) == 0 || limit == sampleSeries && len(fit) < sampleMetrics {
			continue
		}
		slices.Sort(fit)
		for n := min(len(fit), sampleMetrics); n > 1; n = n * 3 / 4 {
			some, sum := make([]string, n), int64(0)
			for i := range some {
				some[i] = fit[i*len(fit)/n]
				sum += most[some[i]]
			}
			if sum <= sampleMost {
				return some
			}
		}
		return []string{slices.MinFunc(fit, func(a, b string) int { return cmp.Or(cmp.Compare(most[a], most[b]), cmp.Compare(a, b)) })}
	}
	return nil
}

// guess finds the labels with very many values.
func (s *listSample) guess() {
	values, series := map[string]map[string]bool{}, map[string]int{}
	for _, t := range s.tables {
		for i, l := range t.Labels {
			if values[l.Name] == nil {
				values[l.Name] = map[string]bool{}
			}
			for _, v := range l.Values[1:] {
				values[l.Name][v] = true
			}
			for _, v := range t.Column(i) {
				if v > 0 {
					series[l.Name]++
				}
			}
		}
	}
	for l, vs := range values {
		s.many[l] = len(vs) >= guessedFrom && 2*len(vs) >= series[l]
	}
}

// each goes through the tables with the series that m lets through.
func (s *listSample) each(ctx context.Context, q *listAsk, m *promplan.Matchers, f func(*pulsusdb.SeriesTable, *chosen)) error {
	for _, t := range s.tables {
		c, err := q.p.choose(ctx, t, m)
		if err != nil {
			return err
		}
		if c.n > 0 {
			f(t, c)
		}
	}
	return nil
}

// labels is how many metrics of the sample have each label, on series that fit the matchers.
func (s *listSample) labels(ctx context.Context, q *listAsk) (map[string]int, error) {
	out := map[string]int{}
	err := s.each(ctx, q, q.m, func(t *pulsusdb.SeriesTable, c *chosen) {
		has := make([]bool, len(t.Labels))
		for i, state := range c.state {
			if state == 0 {
				t.Each(i, func(label, _ int) { has[label] = true })
			}
		}
		for i, yes := range has {
			if yes && len(t.Labels[i].Name) <= promplan.MaxLabelBytes {
				out[t.Labels[i].Name]++
			}
		}
	})
	return out, err
}

// values is how many series of the sample have each value of a label, of those that fit the other matchers.
func (s *listSample) values(ctx context.Context, q *listAsk) (map[string]int, error) {
	out := map[string]int{}
	err := s.each(ctx, q, q.m.Without(q.label), func(t *pulsusdb.SeriesTable, c *chosen) {
		label := t.Find(q.label)
		if label < 0 {
			return
		}
		for i, v := range t.Column(label) {
			if x := t.Labels[label].Values[v]; v > 0 && c.state[i] == 0 && len(x) <= promplan.MaxLabelBytes {
				out[x]++
			}
		}
	})
	return out, err
}

// manyKey is that of a label with very many values, for the same filters.
func (q *listAsk) manyKey(label string) string {
	return key(q.rc, "many", label, q.m.Without(label).Key())
}

func (q *listAsk) learnMany(label string) {
	q.p.lists.many.put(q.rc.Tenant.Binding.ID, q.manyKey(label), found{v: q.window})
}

// knownMany reports whether a read has shown that a label has over 1,000 values. It is so, surely, in a time that contains the one that was read,
// and taken to be so when that only moved on by up to six hours.
func (q *listAsk) knownMany(label string) (many, surely bool) {
	v, _, ok := q.p.lists.many.get(q.manyKey(label), manyAge)
	if !ok {
		return false, false
	}
	of := v.(stretch)
	surely = q.window.from <= of.from && q.window.to >= of.to
	least, most := max(0, q.window.from-of.from), min(manyAge.Milliseconds(), q.window.to-of.to)
	return least <= most, surely
}

// known is what is known of how many values a label has, without a read.
func (q *listAsk) known(label string) (count *api.ListCount, many bool) {
	if v, _, ok := q.p.kept.get(q.valuesKey(q.m.Without(label), label, ""), promStartOldest); ok {
		switch l := v.(*textList); {
		case l.tooMany():
			return countOf(beyondHead, api.ListCountIsAtLeast), true
		case l.cut:
			return countOf(int64(l.distinct), api.ListCountIsAtLeast), false
		default:
			return countOf(int64(l.distinct), api.ListCountIsExact), false
		}
	}
	many, surely := q.knownMany(label)
	if surely {
		count = countOf(beyondHead, api.ListCountIsAtLeast)
	}
	return count, many
}

// numbersKey is that of the pause after a read for a number that was slow.
func (q *listAsk) numbersKey() string { return key(q.rc, "numbers", q.m.Key()) }

// quick is a small read that has two seconds. It is another one than that of who presses a label, who waits longer, but what it finds
// is kept for both. number: after one that took over a second no other is made for a while.
func (q *listAsk) quick(ctx context.Context, key, as string, number bool, f func(ctx context.Context, within time.Duration) (found, error)) (any, time.Time, error) {
	rules := &q.p.lists
	return q.listRead(ctx, &q.p.kept, key+"\x00quick", promListAge, listWay{keptAs: as}, func(ctx context.Context) (found, error) {
		began := time.Now()
		x, err := f(ctx, rules.quick)
		if number {
			slow := err
			if err == nil && time.Since(began) > rules.brisk {
				slow = pulsusdb.NewError(pulsusdb.KindTimeout)
			}
			_ = q.learn(ctx, q.numbersKey(), slow)
		}
		return x, err
	})
}

// quickValues are the values of a label by a quick read.
func (q *listAsk) quickValues(ctx context.Context, label string, number bool) (*textList, time.Time, error) {
	m := q.m.Without(label)
	k := q.valuesKey(m, label, "")
	v, at, err := q.quick(ctx, k, k, number, func(ctx context.Context, within time.Duration) (found, error) {
		x, err := q.readValues(ctx, m, label, "", within)
		if err == nil && x.v.(*textList).tooMany() {
			q.learnMany(label)
		}
		return x, err
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

func (q *listAsk) absentValue(label, value string) string {
	return q.key("absent value", label, value, q.m.Without(label).Key())
}

// oneByOne answers q.only: what is known, and up to twelve reads one after the other, as long as they are quick. known gives the row of a name,
// nil when it isn't there, and whether that is all there is to say.
func (q *listAsk) oneByOne(ctx context.Context, known func(name string) (x *listRow, sure bool), read func(ctx context.Context, name string) error) (*rowList, error) {
	l := &rowList{window: q.window, whole: true, minFind: 1, at: q.p.a.q.now()}
	reads := 0
	var failed error
	names := slices.Clone(q.only)
	slices.Sort(names)
	for _, n := range slices.Compact(names) {
		x, sure := known(n)
		if !sure && q.wait && failed == nil && reads < maxHeads && ctx.Err() == nil && q.pause(q.numbersKey()) == nil {
			reads++
			if err := read(ctx, n); err != nil && q.instead(l, err) != nil {
				failed = err
			}
			x, sure = known(n)
		}
		l.whole = l.whole && sure
		if x != nil {
			l.rows = append(l.rows, *x)
		}
	}
	if failed != nil && ctx.Err() == nil {
		return nil, failed
	}
	if l.whole {
		l.why, l.again = "", time.Time{}
	} else if l.why == "" {
		_ = q.instead(l, cmp.Or(q.pause(q.numbersKey()), errNotRead))
	}
	return l, nil
}

// numbers is how many values the labels of q.only have.
func (q *listAsk) numbers(ctx context.Context) (*rowList, error) {
	hand := *q
	hand.wait = false
	all, err := hand.allLabels(ctx)
	if err != nil {
		return nil, err
	}
	at := map[string]*listRow{}
	for i := range all.rows {
		at[all.rows[i].name] = &all.rows[i]
	}
	l, err := q.oneByOne(ctx, func(n string) (*listRow, bool) {
		count, many := q.known(n)
		if count != nil && *count == (api.ListCount{Is: api.ListCountIsExact}) || q.p.kept.has(q.absentValue(n, ""), promListAge) {
			return nil, true
		}
		x := listRow{name: n, n: -1}
		if of := at[n]; of != nil {
			x = *of
		} else if all.whole || count == nil {
			return nil, all.whole
		}
		x.checked = x.checked || count != nil
		x.count, x.many = count, many
		return &x, count != nil || many
	}, func(ctx context.Context, n string) error {
		v, _, err := q.quickValues(ctx, n, true)
		if err == nil && v.distinct == 0 && !v.cut {
			q.p.kept.put(q.rc.Tenant.Binding.ID, q.absentValue(n, ""), found{})
		}
		return err
	})
	if l != nil {
		l.miss = all.miss
	}
	return l, err
}

// labelsAnswer is the page of l that q asks for.
func (q *listAsk) labelsAnswer(l *rowList) api.ListNamesResponse {
	h := q.head(l)
	out := api.ListNamesResponse{Listed: h.Listed, Reason: h.Reason, Total: h.Total, MinFind: l.minFind, RetryAt: h.RetryAt, Window: h.Window, Basis: h.Basis,
		AsOf: h.AsOf, Missing: h.Missing, Completeness: h.Completeness, Changed: q.changed(l.name)}
	var guessed *listSample
	if !q.narrow { // under a filter it may have few
		guessed, _ = q.sampleKept()
	}
	out.Items, out.Next = pageOf(q, l.name, l.rows, q.place, func(x listRow) api.ListName {
		y := api.ListName{Name: x.name, Uses: x.uses, Checked: x.checked, Values: x.count, Many: x.many}
		if q.metric == "" && x.count == nil {
			if y.Values, y.Many = q.known(x.name); y.Values == nil {
				y.Many = y.Many || guessed != nil && guessed.many[x.name]
			}
		}
		return y
	})
	return out
}

// sampleKept is the sample without a read.
func (q *listAsk) sampleKept() (*listSample, error) {
	hand := *q
	hand.wait = false
	return hand.sample(context.Background())
}

// head is what an answer says of its list.
func (q *listAsk) head(l *rowList) api.ListValuesResponse {
	out := api.ListValuesResponse{Listed: api.ListListedAll, Basis: api.ListBasis{Of: api.ListBasisOfSource}, AsOf: l.at.UnixMilli(),
		Window: &api.ListWindow{From: l.window.from, To: l.window.to}, Missing: q.missing(l.miss), Completeness: partly(!l.whole || l.partial, l.said.said...)}
	if l.at.IsZero() {
		out.AsOf = q.p.a.q.now().UnixMilli()
	}
	sure := int64(0)
	for i := range l.rows {
		if l.rows[i].checked {
			sure++
		}
	}
	out.Total = countOf(sure, api.ListCountIsExact)
	if !l.whole {
		out.Listed, out.Total = api.ListListedSome, countOf(max(sure, l.least), api.ListCountIsAtLeast)
		if l.why != "" {
			out.Reason = &l.why
		}
		if l.sampled > 0 {
			n := int64(l.sampled)
			out.Basis = api.ListBasis{Of: api.ListBasisOfSample, LookedAt: &n}
		}
	}
	if !l.again.IsZero() {
		ms := l.again.UnixMilli()
		out.RetryAt = &ms
	}
	return out
}
