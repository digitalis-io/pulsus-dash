package gateway

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"regexp"
	"slices"
	"strconv"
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
	pieces           bool // there may be more parts
}

func (x *listedMetric) place() listPlace {
	return listPlace{uses: x.uses, series: x.series, name: x.name}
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
	name   string // made from all that is in it; "": not yet
	parts         // what the source said of its reads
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
	out.whole, out.why, out.again, out.name = false, why, again, ""
	return &out
}

// metrics is the list that q asks for, before it is cut into pages.
func (q *listAsk) metrics(ctx context.Context) (*metricList, *reqError, error) {
	if q.after != nil {
		if v, _, ok := q.p.lists.built.get(q.builtKey(q.after.List), promStartOldest); ok {
			return v.(*metricList), nil, nil
		}
		return nil, listGone(), nil
	}
	if q.only != nil {
		l, err := q.certain(ctx)
		return l, nil, err
	}
	l, err := q.base(ctx)
	if err != nil {
		return nil, nil, err
	}
	if l = q.present(l); q.find == "" {
		return q.finished(l), nil, nil
	}
	// Plain text in any case, as the source's own pattern finds it.
	re := containing(q.find)
	if l.whole {
		return q.finished(l.having(re)), nil, nil
	}
	if utf8.RuneCountInString(q.find) < findFewest {
		if !q.wait {
			return q.finished(l.having(re)), nil, nil
		}
		return nil, fieldError("/find", "lists.find_short", "there are too many metrics to look for fewer than 3 letters"), nil
	}
	if l, err = q.search(ctx, l, re); err != nil {
		return nil, nil, err
	}
	return q.finished(l), nil, nil
}

func (l *metricList) having(re *regexp.Regexp) *metricList {
	out := *l
	out.items, out.name = nil, ""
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

// builtKey is that of a list under its name, for who asks the same as its first page did.
func (q *listAsk) builtKey(name string) string {
	return key(q.rc, "built", "metrics", q.find, q.m.Key(), strconv.FormatBool(q.uses), name)
}

// finished puts what begins with the text that is looked for first, gives the list its name, and keeps it if it has more than a page.
func (q *listAsk) finished(l *metricList) *metricList {
	if l.name == "" {
		out := *l
		l = &out
		if q.find != "" {
			inside := func(x *listedMetric) int {
				if begins(x.name, q.find) {
					return 0
				}
				return 1
			}
			l.items = slices.Clone(l.items)
			slices.SortStableFunc(l.items, func(a, b listedMetric) int { return cmp.Compare(inside(&a), inside(&b)) })
		}
		h := sha256.New()
		_, _ = fmt.Fprintln(h, l.whole, l.why, l.window, l.at.UnixMilli(), l.miss)
		for i := range l.items {
			x := &l.items[i]
			_, _ = fmt.Fprintln(h, x.name, x.uses, x.series, x.checked, len(x.parts))
		}
		l.name = base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:12])
	}
	if len(l.items) > q.limit {
		q.keep(l)
	}
	return l
}

func (q *listAsk) keep(l *metricList) {
	if k, b := q.builtKey(l.name), &q.p.lists.built; !b.has(k, promListAge) {
		b.put(q.rc.Tenant.Binding.ID, k, found{v: l, size: l.size()})
	}
}

// present is l without what only boards know and a read has shown to be gone.
func (q *listAsk) present(l *metricList) *metricList {
	gone := func(x listedMetric) bool { return !x.checked && q.p.kept.has(q.absentKey(x.name), promListAge) }
	if l.whole || !slices.ContainsFunc(l.items, gone) {
		return l
	}
	out := *l
	out.name, out.items = "", slices.DeleteFunc(slices.Clone(l.items), gone)
	return &out
}

// latest is the list as it was last made, of names that are under an hour old; nil: there is none.
func (q *listAsk) latest() *metricList {
	b := &q.p.lists.built
	name, _, ok := b.get(q.listKey(), promStartOldest)
	if !ok {
		return nil
	}
	plain := *q
	plain.find = ""
	v, _, ok := b.get(plain.builtKey(name.(string)), promStartOldest)
	if !ok || b.now().Sub(v.(*metricList).at) >= promStartOldest {
		return nil
	}
	return v.(*metricList)
}

// base is the list without a text that is looked for.
func (q *listAsk) base(ctx context.Context) (*metricList, error) {
	if l := q.latest(); l != nil {
		names := q.p.kept.has(q.namesKey(""), promListAge)
		if !q.wait || names && q.p.lists.built.has(q.listKey(), promListAge) {
			return l, nil
		}
		if !names { // the old list meanwhile
			if q.p.mayRenew(q.listKey(), q.p.a.q.now()) {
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
	if l := before.latest(); l != nil {
		return l.but(why, again)
	}
	if p := q.pause(q.namesKey("")); why == api.ListReasonReading && p != nil {
		if w, until, ok := q.whyNot(p); ok {
			why, again = w, until
		}
	}
	return q.made(q.hand(ctx)).but(why, again)
}

// hand is what is known about all metrics, without a read.
func (q *listAsk) hand(ctx context.Context) *metricParts {
	in := &metricParts{}
	if v, _, ok := q.p.kept.get(key(q.rc, "prom series"), promListAge); ok {
		x := v.(*seriesOfMetrics)
		in.counts, in.of, in.some = x.of, []apart{x.apart}, x.apart.is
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
	return in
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
	whole := ctx
	ctx, cancel := context.WithTimeout(ctx, q.p.a.within*9/10) // who waits has an answer before their own time is over
	defer cancel()
	in, namesErr := q.gatherMetrics(ctx, func(ctx context.Context) (*textList, time.Time, error) { return q.names(ctx, "") })
	if namesErr != nil {
		why, again, ok := q.whyNot(namesErr)
		if !ok && ctx.Err() != nil && whole.Err() == nil {
			why, again, ok = api.ListReasonSlow, q.p.a.q.now().Add(goesOnLater), true
		}
		if !ok {
			return nil, namesErr
		}
		l := q.meanwhile(whole, why, again)
		for _, x := range in.miss {
			if !slices.Contains(l.miss, x) {
				l.miss = append(slices.Clone(l.miss), x)
			}
		}
		return l, nil
	}
	l := q.finished(q.made(in))
	brief := l.partial || len(l.miss) > 0
	if old := q.latest(); brief && old != nil && !old.partial && len(old.miss) == 0 { // the last good one stays
		return old, nil
	}
	q.keep(l)
	q.p.lists.built.put(q.rc.Tenant.Binding.ID, k, found{v: l.name, brief: brief})
	return l, nil
}

// gatherMetrics reads names, and beside them what is known about all metrics. Who doesn't wait gets what is there.
func (q *listAsk) gatherMetrics(ctx context.Context, names func(context.Context) (*textList, time.Time, error)) (in *metricParts, namesErr error) {
	if !q.wait {
		in = q.hand(ctx)
		in.names, in.at, namesErr = names(ctx)
	} else {
		in = &metricParts{}
		var ofAbout, ofCounts apart
		var parts []listPart
		if q.uses {
			parts = append(parts, listPart{api.ListMissingUses, func(ctx context.Context) (err error) { in.uses, err = q.promAsk.uses(ctx); return err }})
		}
		parts = append(parts, listPart{api.ListMissingTypes, func(ctx context.Context) (err error) { in.about, ofAbout, err = q.metadata(ctx); return err }},
			listPart{api.ListMissingSeries, func(ctx context.Context) (err error) { in.counts, ofCounts, err = q.seriesCounts(ctx); return err }})
		in.miss = q.beside(ctx, func(ctx context.Context) { in.names, in.at, namesErr = names(ctx) }, parts)
		in.of, in.some = []apart{ofAbout, ofCounts}, ofCounts.is
	}
	if in.names != nil {
		in.of = append(in.of, in.names.apart())
	}
	return in, namesErr
}

// made makes the list from its parts.
func (q *listAsk) made(in *metricParts) *metricList {
	l := &metricList{window: q.window, at: in.at, miss: in.miss, now: q.window.to >= q.p.a.q.now().UnixMilli()}
	l.add(in.of...)
	l.exact = l.now && !in.some
	l.whole = in.names != nil && !in.names.cut
	// It is as old as the oldest thing in it.
	old := oldest{in.at}
	for what, has := range map[string]bool{"prom series": in.counts != nil, "prom metadata": in.about != nil} {
		if _, at, ok := q.p.kept.get(key(q.rc, what), promStartOldest); ok && has {
			old.add(at)
		}
	}
	l.at = cmp.Or(old.at, q.p.a.q.now())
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
		// All parts are known where the source was asked for them, and as far as a list goes that was cut.
		x.pieces = parts != nil && !l.whole && !in.only && (in.names == nil || in.names.partial || len(in.names.texts) == 0 || name+"_sum" > in.names.texts[len(in.names.texts)-1])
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
			if l, err := q.named(ctx, l.(*textList), at); err == nil {
				return l.having(re), nil
			}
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
		l, err := q.named(ctx, names, at)
		if err != nil {
			return nil, err
		}
		return l.having(re), nil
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
	names, err := q.withSisters(ctx, names)
	if err != nil {
		return nil, err
	}
	in, err := q.gatherMetrics(ctx, func(context.Context) (*textList, time.Time, error) { return names, at, nil })
	if err != nil {
		return nil, err
	}
	in.only = true
	l := q.made(in)
	l.large = true
	return l, nil
}

// withSisters adds the other names of the histograms that were found by their endings, as in "…_sum" or "bucket", since these don't have the
// text themselves. Of many histograms that is done for the first ones, and the others are left out.
func (q *listAsk) withSisters(ctx context.Context, names *textList) (*textList, error) {
	re, has, look, alone := containing(q.find), map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, n := range names.texts {
		has[n] = true
	}
	for _, n := range names.texts {
		base, ok := histogramBase(n)
		if !ok || re.MatchString(base) || has[base+"_bucket"] && has[base+"_count"] && has[base+"_sum"] {
			continue
		}
		alone[n] = true
		if look[base+"_sum"] || len(look) < len(histogramEnds)*sistersOf {
			for _, end := range histogramEnds {
				look[base+end] = true
			}
		}
	}
	if len(alone) == 0 {
		return names, nil
	}
	k := q.key("sisters", q.find, q.m.Key())
	if !q.wait && !q.p.kept.has(k, promListAge) {
		return nil, errNotRead
	}
	sisters, _, err := q.exactly(ctx, k, look)
	if err != nil {
		if _, _, ok := q.whyNot(err); !ok {
			return nil, err
		}
		sisters, look = &textList{}, nil // none of these can be told whole
	}
	out := *names
	out.texts = slices.DeleteFunc(slices.Clone(names.texts), func(n string) bool { return alone[n] && !look[n] })
	out.cut = out.cut || sisters.cut || len(out.texts) < len(names.texts)
	out.texts = append(out.texts, sisters.texts...)
	slices.Sort(out.texts)
	out.texts = slices.Compact(out.texts)
	return &out, nil
}

const sistersOf = 100 // histograms

// exactly is which of these names there are. They go to the source as they are, which costs it little.
func (q *listAsk) exactly(ctx context.Context, key string, names map[string]bool) (*textList, time.Time, error) {
	var matches []pulsusdb.MatchQuery
	size := 0
	for _, n := range sortedKeys(names) {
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
	return q.texts(ctx, key, false, matches)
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
	if l := q.latest(); l != nil && l.whole && (!q.wait || q.p.kept.has(q.namesKey(""), promListAge)) {
		return pick(l), nil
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
	in, namesErr := q.gatherMetrics(ctx, func(ctx context.Context) (*textList, time.Time, error) {
		return q.exactly(ctx, q.key("only", strings.Join(sortedKeys(all), "\x00"), q.m.Key()), all)
	})
	if namesErr != nil {
		why, again, ok := q.whyNot(namesErr)
		if !ok {
			return nil, namesErr
		}
		return pick(q.meanwhile(ctx, why, again)), nil
	}
	// A list names a histogram by its base. It is gone if none of its names is there, and only a read without a filter tells.
	for _, n := range q.only {
		base, _ := histogramBase(n)
		there := slices.ContainsFunc(append([]string{""}, histogramEnds...), func(end string) bool { return slices.Contains(in.names.texts, base+end) })
		if !there && !q.narrow && !in.names.cut && in.uses != nil && in.uses.histograms[base] > 0 {
			q.p.kept.put(q.rc.Tenant.Binding.ID, q.absentKey(base), found{})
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
	sure := int64(0)
	for i := range l.items {
		if l.items[i].checked {
			sure++
		}
	}
	out.Total = countOf(sure, is)
	out.Items, out.Next = pageOf(q, l.name, l.items, func(x *listedMetric) api.ListName { return x.wire(l.exact) })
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
	if x.parts != nil && !x.pieces {
		out.Parts = &x.parts
	}
	return out
}
