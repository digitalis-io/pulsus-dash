package gateway

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/logfields"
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
	field   *logfields.Field // of log lines
}

// rowList is such a list, or what there is of one.
type rowList struct {
	rows    []listRow // in the order of listPlace
	whole   bool
	why     api.ListReason
	again   time.Time
	window  stretch
	at      oldest
	least   int64 // not whole: there are so many at least
	minFind api.ListNamesResponseMinFind
	sampled int  // metrics, where the entries are of the sample
	newest  bool // the entries are of the newest steps
	counted api.ListValuesResponseCounted
	numbers api.ListNumbersWhy // why not all numbers of lines are exact
	of      *fieldsCounted     // a list of fields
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

// ordered puts the rows in order, gives the list its name, and keeps it if it has more than a page, which may end at its bytes, too. What was counted
// of log lines isn't kept here, as it may only be for minutes (T07-033): its next page is made from that again, and is of the same list.
func (q *listAsk) ordered(l *rowList) *rowList {
	slices.SortFunc(l.rows, func(a, b listRow) int { return q.place(a).compare(q.place(b)) })
	size, h := 0, sha256.New()
	for i := range l.rows {
		x := &l.rows[i]
		_, _ = fmt.Fprintln(h, x.name, x.uses, x.n, x.checked)
		size += listRowKept + len(x.name) + len(x.label)
	}
	l.name = base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:12])
	if q.logs != nil && q.logs.ofLines() || len(l.rows) <= q.limit && 6*size <= listBytes { // a sign may take six bytes in an answer
		return l
	}
	q.p.lists.built.put(q.rc.Tenant.Binding.ID, q.rowsKey(l.name), found{v: l, size: size})
	return l
}

func (q *listAsk) rowsKey(name string) string {
	query := ""
	if q.logs != nil {
		query = string(q.logs.source) + q.logs.planned.Query
	}
	return q.key("rows", q.label, q.metric, q.find, q.m.Key(), strconv.FormatBool(q.uses), query, name)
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
	case q.logs != nil && q.logs.fields:
		l, err = q.logFields(ctx)
	case q.logs != nil:
		l, err = q.logLabels(ctx)
	case q.metric != "":
		l, err = q.ofMetric(ctx)
	case q.only != nil:
		l, err = q.numbers(ctx)
	default:
		if l, err = q.allLabels(ctx); err == nil && !l.whole && q.find != "" && q.wait {
			q.wholeName(ctx, l)
		}
	}
	if err != nil {
		return nil, err
	}
	return q.ordered(l), nil
}

// wholeName looks up the label that has just the name that is looked for, and puts it into l, which isn't whole, as is done for metrics.
func (q *listAsk) wholeName(ctx context.Context, l *rowList) {
	i := slices.IndexFunc(l.rows, func(x listRow) bool { return x.name == q.find })
	if i >= 0 && l.rows[i].checked {
		return
	}
	one := *q
	one.only = []string{q.find}
	x, err := one.numbers(ctx)
	if err != nil || i < 0 && len(x.rows) == 0 || i >= 0 && !x.whole {
		return
	}
	if i >= 0 {
		l.rows = slices.Delete(l.rows, i, i+1)
	}
	l.rows = append(l.rows, x.rows...)
	l.at.add(x.at.at)
}

// allLabels is the list, as far as it is known, with the text that is looked for.
func (q *listAsk) allLabels(ctx context.Context) (*rowList, error) {
	l := &rowList{window: q.window, minFind: 1}
	var names *textList
	var at time.Time
	var late error
	var sample *listSample
	uses := &boardUses{}
	key := q.key("labels", q.m.Key())
	within := time.Duration(0)
	if !q.narrow {
		within = q.p.lists.longest
	}
	l.miss, late = q.inTime(ctx, func(ctx context.Context) error {
		v, since, err := q.current(ctx, &q.p.kept, key, listWay{long: !q.narrow}, func(ctx context.Context) (found, error) { return q.readLabelNames(ctx, within) })
		if err == nil {
			names, at = v.(*textList), since
		}
		return err
	}, []listPart{
		{api.ListMissingUses, func(ctx context.Context) (err error) { uses, err = q.boardUses(ctx); return err }},
		{api.ListMissingSeries, func(ctx context.Context) (err error) { sample, err = q.sample(ctx); return err }},
	})
	if late != nil {
		if err := q.instead(l, late); err != nil {
			return nil, err
		}
		old := q.before()
		if v, of, ok := q.p.kept.get(old.key("labels", q.m.Key()), promStartOldest); ok { // the hour before stands in
			names, at, l.window = v.(*textList), of, old.window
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
		l.rows = append(l.rows, listRow{name: name, n: int64(having[name]), checked: checked, uses: uses.labels[name]})
	}
	if names != nil {
		l.add(names.apart())
		l.at.add(at)
		for _, n := range names.texts {
			add(n, true)
		}
	} else if sample != nil {
		l.sampled = sample.metrics
	}
	if !l.whole {
		if sample != nil {
			l.at.add(sample.at)
		}
		for n := range having {
			add(n, true)
		}
		for n := range uses.labels {
			if pulsusdb.CheckReserved("", n) == nil && !q.gone(n) {
				add(n, false)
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

// boardUses is what shared boards use, for who may see that and as far as it can be read; else there is nothing in it.
func (q *listAsk) boardUses(ctx context.Context) (*boardUses, error) {
	if !q.uses {
		return &boardUses{}, nil
	}
	read := q.promAsk.uses
	if q.logs != nil {
		read = q.logUses
	}
	u, err := read(ctx)
	if err != nil {
		u = &boardUses{}
	}
	return u, err
}

func (u *boardUses) of(label, value string) int64 {
	return u.values[promplan.LabelValue{Label: label, Value: value}]
}

// listSample is the series of some metrics, from which examples are taken where a list isn't whole (T07-037).
type listSample struct {
	metrics int
	guessed bool // without the names of all metrics, though there are some that aren't counted
	tables  map[string]*pulsusdb.SeriesTable
	many    map[string]bool // labels that have very many values, by the look of it
	at      time.Time
}

// sample is the one for every matcher, of the last day of the window. Nil: there is none, or it isn't read for who doesn't wait.
func (q *listAsk) sample(ctx context.Context) (*listSample, error) {
	all, k := q.sampling()
	v, _, err := all.current(ctx, &q.p.tables, k, listWay{outside: true, spare: true}, func(ctx context.Context) (found, error) {
		if q.p.a.budget() > 1 { // it serves everybody, but doesn't keep them from the only place
			q.p.a.flights.stay(k)
		}
		var names []string
		if v, _, ok := q.p.kept.get(q.key("names", "", all.m.Key()), promStartOldest); ok {
			names = v.(*textList).texts
		}
		return all.readSample(ctx, names)
	})
	if err != nil {
		if !q.wait {
			err = nil
		}
		return nil, err
	}
	return v.(*listSample), nil
}

// sampling is q for the sample, and its key.
func (q *listAsk) sampling() (all *listAsk, key string) {
	all = q.lastDay()
	all.m, _ = promplan.ReadMatchers(nil, nil)
	return all, all.key("sample")
}

// sampleAgain makes the sample anew with the names of all metrics, which have just been read, if it was made without them. The old one
// serves meanwhile.
func (q *listAsk) sampleAgain(ctx context.Context, names []string) {
	all, k := q.sampling()
	for range 2 { // the first may only wait for the one that is being made without them
		v, _, ok := q.p.tables.get(k, promStartOldest)
		if s, _ := v.(*listSample); ok && (s == nil || !s.guessed) {
			return
		}
		if !ok && q.p.a.flights.over(k) == nil {
			return // nobody has asked for one
		}
		_, _, _ = all.listRead(ctx, &q.p.tables, k, promListAge, listWay{outside: true, spare: true, anew: true}, func(ctx context.Context) (found, error) {
			if q.p.a.budget() > 1 {
				q.p.a.flights.stay(k)
			}
			return all.readSample(ctx, names)
		})
	}
}

// readSample chooses the metrics and reads their series. Where those that aren't counted turn out far smaller than reckoned there is
// room for more of them, by a second read.
func (q *listAsk) readSample(ctx context.Context, names []string) (found, error) {
	var x seriesOfMetrics
	if v, _, ok := q.p.kept.get(key(q.rc, countsKey), promStartOldest); ok {
		x = *v.(*seriesOfMetrics)
	} else {
		var err error
		if x.of, x.apart, err = q.seriesCounts(ctx); err != nil {
			return found{}, err
		}
	}
	rest := int64(0) // series that a metric has which isn't counted, at most
	if len(x.of) >= pulsusdb.MaxMetricCounts || x.apart.is {
		for _, c := range x.of {
			if c > 0 {
				rest = min(cmp.Or(rest, c), c)
			}
		}
	}
	s := &listSample{tables: map[string]*pulsusdb.SeriesTable{}, many: map[string]bool{}, at: q.p.kept.now(), guessed: names == nil && rest > 0}
	out := found{v: s}
	for range 2 {
		some := sampleOf(names, x.of, rest)
		if len(some) <= s.metrics {
			break
		}
		match := make([]string, len(some))
		for i, n := range some {
			match[i] = ofMetric(n)
		}
		var t found
		err := q.t.read(ctx, func() (err error) { t, err = q.readTables(ctx, match, ""); return err })
		if err != nil && s.metrics == 0 {
			return found{}, err
		} else if err != nil {
			break // the first one has to do
		}
		out.size, out.brief = out.size+t.size, out.brief || t.brief
		series, of := int64(0), int64(0)
		for n, t := range t.v.(*seriesTables).of {
			s.tables[n] = t
			if _, ok := x.of[n]; !ok {
				series, of = series+int64(t.Series()), of+1
			}
		}
		if s.metrics = max(len(some), len(s.tables)); of == 0 {
			break
		}
		rest = min(rest, series/of+1)
	}
	if s.metrics == 0 {
		return found{v: (*listSample)(nil), brief: true}, nil
	}
	s.guess()
	return out, nil
}

// lastDay is q for at most the last day of its window.
func (q *listAsk) lastDay() *listAsk {
	return q.over(stretch{max(q.window.from, q.window.to-dayMs), q.window.to})
}

// sampleOf chooses the metrics of a sample, evenly over the names: small ones if there are enough, else larger ones, up to 20,000 series
// together. Of names that aren't counted rest is how many series they are taken to have; 0: none of them has any.
func sampleOf(names []string, counts map[string]int64, rest int64) []string {
	most := map[string]int64{}
	for n, c := range counts {
		if c > 0 && pulsusdb.CheckReserved("", n) == nil {
			most[n] = c
		}
	}
	for _, n := range names {
		if _, ok := counts[n]; !ok && rest > 0 && pulsusdb.CheckReserved("", n) == nil {
			most[n] = rest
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
	return key(q.rc, q.kind("many"), label, q.m.Without(label).Key())
}

// learnMany remembers what a read of all values of a label has shown.
func (q *listAsk) learnMany(label string, l *textList) {
	var of stretch // that contains nothing
	if l.tooMany() {
		of = q.window
	} else if many, _ := q.knownMany(label); !many {
		return
	}
	q.p.lists.many.put(q.rc.Tenant.Binding.ID, q.manyKey(label), found{v: of})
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

// known is what is known of how many values a label has, without a read, and since when, if that matters.
func (q *listAsk) known(label string, age time.Duration) (count *api.ListCount, many bool, at time.Time) {
	if v, at, ok := q.p.kept.get(q.valuesKey(q.m.Without(label), label, ""), age); ok {
		switch l := v.(*textList); {
		case l.tooMany():
			return countOf(beyondHead, api.ListCountIsAtLeast), true, time.Time{} // that stays so
		case l.cut:
			return countOf(int64(l.distinct), api.ListCountIsAtLeast), false, at
		default:
			return countOf(int64(l.distinct), api.ListCountIsExact), false, at
		}
	}
	many, surely := q.knownMany(label)
	if surely {
		count = countOf(beyondHead, api.ListCountIsAtLeast)
	}
	return count, many, at
}

// gone reports whether a read has just shown that a label has no values.
func (q *listAsk) gone(label string) bool {
	count, _, _ := q.known(label, promListAge)
	return count != nil && *count == api.ListCount{Is: api.ListCountIsExact}
}

// numbersKey is that of the rest after two reads for numbers were slow: of values of labels, or of metrics of the values of one label.
func (q *listAsk) numbersKey(label string) string { return key(q.rc, "numbers", label, q.m.Key()) }

const quickly = "\x00quick" // behind a key: that of a quick read for the same

// quick is a small read that has two seconds. It is another one than that of who presses a label, who waits longer, but what it finds
// is kept for both (as). With rest it is for a number, and text is what it counts.
func (q *listAsk) quick(ctx context.Context, key, as, rest, text string, f func(ctx context.Context, within time.Duration) (found, error)) (any, time.Time, error) {
	rules := &q.p.lists
	return q.listRead(ctx, &q.p.kept, key+quickly, promListAge, listWay{keptAs: as}, func(ctx context.Context) (found, error) {
		began := time.Now()
		x, err := f(ctx, rules.quick)
		if rest != "" {
			slow := err
			if err == nil && time.Since(began) > rules.brisk {
				slow = pulsusdb.NewError(pulsusdb.KindTimeout)
			}
			q.learnLabel(ctx, rest, text, slow)
		}
		return x, err
	})
}

// quickValues are the values of a label by a quick read.
func (q *listAsk) quickValues(ctx context.Context, label, rest string) (*textList, time.Time, error) {
	m := q.m.Without(label)
	k := q.valuesKey(m, label, "")
	v, at, err := q.quick(ctx, k, k, rest, label, func(ctx context.Context, within time.Duration) (found, error) {
		x, err := q.readValues(ctx, m, label, "", within)
		if err == nil {
			q.learnMany(label, x.v.(*textList))
		}
		return x, err
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

// oneNumber is what is known of a name that was asked for.
type oneNumber struct {
	row  *listRow // nil: it isn't there, as far as is known
	sure bool     // that is all there is to say
	at   time.Time
}

// oneByOne answers q.only: what is known, and up to twelve reads one after the other, as long as they are quick. What is over five minutes old
// is read anew meanwhile. keyOf is the key of what is read of a name.
func (q *listAsk) oneByOne(ctx context.Context, rest string, keyOf func(name string) string, known func(name string) oneNumber, read func(ctx context.Context, name string) error) (*rowList, error) {
	l := &rowList{window: q.window, whole: true, minFind: 1}
	names := slices.Clone(q.only)
	slices.Sort(names)
	names = slices.Compact(names)
	slow := map[string]int{} // they come last, so that the others have their turn
	for _, n := range names {
		if v, _, ok := q.p.lists.pauses.get(keyOf(n)+quickly, 3*pauseLast); ok && v.(*paused).times > 0 {
			slow[n] = 1
		}
	}
	slices.SortStableFunc(names, func(a, b string) int { return cmp.Compare(slow[a], slow[b]) })
	brisk := func(ctx context.Context, n string) (bool, error) {
		began := time.Now()
		err := read(ctx, n)
		return err == nil && time.Since(began) <= q.p.lists.brisk, err
	}
	goOn, reads := q.wait, 0
	var old []string
	for _, n := range names {
		x := known(n)
		if paused := cmp.Or(q.labelPause(rest), q.pause(keyOf(n)+quickly)); !x.sure && paused != nil {
			_ = q.instead(l, paused)
		} else if !x.sure && goOn && reads < maxHeads && ctx.Err() == nil {
			reads++
			var err error
			if goOn, err = brisk(ctx, n); err != nil && q.instead(l, err) != nil && ctx.Err() == nil {
				return nil, err
			}
			x = known(n)
		} else if x.sure && x.row != nil && !x.at.IsZero() && !q.p.kept.has(keyOf(n), promListAge) {
			old = append(old, n)
		}
		l.whole = l.whole && x.sure
		if x.row != nil {
			l.rows = append(l.rows, *x.row)
		}
		l.at.add(x.at)
	}
	if goOn && len(old) > 0 && q.p.mayRenew(rest+strings.Join(old, "\x00"), q.p.kept.now()) {
		go func() {
			ctx := context.WithoutCancel(ctx)
			for _, n := range old {
				if ok, _ := brisk(ctx, n); !ok || q.labelPause(rest) != nil {
					return
				}
			}
		}()
	}
	if l.whole {
		l.why, l.again = "", time.Time{}
	} else if l.why == "" {
		l.why = api.ListReasonReading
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
	rest := q.numbersKey("")
	l, err := q.oneByOne(ctx, rest, func(n string) string { return q.valuesKey(q.m.Without(n), n, "") }, func(n string) oneNumber {
		x := listRow{name: n, n: -1}
		i := slices.IndexFunc(all.rows, func(x listRow) bool { return x.name == n })
		if i >= 0 {
			x = all.rows[i]
		}
		count, many, at := q.known(n, promStartOldest)
		switch {
		case many || count != nil && count.N > 0:
			x.checked, x.count, x.many = x.checked || count != nil, count, many
			return oneNumber{&x, true, at}
		case q.gone(n):
			return oneNumber{nil, true, at}
		case i < 0:
			// That it isn't there is believed for as long as a list is as good as new.
			return oneNumber{nil, all.whole && q.p.kept.has(q.key("labels", q.m.Key()), promListAge), all.at.at}
		}
		return oneNumber{&x, false, all.at.at}
	}, func(ctx context.Context, n string) error { _, _, err := q.quickValues(ctx, n, rest); return err })
	if l != nil {
		l.miss = all.miss
	}
	return l, err
}

// labelsAnswer is the page of l that q asks for.
func (q *listAsk) labelsAnswer(l *rowList) api.ListNamesResponse {
	h, at := q.head(l), l.at
	out := api.ListNamesResponse{Listed: h.Listed, Reason: h.Reason, Total: h.Total, MinFind: l.minFind, RetryAt: h.RetryAt, Window: h.Window, Basis: h.Basis,
		Missing: h.Missing, Completeness: h.Completeness, Changed: q.changed(l.name)}
	var guessed *listSample
	if !q.narrow && q.logs == nil { // under a filter it may have few
		hand := *q
		hand.wait = false
		guessed, _ = hand.sample(context.Background())
	}
	out.Items, out.Next = pageOf(q, l.name, l.rows, q.place, func(x listRow) api.ListName {
		y := api.ListName{Name: x.name, Uses: x.uses, Checked: x.checked, Values: x.count, Many: x.many}
		if x.field != nil {
			f := *x.field
			f.Values = f.Values[:min(countedValues, len(f.Values))]
			y.Field = new(api.LogField)
			*y.Field = toLogField(f)
		} else if q.metric == "" && x.count == nil {
			var since time.Time
			y.Values, y.Many, since = q.known(x.name, promListAge)
			if at.add(since); y.Values == nil {
				y.Many = y.Many || guessed != nil && guessed.many[x.name]
			}
		}
		return y
	})
	out.AsOf = at.ms(q.p.a.q.now())
	if l.of != nil {
		out.Sample, out.Level = &l.of.sample, l.of.level
	}
	return out
}

// head is what an answer says of its list.
func (q *listAsk) head(l *rowList) api.ListValuesResponse {
	out := api.ListValuesResponse{Listed: api.ListListedAll, Basis: api.ListBasis{Of: api.ListBasisOfSource}, AsOf: l.at.ms(q.p.a.q.now()),
		Window: &api.ListWindow{From: l.window.from, To: l.window.to}, Missing: q.missing(l.miss), Completeness: partly(!l.whole || l.partial, l.said.said...)}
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
