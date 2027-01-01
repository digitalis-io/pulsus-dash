package gateway

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// The values of a label (T07-041): up to 1,000 are a whole list. Of a label with more the source is asked for a part of the text, and
// until then there are examples from the sample and the values that shared boards ask for.

// errMany: a label is known to have too many values to list, and isn't read.
var errMany = errors.New("over 1,000 values")

func (q *listAsk) values(ctx context.Context) (*rowList, *reqError, error) {
	if q.label == "" {
		return q.everywhere(ctx)
	}
	if l := q.sameList(); l != nil {
		return l, nil, nil
	}
	var l *rowList
	var e *reqError
	var err error
	switch {
	case q.logs != nil:
		l, e, err = q.logValues(ctx)
	case q.metric != "":
		l, err = q.ofMetric(ctx)
	case q.only != nil:
		l, err = q.counts(ctx)
	default:
		l, e, err = q.valuesOf(ctx)
	}
	if e != nil || err != nil {
		return nil, e, err
	}
	return q.ordered(l), nil, nil
}

func (q *listAsk) valuesOf(ctx context.Context) (*rowList, *reqError, error) {
	l := &rowList{window: q.window, minFind: 1}
	short := utf8.RuneCountInString(q.find) < findFewest // or none
	list, at, late := q.pressed(ctx, !short)
	if !short && (late != nil || !list.whole()) {
		list, at, late = q.searchValues(ctx)
		l.minFind = findFewest
	}
	if late == nil && list.tooMany() || errors.Is(late, errMany) {
		if short && q.find != "" && q.wait {
			return nil, fieldError("/find", "lists.find_short", "there are too many values to look for fewer than 3 letters"), nil
		}
		l.why = api.ListReasonMany
	} else if late != nil {
		if err := q.instead(l, late); err != nil {
			return nil, nil, err
		}
		if short { // one of an earlier time stands in
			list = q.earlier(l, func(old *listAsk) string { return old.valuesKey(q.m.Without(q.label), q.label, "") })
		}
	}
	l.at.add(at)
	l.whole = late == nil && list.whole()
	if !l.whole {
		l.minFind = findFewest
	}
	if many, surely := q.knownMany(q.label); q.find == "" && l.why == api.ListReasonMany && many && surely {
		l.least = beyondHead
	}
	q.fill(ctx, l, list)
	return l, nil, nil
}

// fill puts the values of list into l, and into one that isn't whole examples and what boards ask for.
func (q *listAsk) fill(ctx context.Context, l *rowList, list *textList) {
	uses, err := q.boardUses(ctx)
	l.missed(api.ListMissingUses, err)
	fits, seen := q.fits(), map[string]bool{}
	add := func(value string, checked bool) {
		if seen[value] || !fits(value) {
			return
		}
		seen[value] = true
		l.rows = append(l.rows, listRow{name: value, n: -1, checked: checked, uses: uses.of(q.label, value)})
	}
	// The first thousand by name of a label that has more are no better than any others.
	if list != nil && (q.find != "" || !list.tooMany()) {
		l.add(list.apart())
		for _, v := range list.texts {
			add(v, true)
		}
	}
	if !l.whole && q.logs != nil {
		q.logExamples(ctx, l, add)
	} else if !l.whole {
		if until, ok := ctx.Deadline(); ok { // who waited for something else already gets it if it comes in time
			var cancel context.CancelFunc
			ctx, cancel = context.WithDeadline(ctx, until.Add(-q.p.a.within/10))
			defer cancel()
		}
		sample, err := q.sample(ctx)
		var examples map[string]int
		if sample != nil {
			examples, err = sample.values(ctx, q)
		}
		l.missed(api.ListMissingSeries, err)
		if err == nil && sample != nil {
			if len(l.rows) == 0 {
				l.sampled = sample.metrics
			}
			l.at.add(sample.at)
			some := slices.SortedFunc(maps.Keys(examples), func(a, b string) int {
				return cmp.Or(cmp.Compare(examples[b], examples[a]), cmp.Compare(a, b))
			})
			for _, v := range some {
				if len(l.rows) < listedExamples || uses.of(q.label, v) > 0 {
					add(v, true)
				}
			}
		}
	}
	for x := range uses.values {
		if !l.whole && x.Label == q.label && !q.absent(x.Value) {
			add(x.Value, false)
		}
	}
}

// missed says in l that something couldn't be read about its entries, if err says so.
func (l *rowList) missed(what api.ListMissing, err error) {
	if err != nil {
		l.miss = append(l.miss, what)
	}
}

// pressed is the list of all values: one read of 1,001, and none for a label that is known to have more, but when a person asks for that again,
// once in a minute for everybody. hand: only if it is there.
func (q *listAsk) pressed(ctx context.Context, hand bool) (*textList, time.Time, error) {
	m := q.m.Without(q.label)
	k := q.valuesKey(m, q.label, "")
	v, _, ok := q.p.kept.get(k, promStartOldest)
	many, _ := q.knownMany(q.label)
	again := many && (!ok || !v.(*textList).whole())
	if again && (hand || !q.retry || !q.wait || !q.p.mayRenew(q.manyKey(q.label), q.p.kept.now())) {
		return nil, time.Time{}, errMany
	}
	if hand && !ok {
		return nil, time.Time{}, errNotRead
	}
	read := func(ctx context.Context) (found, error) {
		x, err := q.readValues(ctx, m, q.label, "", 0)
		if err == nil {
			q.learnMany(q.label, x.v.(*textList))
		}
		return x, err
	}
	var at time.Time
	var err error
	if again {
		v, at, err = q.listRead(ctx, &q.p.kept, k, promListAge, listWay{}, read)
	} else {
		v, at, err = q.current(ctx, &q.p.kept, k, listWay{}, read)
	}
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

// foundAlready is an answer for q.find that is there: its own, or a whole one for the beginning of it.
func (q *listAsk) foundAlready() (*textList, time.Time, bool) {
	m := q.m.Without(q.label)
	for i := range q.find + "." {
		if utf8.RuneCountInString(q.find[:i]) < findFewest {
			continue
		}
		if v, at, ok := q.p.kept.get(q.valuesKey(m, q.label, q.find[:i]), promListAge); ok && (i == len(q.find) || v.(*textList).whole()) {
			return v.(*textList), at, true
		}
	}
	return nil, time.Time{}, false
}

// searchValues asks the source for the values with a part: a page for one text at a time, and a tenant for few at once (listlong.go).
func (q *listAsk) searchValues(ctx context.Context) (*textList, time.Time, error) {
	if l, at, ok := q.foundAlready(); ok {
		return l, at, nil
	}
	rules, m := &q.p.lists, q.m.Without(q.label)
	k := q.valuesKey(m, q.label, q.find)
	way := listWay{label: q.lateKey(q.label), text: q.find, rest: q.restKey(q.exact, q.kind("search"), q.label, m.Key(), q.find)}
	if err := cmp.Or(q.pause(way.rest), q.labelPause(way.label)); err != nil {
		return nil, time.Time{}, err
	}
	if !q.wait {
		return nil, time.Time{}, errNotRead
	}
	give, err := q.turn(ctx, k)
	if err != nil {
		return nil, time.Time{}, err
	}
	defer give()
	if l, at, ok := q.foundAlready(); ok {
		return l, at, nil
	}
	v, at, err := q.listRead(ctx, &q.p.kept, k, promListAge, way, func(ctx context.Context) (found, error) {
		began := time.Now()
		x, err := q.readValues(ctx, m, q.label, promplan.ContainsPattern(q.find), rules.find)
		if err != nil {
			return x, err
		}
		if l := x.v.(*textList); !l.tooMany() {
			if l.whole() && !slices.Contains(l.texts, q.find) { // a board may ask for it
				q.p.kept.put(q.rc.Tenant.Binding.ID, q.countKey(q.find), found{v: metricCount{}})
			}
			return x, nil
		}
		q.learnMany(q.label, x.v.(*textList))
		// Those that begin with the text may not be among the first thousand. Both reads have the time of one.
		if left := rules.find - time.Since(began); left > 0 {
			if first, err := q.readValues(ctx, m, q.label, promplan.BeginsPattern(q.find), left); err == nil {
				x = joined(x, first)
			}
		}
		return x, nil
	})
	if err != nil {
		if ctx.Err() != nil && kindOf(err) == pulsusdb.KindTimeout { // this request waited too long, which says nothing of the source
			err = pulsusdb.NewError(pulsusdb.KindBusy)
		}
		return nil, at, err
	}
	return v.(*textList), at, nil
}

// joined are the values of two lists, as a part of what there is.
func joined(a, b found) found {
	out := *a.v.(*textList)
	out.texts = append(slices.Clone(out.texts), b.v.(*textList).texts...)
	slices.Sort(out.texts)
	out.texts = slices.Compact(out.texts)
	out.distinct = len(out.texts)
	return found{&out, a.size + b.size, a.brief || b.brief}
}

// lateKey is that of the pause for all searches among the values of a label.
func (q *listAsk) lateKey(label string) string {
	return q.restKey(q.exact, q.kind("label late"), label, q.m.Without(label).Key())
}

func (q *listAsk) countKey(value string) string {
	return q.key("count", q.label, value, q.m.Without(q.label).Key())
}

// absent reports whether a read has just shown that no metric has a value.
func (q *listAsk) absent(value string) bool {
	n, _, ok := q.p.kept.get(q.countKey(value), promListAge)
	return ok && n == metricCount{}
}

// counts is how many metrics have each value of q.only.
func (q *listAsk) counts(ctx context.Context) (*rowList, error) {
	m, rest := q.m.Without(q.label), q.numbersKey(q.label)
	uses, err := q.boardUses(ctx)
	all, allAt := &textList{cut: true}, time.Time{}
	whole := q.valuesKey(m, q.label, "")
	if v, at, ok := q.p.kept.get(whole, promStartOldest); ok {
		all, allAt = v.(*textList), at
	}
	l, failed := q.oneByOne(ctx, rest, q.countKey, func(v string) oneNumber {
		x := listRow{name: v, n: -1, checked: slices.Contains(all.texts, v), uses: uses.of(q.label, v)}
		n, at, _ := q.p.kept.get(q.countKey(v), promStartOldest)
		c, _ := n.(metricCount)
		switch {
		case c.n > 0 || c.atLeast:
			x.checked, x.count = true, countOf(int64(c.n), api.ListCountIsExact)
			if c.atLeast {
				x.count.Is = api.ListCountIsAtLeast
			}
			return oneNumber{&x, true, at}
		case q.absent(v):
			return oneNumber{nil, true, at}
		case x.checked:
			return oneNumber{&x, false, allAt}
		case all.whole() && q.p.kept.has(whole, promListAge): // that it isn't there is believed for as long as a list is as good as new
			return oneNumber{nil, true, allAt}
		case x.uses > 0:
			return oneNumber{row: &x}
		}
		return oneNumber{}
	}, func(ctx context.Context, v string) error {
		k := q.countKey(v)
		_, _, err := q.quick(ctx, k, k, rest, v, func(ctx context.Context, within time.Duration) (found, error) {
			return q.readMetricsWith(ctx, m, q.label, v, within)
		})
		return err
	})
	if failed != nil {
		return nil, failed
	}
	l.counted = api.ListValuesResponseCountedMetrics
	l.missed(api.ListMissingUses, err)
	return l, nil
}

// ofMetric are the labels of one metric, or the values of one of them, counted in its table (T07-037): of the last day of the window.
func (q *listAsk) ofMetric(ctx context.Context) (*rowList, error) {
	d := q.lastDay()
	l := &rowList{window: d.window, minFind: 1}
	var t *oneTable
	err := error(errNotRead)
	if day := d.day(); q.wait || q.p.tables.has(day.key("table", q.metric), promListAge) {
		t, err = d.table(ctx, q.metric)
	}
	if q.label != "" {
		l.counted = api.ListValuesResponseCountedSeries
	}
	if err != nil {
		if err := q.instead(l, err); err != nil {
			return nil, err
		}
		if q.label == "" {
			hand := *q
			hand.metric, hand.wait = "", false
			of, err := hand.allLabels(ctx)
			if err != nil {
				return nil, err
			}
			of.why, of.again = l.why, l.again
			return of, nil
		}
		l.minFind = findFewest
		q.fill(ctx, l, nil)
		return l, nil
	}
	uses, usesErr := q.boardUses(ctx)
	l.missed(api.ListMissingUses, usesErr)
	type counted struct {
		*oneTable // a run that somebody else began may have an older one
		of        [][]int32
	}
	c, err := lookIn(ctx, d.promAsk, d.key("counted", q.metric, q.m.Key()), func(context.Context) (*oneTable, error) { return t, nil },
		func(ctx context.Context, t *oneTable) (counted, error) {
			c, err := q.p.choose(ctx, t.SeriesTable, q.m)
			if err != nil {
				return counted{}, err
			}
			of, err := c.count(ctx, true)
			return counted{t, of}, err
		})
	if err != nil {
		return nil, err
	}
	t = c.oneTable
	l.at.add(t.at)
	l.whole = t.Complete
	l.add(apart{!t.Complete, t.warnings})
	is := api.ListCountIsExact
	if !t.Complete {
		is = api.ListCountIsAtLeast
	}
	fits := q.fits()
	add := func(x listRow) {
		if !fits(x.name) {
			return
		}
		if len(x.name) > promplan.MaxLabelBytes { // it isn't listed
			l.whole = false
			return
		}
		l.rows = append(l.rows, x)
	}
	if q.label == "" {
		for i, label := range t.Labels {
			if n := int64(distinctOf(c.of[i])); n > 0 {
				add(listRow{name: label.Name, n: n, checked: true, count: countOf(n, is), many: n >= beyondHead, uses: uses.labels[label.Name]})
			}
		}
		return l, nil
	}
	if i := t.Find(q.label); i >= 0 {
		for v, n := range c.of[i] {
			if n > 0 {
				value := t.Labels[i].Values[v]
				add(listRow{name: value, n: int64(n), checked: true, count: countOf(int64(n), is), uses: uses.of(q.label, value)})
			}
		}
	}
	return l, nil
}

// looked is a label in a search through all of them.
type looked struct {
	list    *textList // nil: it was passed over
	matches bool      // of list are all what is looked for
	at      time.Time
	known   bool // without a read
	done    bool
	err     error
}

// labelsToLook are the labels in the order in which a person meets them: the most used first, then those on the most metrics, and behind all
// others those with very many values, which cost the most. id is that of the order.
func (q *listAsk) labelsToLook(ctx context.Context, all *rowList) (labels []listPlace, id string) {
	hand := *q
	hand.wait = false
	sample, _ := hand.sample(ctx) // it is there when the labels are
	for _, x := range all.rows {
		if pulsusdb.CheckReserved("", x.name) != nil {
			continue
		}
		p := listPlace{Uses: x.uses, Series: x.n, Name: x.name}
		if many, _ := q.knownMany(x.name); many || sample != nil && sample.many[x.name] {
			p.Inside = 1
		}
		labels = append(labels, p)
	}
	slices.SortFunc(labels, listPlace.compare)
	h := sha256.New()
	for _, p := range slices.SortedFunc(slices.Values(labels), func(a, b listPlace) int { return cmp.Compare(a.Name, b.Name) }) {
		_, _ = fmt.Fprintln(h, p.Uses, p.Series, p.Name) // who turns out to have very many is only looked at twice
	}
	return labels, base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:12])
}

// everywhere looks for a text in the values of all labels, twelve reads a step, until the source gets slow. Then the way on is to press a label.
func (q *listAsk) everywhere(ctx context.Context) (*rowList, *reqError, error) {
	base := *q
	base.find, base.after = "", nil
	all, err := base.allLabels(ctx)
	if err != nil {
		return nil, nil, err
	}
	labels, order := base.labelsToLook(ctx, all)
	left := !all.whole
	if q.after != nil {
		i, ok := slices.BinarySearchFunc(labels, q.after.listPlace, listPlace.compare)
		if ok {
			i++
		}
		labels, left = labels[i:], left || q.after.Left || q.after.List != order // in another order one may have been missed
	}
	uses, usesErr := q.boardUses(ctx)
	k := q.key("everywhere", q.find, order, strconv.Itoa(len(labels)), strconv.Itoa(q.limit), strconv.FormatBool(left), strconv.FormatBool(q.uses), strconv.FormatBool(q.wait), q.m.Key())
	if q.wait {
		give, err := q.turn(ctx, k)
		if err != nil {
			return nil, nil, err
		}
		defer give()
	}
	v, err := q.p.a.run(ctx, k, func(ctx context.Context) (any, error) {
		return q.lookStep(ctx, labels[:min(len(labels), stepLabels)], len(labels) > stepLabels, left, order, uses)
	})
	if err != nil {
		return nil, nil, tooLateOr(ctx, err)
	}
	l := *v.(*rowList)
	l.window, l.minFind = all.window, 1
	if l.why == "" && l.next == nil && !l.whole {
		l.why, l.again = all.why, all.again
	}
	l.missed(api.ListMissingUses, usesErr)
	return &l, nil, nil
}

func (q *listAsk) lookStep(ctx context.Context, labels []listPlace, more, left bool, order string, uses *boardUses) (*rowList, error) {
	seen := make([]looked, len(labels))
	var reads atomic.Int32
	may := func() bool { return q.wait && reads.Add(1) <= stepReads }
	q.each(ctx, len(labels), func(ctx context.Context, i int) (stop bool) {
		if seen[i] = q.lookInto(ctx, labels[i].Name, may); seen[i].known && q.after == nil {
			reads.Add(1) // the first step is short, so that each text that somebody types doesn't read twelve further labels
		}
		return !seen[i].done
	})
	if len(seen) > 0 && !seen[0].done && seen[0].err != nil {
		if _, _, ok := q.whyNot(seen[0].err); !ok {
			return nil, tooLateOr(ctx, seen[0].err)
		}
	}
	l := &rowList{}
	err := q.t.read(ctx, func() error { // looking through them is work as a read is
		re, bytes, done := containing(q.find), 0, 0
		var at oldest
		for ; done < len(labels) && seen[done].done && bytes <= stepBytes; done++ {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			x := &seen[done]
			if x.list == nil {
				left = true
				continue
			}
			texts := x.list.texts
			if !x.matches {
				bytes += x.list.bytes()
				texts = x.list.having(re)
			}
			n := min(len(texts), foundOfLabel)
			if room := q.limit - len(l.rows); n > room {
				if room < q.limit {
					break // the next step begins with it
				}
				n = room
			}
			for _, v := range texts[:n] {
				l.rows = append(l.rows, listRow{name: v, label: labels[done].Name, n: -1, checked: true, uses: uses.of(labels[done].Name, v)})
			}
			at.add(x.at)
			left = left || n < len(texts) || !x.list.whole()
			l.add(x.list.apart())
		}
		l.at = at
		if done < len(labels) && seen[done].err != nil {
			_ = q.instead(l, seen[done].err) // any other error ends this step alone
		}
		switch {
		case l.why != "": // the source is slow, and there is no next step
		case done == len(labels) && !more:
			l.whole = !left
		case done > 0:
			l.next = listCursor{List: order, listPlace: labels[done-1], Left: left}.text()
		default:
			l.why = api.ListReasonReading
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return l, nil
}

// lookInto gets the list of a label for a search through all: what is there, or by one or two quick reads, if may allows them. A label whose
// reads were late lately is passed over; one that is late now ends the step.
func (q *listAsk) lookInto(ctx context.Context, label string, may func() bool) looked {
	one := *q
	one.label = label
	m := q.m.Without(label)
	base, part := q.valuesKey(m, label, ""), q.valuesKey(m, label, q.find)
	v, at, ok := q.p.kept.get(base, promStartOldest)
	if ok && !v.(*textList).tooMany() {
		return looked{list: v.(*textList), at: at, known: true, done: true}
	}
	if l, at, ok := one.foundAlready(); ok {
		return looked{list: l, at: at, known: true, done: true}
	}
	many, _ := q.knownMany(label)
	if !ok && !many {
		if q.pause(base+quickly) != nil {
			return looked{done: true}
		}
		if !may() {
			return looked{}
		}
		l, at, err := q.quickValues(ctx, label, "")
		if err != nil {
			return looked{err: err}
		}
		if !l.tooMany() {
			return looked{list: l, at: at, done: true}
		}
	}
	quick := part + quickly
	if q.pause(quick) != nil || q.labelPause(q.lateKey(label)) != nil {
		return looked{done: true}
	}
	if !q.p.kept.has(quick, promListAge) && !may() {
		return looked{}
	}
	v, at, err := q.quick(ctx, part, "", "", "", func(ctx context.Context, within time.Duration) (found, error) {
		return q.readValues(ctx, m, label, promplan.ContainsPattern(q.find), within)
	})
	if err != nil {
		return looked{err: err}
	}
	return looked{list: v.(*textList), matches: true, at: at, done: true}
}

// valuesAnswer is the page of l that q asks for.
func (q *listAsk) valuesAnswer(l *rowList) api.ListValuesResponse {
	out := q.head(l)
	out.MinFind = api.ListValuesResponseMinFind(l.minFind)
	if l.counted != "" {
		out.Counted = &l.counted
	}
	if l.numbers != "" {
		out.Why = &l.numbers
	}
	wire := func(x listRow) api.ListValue {
		return api.ListValue{Value: x.name, Label: textOr(x.label), Uses: x.uses, Checked: x.checked, Count: x.count}
	}
	if q.label != "" {
		out.Changed = q.changed(l.name)
		out.Items, out.Next = pageOf(q, l.name, l.rows, q.place, wire)
		return out
	}
	out.Items, out.Next = []api.ListValue{}, l.next
	for i := range l.rows {
		out.Items = append(out.Items, wire(l.rows[i]))
	}
	if q.after != nil || l.next != nil {
		out.Total = nil // it was counted in this step alone
	}
	return out
}
