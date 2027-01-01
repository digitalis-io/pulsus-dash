package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// The list of metrics (T07-041). At a small source it is whole. Of more than 10,000 it has the first by name, the largest and those of
// shared boards, and the source is asked for others by a part of the name or by the whole of it.

// listedMetric is an entry: a metric, or a histogram with the names that it has at the source.
type listedMetric struct {
	name, help, unit string
	kind             api.ListMetricType
	series           int64 // now; -1: not known
	uses             int64
	checked          bool
	parts            []string
}

func (x *listedMetric) place() listPlace {
	return listPlace{Uses: x.uses, Series: x.series, Name: x.name}
}

func (x *listedMetric) has(f func(string) bool) bool {
	return f(x.name) || slices.ContainsFunc(x.parts, f)
}

// metricList is a list of metrics, or what there is of one. It isn't changed once made.
type metricList struct {
	items  []listedMetric // in the order of listPlace
	whole  bool
	why    api.ListReason // not whole: why, where that isn't only its length
	again  time.Time      // when asking again may help
	window stretch
	at     time.Time
	now    bool // the window reaches until now
	exact  bool // as do the numbers of series, which are all there
	large  bool // it is what a search found in a list that isn't whole
	miss   []api.ListMissing
	parts  // what the source said of its reads
}

func (l *metricList) size() (n int) {
	for i := range l.items {
		x := &l.items[i]
		n += 120 + len(x.name) + len(x.help) + len(x.unit)
		for _, p := range x.parts {
			n += len(p) + keptPerText
		}
	}
	return n
}

// but is l with another state.
func (l *metricList) but(why api.ListReason, again time.Time) *metricList {
	out := *l
	out.whole, out.why, out.again = false, why, again
	return &out
}

// metrics is the list that q asks for, before it is cut into pages.
func (q *listAsk) metrics(ctx context.Context) (*metricList, *reqError, error) {
	if q.only != nil {
		l, err := q.certain(ctx)
		return l, nil, err
	}
	l, err := q.base(ctx)
	if err != nil || q.find == "" {
		return l, nil, err
	}
	// Plain text in any case, as the source's own pattern finds it.
	re := containing(q.find)
	if l.whole {
		return l.having(re), nil, nil
	}
	if utf8.RuneCountInString(q.find) < findFewest {
		return nil, fieldError("/find", "lists.find_short", "there are too many metrics to look for fewer than 3 letters"), nil
	}
	l, err = q.search(ctx, l, re)
	return l, nil, err
}

func (l *metricList) having(re *regexp.Regexp) *metricList {
	out := *l
	out.items = nil
	for i := range l.items {
		if x := &l.items[i]; x.has(re.MatchString) {
			out.items = append(out.items, *x)
		}
	}
	return &out
}

func (q *listAsk) listKey() string {
	return q.key("metrics", q.m.Key(), map[bool]string{true: "uses"}[q.uses])
}

// base is the list without a text that is looked for.
func (q *listAsk) base(ctx context.Context) (*metricList, error) {
	kept, k := &q.p.kept, q.listKey()
	now := q.p.a.q.now()
	if q.after != nil { // its next page, though it was read anew meanwhile
		if v, at, ok := kept.get(k+"\x00before", promStartOldest); ok && at.UnixMilli() == q.after.At {
			return v.(*metricList), nil
		}
	}
	if v, _, ok := kept.get(k, promStartOldest); ok {
		l := v.(*metricList)
		if kept.has(k, promListAge) || !q.wait {
			return l, nil
		}
		if !kept.has(q.namesKey(""), promListAge) { // the old list meanwhile
			if q.p.mayRenew(k, now) {
				// It waits itself, so the run goes on when the one who asked has gone.
				go func() { _, _ = q.build(context.WithoutCancel(ctx)) }()
			}
			return l, nil
		}
	}
	if !q.wait {
		return q.meanwhile(ctx, api.ListReasonReading, time.Time{}), nil
	}
	return q.build(ctx)
}

// meanwhile is what there is of the list while it is read, or can't be: the one of the hour before, or what is known without a read.
func (q *listAsk) meanwhile(ctx context.Context, why api.ListReason, again time.Time) *metricList {
	before := *q
	before.window = stretch{q.window.from - q.step, q.window.to - q.step}
	before.promAsk = q.p.listAsking(q.rc, q.m, before.window)
	if v, _, ok := q.p.kept.get(before.listKey(), promStartOldest); ok {
		return v.(*metricList).but(why, again)
	}
	var in metricParts
	if v, at, ok := q.p.kept.get(key(q.rc, "prom series"), promListAge); ok {
		x := v.(*seriesOfMetrics)
		in.counts, in.of, in.at, in.some = x.of, []apart{x.apart}, at, x.apart.is
	}
	if v, _, ok := q.p.kept.get(key(q.rc, "prom metadata"), promListAge); ok {
		in.about = v.(*aboutMetrics).of
	}
	if q.uses {
		var err error
		if in.uses, err = q.promAsk.uses(ctx); err != nil {
			in.miss = append(in.miss, api.ListMissingUses)
		}
	}
	if p := q.pause(q.namesKey("")); why == api.ListReasonReading && p != nil {
		if w, until, ok := q.whyNot(p); ok {
			why, again = w, until
		}
	}
	return q.made(&in).but(why, again)
}

// metricParts are what a list is made from.
type metricParts struct {
	names  *textList // nil: not read
	counts map[string]int64
	about  map[string]pulsusdb.MetricMetadata
	uses   *boardUses
	of     []apart
	at     time.Time
	miss   []api.ListMissing
	only   bool // those of names alone
	some   bool // of the series only some were counted
}

func (q *listAsk) namesKey(part string) string { return q.key("names", part, q.m.Key()) }

// names reads those that match, or those of them with a part. Without either the read may take a minute.
func (q *listAsk) names(ctx context.Context, part string) (*textList, time.Time, error) {
	long := part == "" && !q.narrow
	var more []promplan.Matcher
	if part != "" {
		more = []promplan.Matcher{{Label: nameLabel, Op: "=~", Value: promplan.ContainsPattern(part)}}
	}
	match := q.match(q.m.Selector(nameLabel, more...), maxLimit+1)
	if long {
		match.Within = q.p.lists.longest
	}
	return q.texts(ctx, q.namesKey(part), long, []pulsusdb.MatchQuery{match})
}

// texts are the names that the reads find together.
func (q *listAsk) texts(ctx context.Context, key string, long bool, matches []pulsusdb.MatchQuery) (*textList, time.Time, error) {
	v, at, err := q.listRead(ctx, &q.p.kept, key, promListAge, true, long, func(ctx context.Context) (found, error) {
		all := &pulsusdb.ValuesResult{}
		for _, m := range matches {
			r, err := q.p.a.q.d.PulsusDB.LabelValues(ctx, q.rc, nameLabel, m)
			if err != nil {
				return found{}, err
			}
			all.Values = append(all.Values, r.Values...)
			all.Completeness = mergeCompleteness(all.Completeness, r.Completeness)
		}
		// One more than is listed was asked for, which the client drops: that alone is no fault of the source.
		x := listOf(all, maxLimit, maxLimit)
		if l := x.v.(*textList); len(all.Values) == maxLimit && !all.Completeness.Truncated {
			l.cut = l.partial
		}
		return x, nil
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

// build reads the list, all at once who ask for it. What was late or refused is left out, and the list says so.
func (q *listAsk) build(ctx context.Context) (*metricList, error) {
	k := q.listKey()
	run := k
	if q.retry {
		run += "\x00retry"
	}
	v, err := q.p.a.run(ctx, run, func(ctx context.Context) (any, error) { return q.reading(ctx, k) })
	if err != nil {
		return nil, tooLateOr(ctx, err)
	}
	return v.(*metricList), nil
}

func (q *listAsk) reading(ctx context.Context, k string) (*metricList, error) {
	in, namesErr, err := q.gatherMetrics(ctx, func(ctx context.Context) (*textList, time.Time, error) { return q.names(ctx, "") })
	if err != nil {
		return nil, err
	}
	if namesErr != nil {
		why, again, ok := q.whyNot(namesErr)
		if !ok {
			return nil, namesErr
		}
		return q.meanwhile(ctx, why, again), nil
	}
	l := q.made(in)
	kept := &q.p.kept
	x := found{v: l, size: l.size(), brief: l.partial || len(l.miss) > 0}
	if old, at, ok := kept.get(k, promStartOldest); ok {
		o := old.(*metricList)
		if x.brief && !o.partial && len(o.miss) == 0 { // the last good one stays
			return o, nil
		}
		if !at.Equal(l.at) {
			kept.putAt(q.rc.Tenant.Binding.ID, k+"\x00before", found{v: o, size: o.size()}, at, 0)
		}
	}
	kept.putAt(q.rc.Tenant.Binding.ID, k, x, l.at, kept.lastsOf(q.namesKey("")))
	return l, nil
}

// gatherMetrics reads names, and beside them what is known about all metrics.
func (q *listAsk) gatherMetrics(ctx context.Context, names func(context.Context) (*textList, time.Time, error)) (in *metricParts, namesErr, err error) {
	in = &metricParts{}
	var ofAbout, ofCounts apart
	readNames := func(ctx context.Context) error {
		in.names, in.at, namesErr = names(ctx)
		return nil
	}
	others := map[string]func(context.Context) error{
		"types":  func(ctx context.Context) (err error) { in.about, ofAbout, err = q.metadata(ctx); return err },
		"series": func(ctx context.Context) (err error) { in.counts, ofCounts, err = q.seriesCounts(ctx); return err },
	}
	if q.uses {
		others["uses"] = func(ctx context.Context) (err error) { in.uses, err = q.promAsk.uses(ctx); return err }
	}
	first := readNames
	if cap(q.t.ch) == 1 { // the names may keep the one place for long
		first = func(context.Context) error { return nil }
	}
	missing, err := q.gather(ctx, first, others)
	if err == nil && cap(q.t.ch) == 1 {
		err = readNames(ctx)
	}
	if err != nil {
		return nil, nil, err
	}
	for _, x := range []api.ListMissing{api.ListMissingTypes, api.ListMissingSeries, api.ListMissingUses} {
		if missing[string(x)] {
			in.miss = append(in.miss, x)
		}
	}
	in.of, in.some = []apart{ofAbout, ofCounts}, ofCounts.is
	if in.names != nil {
		in.of = append(in.of, in.names.apart())
	}
	return in, namesErr, nil
}

// made makes the list from its parts.
func (q *listAsk) made(in *metricParts) *metricList {
	l := &metricList{window: q.window, at: in.at, miss: in.miss, now: q.window.to >= q.p.a.q.now().UnixMilli()}
	l.add(in.of...)
	l.exact = l.now && !in.some
	l.whole = in.names != nil && !in.names.cut
	if l.at.IsZero() {
		l.at = q.p.a.q.now()
	}
	checked := map[string]bool{} // all names there are to list, and whether they are in the window for sure
	if in.names != nil {
		for _, n := range in.names.texts {
			checked[n] = true
		}
	}
	if !l.whole && !q.narrow && !in.only {
		for n := range in.counts {
			checked[n] = checked[n] || l.now
		}
		if in.uses != nil {
			for n := range in.uses.metrics {
				if _, ok := checked[n]; !ok && pulsusdb.CheckReserved("", n) == nil {
					checked[n] = false
				}
			}
		}
	}
	types := typesOf(in.about)
	kind := func(n string) api.ListMetricType { return api.ListMetricType(types.of(n)) }
	histogram := func(n string) (base string, ok bool) {
		base, _ = histogramBase(n)
		_, ok = checked[base+histogramEnds[0]]
		return base, ok && kind(base+histogramEnds[0]) == api.ListMetricTypeHistogram
	}
	for n, sure := range checked {
		var parts []string
		name := n
		if base, ok := histogram(n); ok {
			if n != base+histogramEnds[0] {
				continue // it is in the entry of the buckets
			}
			name = base
			for _, end := range append([]string{""}, histogramEnds...) {
				if in, ok := checked[base+end]; ok {
					parts, sure = append(parts, base+end), sure || in
				}
			}
		}
		x := listedMetric{name: name, kind: kind(n), series: -1, checked: sure, parts: parts}
		if m, ok := in.about[promplan.FamilyOf(n, types.said)]; ok {
			x.help, x.unit = m.Help, m.Unit
		}
		if c, ok := in.counts[n]; ok {
			x.series = c
		}
		if in.uses != nil {
			if x.uses = in.uses.metrics[n]; parts != nil {
				x.uses = in.uses.histograms[name]
			}
		}
		l.items = append(l.items, x)
	}
	slices.SortFunc(l.items, func(a, b listedMetric) int { return a.place().compare(b.place()) })
	return l
}

var histogramEnds = []string{"_bucket", "_count", "_sum"}

// histogramBase is a name without the ending that a histogram's have.
func histogramBase(n string) (base string, ok bool) {
	for _, end := range histogramEnds {
		if base, ok = strings.CutSuffix(n, end); ok {
			return base, true
		}
	}
	return n, false
}

// search looks for a text at the source, since the list isn't whole. When that is too much for it, the entries at hand stay, and one
// that has just this name is looked up.
func (q *listAsk) search(ctx context.Context, base *metricList, re *regexp.Regexp) (*metricList, error) {
	hand := base.having(re)
	if !q.wait {
		if l, at, ok := q.p.kept.get(q.namesKey(q.find), promListAge); ok {
			return q.named(ctx, l.(*textList), at)
		}
		return hand.but(api.ListReasonReading, time.Time{}), nil
	}
	// A whole answer to a part of the text has them all.
	for i := range q.find {
		if utf8.RuneCountInString(q.find[:i]) < findFewest {
			continue
		}
		if v, at, ok := q.p.kept.get(q.namesKey(q.find[:i]), promListAge); ok && !v.(*textList).cut {
			l, err := q.named(ctx, v.(*textList), at)
			if err != nil {
				return nil, err
			}
			return l.having(re), nil
		}
	}
	names, at, err := q.names(ctx, q.find)
	if err == nil {
		return q.named(ctx, names, at)
	}
	why, again, ok := q.whyNot(err)
	if !ok {
		return nil, err
	}
	hand = hand.but(why, again)
	if !slices.ContainsFunc(hand.items, func(x listedMetric) bool { return x.checked && x.name == q.find }) {
		one := *q
		one.only = []string{q.find}
		if l, err := one.certain(ctx); err == nil && len(l.items) > 0 {
			hand.items = slices.DeleteFunc(hand.items, func(x listedMetric) bool { return x.name == l.items[0].name })
			hand.items = append(hand.items, l.items...)
			slices.SortFunc(hand.items, func(a, b listedMetric) int { return a.place().compare(b.place()) })
		}
	}
	return hand, nil
}

// named is the list of the names that a search found, with what is known about them.
func (q *listAsk) named(ctx context.Context, names *textList, at time.Time) (*metricList, error) {
	in, _, err := q.gatherMetrics(ctx, func(context.Context) (*textList, time.Time, error) { return names, at, nil })
	if err != nil {
		return nil, err
	}
	in.only = true
	l := q.made(in)
	l.large = true
	return l, nil
}

// certain are the entries of q.only. Those that the source hasn't got are remembered, so that no board's name stands for them.
func (q *listAsk) certain(ctx context.Context) (*metricList, error) {
	is := func(x *listedMetric) bool { return x.has(func(n string) bool { return slices.Contains(q.only, n) }) }
	pick := func(l *metricList) *metricList {
		out := *l
		out.items = nil
		for i := range l.items {
			if x := &l.items[i]; is(x) {
				out.items = append(out.items, *x)
			}
		}
		return &out
	}
	if v, _, ok := q.p.kept.get(q.listKey(), promListAge); ok && v.(*metricList).whole {
		return pick(v.(*metricList)), nil
	}
	if !q.wait {
		return pick(q.meanwhile(ctx, api.ListReasonReading, time.Time{})), nil
	}
	// A histogram has three names, or is asked for by one of them.
	all := map[string]bool{}
	for _, n := range q.only {
		all[n] = true
		base, _ := histogramBase(n)
		for _, end := range append([]string{""}, histogramEnds...) {
			all[base+end] = true
		}
	}
	var matches []pulsusdb.MatchQuery
	size := 0
	sorted := sortedKeys(all)
	for _, n := range sorted {
		if pulsusdb.CheckReserved("", n) != nil {
			continue
		}
		s := q.m.Selector(nameLabel, promplan.Matcher{Label: nameLabel, Op: "=", Value: n})
		if size += len(s); matches == nil || size > onlyBytes { // they stand in an address
			matches, size = append(matches, q.match("", maxLimit)), len(s)
		}
		last := &matches[len(matches)-1]
		last.Match = append(last.Match, s)
	}
	var at time.Time
	in, namesErr, err := q.gatherMetrics(ctx, func(ctx context.Context) (names *textList, _ time.Time, err error) {
		names, at, err = q.texts(ctx, q.key("only", strings.Join(sorted, "\x00"), q.m.Key()), false, matches)
		return names, at, err
	})
	if err != nil {
		return nil, err
	}
	if namesErr != nil {
		why, again, ok := q.whyNot(namesErr)
		if !ok {
			return nil, namesErr
		}
		return pick(q.meanwhile(ctx, why, again)), nil
	}
	for _, n := range q.only {
		if in.uses != nil && in.uses.metrics[n] > 0 && !in.names.cut && !slices.Contains(in.names.texts, n) {
			q.p.kept.put(q.rc.Tenant.Binding.ID, q.absentKey(n), found{})
		}
	}
	in.only = true
	return pick(q.made(in)), nil
}

const onlyBytes = 5 << 10 // of the selectors of a read

func (q *listAsk) absentKey(name string) string { return q.key("absent", name) }

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

// answer is the page of l that q asks for.
func (q *listAsk) answer(l *metricList) api.ListNamesResponse {
	out := api.ListNamesResponse{Items: []api.ListName{}, Listed: api.ListListedAll, MinFind: 1, Basis: api.ListBasis{Of: api.ListBasisOfSource}, AsOf: l.at.UnixMilli(),
		Window: &api.ListWindow{From: l.window.from, To: l.window.to}, Missing: q.missing(l),
		Completeness: partly(!l.whole || l.partial, l.said.said...)}
	is := api.ListCountIsExact
	if !l.whole {
		out.Listed, is = api.ListListedSome, api.ListCountIsAtLeast
		if l.why != "" {
			out.Reason = &l.why
		}
	}
	if q.only == nil && (!l.whole || l.large) {
		out.MinFind = findFewest
	}
	if !l.again.IsZero() {
		ms := l.again.UnixMilli()
		out.RetryAt = &ms
	}
	items := l.items
	inside := func(x *listedMetric) int {
		if q.find == "" || begins(x.name, q.find) {
			return 0
		}
		return 1
	}
	if q.find != "" {
		items = slices.Clone(items)
		slices.SortStableFunc(items, func(a, b listedMetric) int { return cmp.Compare(inside(&a), inside(&b)) })
	}
	place := func(x *listedMetric) listPlace {
		p := x.place()
		p.Inside = inside(x)
		return p
	}
	if !l.whole {
		items = slices.DeleteFunc(slices.Clone(items), func(x listedMetric) bool {
			return !x.checked && q.p.kept.has(q.absentKey(x.name), promListAge)
		})
	}
	sure := int64(0)
	for i := range items {
		if items[i].checked {
			sure++
		}
	}
	out.Total = countOf(sure, is)
	from := 0
	if q.after != nil {
		from, _ = slices.BinarySearchFunc(items, *q.after, func(x listedMetric, p listPlace) int {
			return cmp.Or(place(&x).compare(p), -1) // behind it
		})
	}
	size := 0
	for i := from; i < len(items); i++ {
		x := &items[i]
		b, _ := json.Marshal(x.wire(l.exact)) // texts and numbers
		if size += len(b) + 1; len(out.Items) == q.limit || size > listBytes && len(out.Items) > 0 {
			p := place(&items[i-1])
			p.At = l.at.UnixMilli()
			out.Next = p.text()
			break
		}
		out.Items = append(out.Items, x.wire(l.exact))
	}
	return out
}

func (q *listAsk) missing(l *metricList) []api.ListMissing {
	out := append([]api.ListMissing{}, l.miss...)
	if q.unsure {
		out = append(out, api.ListMissingUses)
	}
	return out
}

func begins(name, text string) bool {
	return len(name) >= len(text) && strings.EqualFold(name[:len(text)], text)
}

func (x *listedMetric) wire(exact bool) api.ListName {
	out := api.ListName{Name: x.name, Uses: x.uses, Checked: x.checked, Type: &x.kind, Help: textOr(x.help), Unit: textOr(x.unit)}
	if x.series >= 0 {
		is := api.ListCountIsExact
		if !exact {
			is = api.ListCountIsAbout
		}
		out.Series = countOf(x.series, is)
	}
	if x.parts != nil {
		out.Parts = &x.parts
	}
	return out
}
