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
	said             bool // the source has told its type
}

func (x *listedMetric) place() listPlace {
	return listPlace{Uses: x.uses, Series: x.series, Name: x.name}
}

func (x *listedMetric) has(f func(string) bool) bool {
	return f(x.name) || slices.ContainsFunc(x.parts, f)
}

// metricList is a list of metrics, or what there is of one. It isn't changed once made, and several may have the same entries.
type metricList struct {
	items  []*listedMetric // in the order of listPlace
	whole  bool
	why    api.ListReason // not whole: why, where that isn't only its length
	again  time.Time      // when asking again may help
	window stretch
	at     time.Time
	exact  bool // the window reaches until now, as do the numbers of series, which are all there
	large  bool // it is what a search found in a list that isn't whole
	typed  bool // all types and descriptions are known that there are
	unsaid bool // some weren't read, and may be at another time
	loose  bool // it is by types or descriptions, and not all of these are known, so others may fit
	miss   []api.ListMissing
	name   string // made from its entries
	parts         // what the source said of its reads
}

func (l *metricList) size() (n int) {
	for _, x := range l.items {
		n += 130 + len(x.name) + len(x.help) + len(x.unit)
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
	if q.after != nil { // the list that the page before was of, if it is kept
		if l := q.load(q.pagesKey(q.after.List)); l != nil {
			return l, nil, nil
		}
	}
	if q.only != nil {
		l, err := q.certain(ctx)
		if err != nil {
			return nil, nil, err
		}
		return q.ofTypes(l), nil, nil
	}
	l, err := q.base(ctx)
	if err != nil {
		return nil, nil, err
	}
	l = q.present(l)
	if q.find != "" {
		re := containing(q.find) // plain text in any case, as the source's own pattern finds it
		short := utf8.RuneCountInString(q.find) < findFewest
		switch {
		case l.whole || short && !q.wait:
			l = l.having(re)
		case short:
			return nil, fieldError("/find", "lists.find_short", "there are too many metrics to look for fewer than 3 letters"), nil
		default:
			if l, err = q.search(ctx, l, re); err != nil {
				return nil, nil, err
			}
		}
		slices.SortStableFunc(l.items, func(a, b *listedMetric) int {
			return cmp.Compare(insideOf(a.name, q.find), insideOf(b.name, q.find))
		})
		l.name = nameOf(l.items)
	}
	l = q.ofTypes(l)
	if len(l.items) > q.limit {
		q.store(q.pagesKey(l.name), l)
	}
	return l, nil, nil
}

// ofTypes is l with the metrics of q.types alone.
func (q *listAsk) ofTypes(l *metricList) *metricList {
	if q.types == nil {
		return l
	}
	out := *l
	out.items = slices.DeleteFunc(slices.Clone(l.items), func(x *listedMetric) bool { return !slices.Contains(q.types, string(x.kind)) })
	out.name, out.loose = nameOf(out.items), l.loose || !l.typed
	return &out
}

// having is l with what has the text in one of its names or, where all there is can be looked through, in its description.
func (l *metricList) having(re *regexp.Regexp) *metricList {
	out := *l
	out.items = nil
	described := l.whole && !l.large
	out.loose = described && !l.typed
	for _, x := range l.items {
		if x.has(re.MatchString) || described && re.MatchString(x.help) {
			out.items = append(out.items, x)
		}
	}
	return &out
}

// nameOf is a name that only the same entries have, at any server.
func nameOf(items []*listedMetric) string {
	h := sha256.New()
	for _, x := range items {
		_, _ = fmt.Fprintln(h, *x)
	}
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil)[:12])
}

// pagesKey is that of a list whose pages somebody goes through.
func (q *listAsk) pagesKey(name string) string {
	return q.key("pages", q.find, q.m.Key(), strconv.FormatBool(q.uses), strings.Join(q.types, ","), name)
}

// store keeps l under k. Its entries are kept once for all lists that have them, which differ in their time and state.
func (q *listAsk) store(k string, l *metricList) {
	b, state := &q.p.lists.built, *l
	state.items = nil
	b.put(q.rc.Tenant.Binding.ID, key(q.rc, "entries", l.name), found{v: l.items, size: l.size()})
	b.put(q.rc.Tenant.Binding.ID, k, found{v: &state, size: keptOverhead})
}

// load is the list under k; nil: it isn't kept, or its entries aren't.
func (q *listAsk) load(k string) *metricList {
	b := &q.p.lists.built
	state, _, ok := b.get(k, promStartOldest)
	if !ok {
		return nil
	}
	l := *state.(*metricList)
	items, _, ok := b.get(key(q.rc, "entries", l.name), promStartOldest)
	if !ok {
		return nil
	}
	l.items = items.([]*listedMetric)
	return &l
}

// present is l without what only boards know and a read has shown to be gone.
func (q *listAsk) present(l *metricList) *metricList {
	gone := func(x *listedMetric) bool { return !x.checked && q.p.kept.has(q.absentKey(x.name), promListAge) }
	if l.whole || !slices.ContainsFunc(l.items, gone) {
		return l
	}
	out := *l
	out.items = slices.DeleteFunc(slices.Clone(l.items), gone)
	out.name = nameOf(out.items)
	return &out
}

// base is the list without a text that is looked for. It is made from what is kept of each read, for up to an hour, while what is older than
// five minutes is read anew; who comes first waits for these reads.
func (q *listAsk) base(ctx context.Context) (*metricList, error) {
	names := func(ctx context.Context) error { _, _, err := q.names(ctx, ""); return err }
	has := func(age time.Duration) bool {
		return !slices.ContainsFunc([]string{q.namesKey(""), key(q.rc, aboutKey), key(q.rc, countsKey)}, func(k string) bool { return !q.p.kept.has(k, age) })
	}
	var late error
	var miss []api.ListMissing
	switch {
	case !q.wait:
		late = cmp.Or(q.pause(q.namesKey("")), errNotRead)
	case has(promListAge):
	case has(promStartOldest):
		if q.p.mayRenew(q.key("metrics", q.m.Key()), q.p.a.q.now()) {
			// Each read waits itself, so it goes on when the one who asked has gone.
			go func() { _, _ = q.gatherMetrics(context.WithoutCancel(ctx), names) }()
		}
	default:
		miss, late = q.gatherMetrics(ctx, names)
	}
	in, from := q.hand(ctx), q
	in.miss = append(in.miss, miss...)
	v, at, ok := q.p.kept.get(q.namesKey(""), promStartOldest)
	if !ok { // the hour before stands in
		if v, at, ok = q.p.kept.get(q.before().namesKey(""), promStartOldest); ok {
			from = q.before()
		}
	}
	if ok {
		in.named(v.(*textList), at)
	}
	l, err := from.madeOnce(ctx, in)
	if err != nil || ok && from == q {
		return l, err
	}
	why, again, known := q.whyNot(cmp.Or(late, errNotRead))
	if !known {
		return nil, late
	}
	return l.but(why, again), nil
}

const aboutKey, countsKey = "prom metadata", "prom series" // of what is known about all metrics, which other routes read too

// hand is what is known about all metrics, without a read.
func (q *listAsk) hand(ctx context.Context) *metricParts {
	in := &metricParts{unsaid: true}
	if v, at, ok := q.p.kept.get(key(q.rc, countsKey), promStartOldest); ok {
		x := v.(*seriesOfMetrics)
		in.counts, in.some = x.of, x.apart.is
		in.add(at, x.apart)
	}
	if v, at, ok := q.p.kept.get(key(q.rc, aboutKey), promStartOldest); ok {
		x := v.(*aboutMetrics)
		in.about, in.typed, in.unsaid = x.of, !x.cut, x.apart.is
		in.add(at, x.apart)
	}
	if q.uses {
		var err error
		if in.uses, err = q.promAsk.uses(ctx); err != nil {
			in.miss = append(in.miss, api.ListMissingUses)
		} else if _, at, ok := q.p.kept.get(key(q.rc, "prom uses"), promStartOldest); ok {
			in.each = append(in.each, at.UnixNano()) // boards aren't the source's, so they make the list no older
		}
	}
	return in
}

// madeOnce is made for all who ask for the same at the time, and kept as long as nothing in it is read anew. Without names it is one for all
// times that reach until now.
func (q *listAsk) madeOnce(ctx context.Context, in *metricParts) (*metricList, error) {
	names := ""
	if in.names != nil {
		names = q.namesKey("")
	}
	k := key(q.rc, "made", names, q.m.Key(), fmt.Sprint(in.each, in.counts != nil, in.about != nil, in.uses != nil, q.untilNow()))
	l := q.load(k)
	if l == nil {
		v, err := q.p.a.run(ctx, k, func(context.Context) (any, error) {
			l := q.made(in)
			q.store(k, l)
			return l, nil
		})
		if err != nil {
			return nil, tooLateOr(ctx, err)
		}
		l = v.(*metricList)
	}
	out := *l
	out.window, out.miss = q.window, in.miss
	return &out, nil
}

// untilNow reports whether the window reaches until now.
func (q *listAsk) untilNow() bool { return q.window.to >= q.p.a.q.now().UnixMilli() }

// metricParts are what a list is made from.
type metricParts struct {
	names  *textList // nil: not read
	counts map[string]int64
	about  map[string]pulsusdb.MetricMetadata
	uses   *boardUses
	at     oldest
	each   []int64 // when each was read
	miss   []api.ListMissing
	only   bool           // the names of q.only
	found  *regexp.Regexp // the names are those that fit it
	some   bool           // of the series only some were counted
	typed  bool           // about is all there is
	unsaid bool           // it wasn't read, or is a part
	parts
}

func (in *metricParts) add(at time.Time, of apart) {
	in.at.add(at)
	in.each = append(in.each, at.UnixNano())
	in.parts.add(of)
}

func (in *metricParts) named(names *textList, at time.Time) {
	in.names = names
	in.add(at, names.apart())
}

// partsKnown reports whether all names of a histogram are known: where the source was asked for each, where a search found one by its base,
// and as far as a list goes that was cut.
func (in *metricParts) partsKnown(base string) bool {
	switch {
	case in.only:
		return true
	case in.names == nil || in.names.partial:
		return false
	case in.found != nil:
		return !in.names.cut && in.found.MatchString(base)
	}
	return !in.names.cut || len(in.names.texts) > 0 && base+"_sum" <= in.names.texts[len(in.names.texts)-1]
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
	v, at, err := q.listRead(ctx, &q.p.kept, key, promListAge, listWay{long: long, names: true}, func(ctx context.Context) (found, error) {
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
		l := x.v.(*textList)
		if len(all.Values) == maxLimit && !all.Completeness.Truncated {
			l.cut = l.partial
		}
		if long {
			go q.sampleAgain(context.WithoutCancel(ctx), l.texts)
		}
		return x, nil
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

// gatherMetrics reads names, and beside them what is known about all metrics, so that it is kept. What is still not known then is missing.
func (q *listAsk) gatherMetrics(ctx context.Context, names func(context.Context) error) (miss []api.ListMissing, late error) {
	miss, late = q.inTime(ctx, names, []listPart{
		{api.ListMissingTypes, func(ctx context.Context) error { _, _, err := q.metadata(ctx); return err }},
		{api.ListMissingSeries, func(ctx context.Context) error { _, _, err := q.seriesCounts(ctx); return err }},
	})
	miss = slices.DeleteFunc(miss, func(x api.ListMissing) bool {
		return q.p.kept.has(key(q.rc, map[api.ListMissing]string{api.ListMissingTypes: aboutKey, api.ListMissingSeries: countsKey}[x]), promStartOldest)
	})
	return miss, late
}

// inTime is beside for who has an answer before their own time is over, whatever is late.
func (q *listAsk) inTime(ctx context.Context, first func(context.Context) error, parts []listPart) (miss []api.ListMissing, late error) {
	whole := ctx
	ctx, cancel := context.WithTimeout(ctx, q.p.a.within*9/10)
	defer cancel()
	miss = q.beside(ctx, func(ctx context.Context) { late = first(ctx) }, parts)
	if _, _, ok := q.whyNot(late); late != nil && !ok && ctx.Err() != nil && whole.Err() == nil {
		late = errGoesOn
	}
	return miss, late
}

// made makes the list from its parts.
func (q *listAsk) made(in *metricParts) *metricList {
	now := q.untilNow()
	l := &metricList{window: q.window, at: cmp.Or(in.at.at, q.p.a.q.now()), miss: in.miss, exact: now && !in.some, whole: in.names != nil && !in.names.cut,
		large: in.found != nil, typed: in.typed, unsaid: in.unsaid, parts: in.parts}
	checked := map[string]bool{} // all names there are to list, and whether they are in the window for sure
	if in.names != nil {
		for _, n := range in.names.texts {
			checked[n] = true
		}
	}
	if !l.whole && !q.narrow && !in.only && in.found == nil {
		for n := range in.counts {
			checked[n] = checked[n] || now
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
	// histogram are the names there are of the histogram that n is of. Where its buckets may be there without being known, its type tells.
	histogram := func(n string) (base string, names []string) {
		base, _ = histogramBase(n)
		buckets := base + histogramEnds[0]
		if _, ok := checked[buckets]; ok && types.of(buckets) != promplan.MetricHistogram || !ok && (in.partsKnown(base) || types.said[base] != promplan.MetricHistogram) {
			return n, nil
		}
		for _, end := range append([]string{""}, histogramEnds...) {
			if _, ok := checked[base+end]; ok {
				names = append(names, base+end)
			}
		}
		return base, names
	}
	for n, sure := range checked {
		x := &listedMetric{name: n, series: -1, checked: sure}
		of := n // the name that tells its type and its number of series
		if base, names := histogram(n); names != nil {
			if n != names[0] {
				continue // it is in one entry with the others
			}
			x.name, x.parts, x.pieces, of = base, names, !in.partsKnown(base), base+histogramEnds[0]
			for _, p := range names {
				x.checked = x.checked || checked[p]
			}
		}
		x.kind, x.said = api.ListMetricType(types.of(of)), promplan.FamilyOf(of, types.all) != ""
		if m, ok := in.about[promplan.FamilyOf(of, types.said)]; ok {
			x.help, x.unit = m.Help, m.Unit
		}
		if c, ok := in.counts[of]; ok {
			x.series = c
		}
		if in.uses != nil {
			if x.uses = in.uses.metrics[n]; x.parts != nil {
				x.uses = in.uses.histograms[x.name]
			}
		}
		l.items = append(l.items, x)
	}
	l.sort()
	l.name = nameOf(l.items)
	return l
}

func (l *metricList) sort() {
	slices.SortFunc(l.items, func(a, b *listedMetric) int { return a.place().compare(b.place()) })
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
	// named is the list of the names that were found, with what is known about them.
	named := func(names *textList, at time.Time) *metricList {
		var miss []api.ListMissing
		if q.wait {
			miss, _ = q.gatherMetrics(ctx, func(context.Context) error { return nil })
		}
		in := q.hand(ctx)
		in.found, in.miss = re, append(in.miss, miss...)
		in.named(names, at)
		return q.made(in).having(re)
	}
	for i := range q.find + "." { // its own answer, or a whole one to a part of the text, which has them all
		if utf8.RuneCountInString(q.find[:i]) < findFewest {
			continue
		}
		if v, at, ok := q.p.kept.get(q.namesKey(q.find[:i]), promListAge); ok && (i == len(q.find) || !v.(*textList).cut) {
			return named(v.(*textList), at), nil
		}
	}
	if !q.wait {
		return hand.but(api.ListReasonReading, time.Time{}), nil
	}
	names, at, err := q.names(ctx, q.find)
	if err == nil {
		return named(names, at), nil
	}
	why, again, ok := q.whyNot(err)
	if !ok {
		return nil, err
	}
	hand = hand.but(why, again)
	if !slices.ContainsFunc(hand.items, func(x *listedMetric) bool { return x.checked && x.name == q.find }) {
		one := *q
		one.only = []string{q.find}
		if l, err := one.certain(ctx); err == nil && len(l.items) > 0 {
			hand.items = slices.DeleteFunc(hand.items, func(x *listedMetric) bool { return x.name == l.items[0].name })
			hand.items = append(hand.items, l.items...)
			hand.sort()
		}
	}
	return hand, nil
}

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
	pick := func(l *metricList, err error) (*metricList, error) {
		if err != nil {
			return nil, err
		}
		out := *l
		out.items = nil
		for _, x := range l.items {
			if x.has(func(n string) bool { return slices.Contains(q.only, n) }) {
				out.items = append(out.items, x)
			}
		}
		return &out, nil
	}
	if v, _, ok := q.p.kept.get(q.namesKey(""), promListAge); ok && !v.(*textList).cut || !q.wait {
		return pick(q.base(ctx))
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
	var names *textList
	var at time.Time
	miss, late := q.gatherMetrics(ctx, func(ctx context.Context) (err error) {
		names, at, err = q.exactly(ctx, q.key("only", strings.Join(sortedKeys(all), "\x00"), q.m.Key()), all)
		return err
	})
	if late != nil {
		why, again, ok := q.whyNot(late)
		if !ok {
			return nil, late
		}
		hand := *q
		hand.wait = false
		l, err := pick(hand.base(ctx))
		if err != nil {
			return nil, err
		}
		return l.but(why, again), nil
	}
	in := q.hand(ctx)
	in.only, in.miss = true, append(in.miss, miss...)
	in.named(names, at)
	// A list names a histogram by its base. It is gone if none of its names is there, and only a read without a filter tells.
	for _, n := range q.only {
		base, _ := histogramBase(n)
		there := slices.ContainsFunc(append([]string{""}, histogramEnds...), func(end string) bool { return slices.Contains(names.texts, base+end) })
		if !there && !q.narrow && !names.cut && in.uses != nil && in.uses.histograms[base] > 0 {
			q.p.kept.put(q.rc.Tenant.Binding.ID, q.absentKey(base), found{})
			q.p.kept.put(q.rc.Tenant.Binding.ID, q.absentKey(n), found{})
		}
	}
	return pick(q.made(in), nil)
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
	namesWhole := l.whole
	if l.loose {
		why, again := l.why, l.again
		if l.whole && l.unsaid {
			why, again, _ = q.whyNot(cmp.Or(q.pause(key(q.rc, aboutKey)), errNotRead))
		}
		l = l.but(why, again)
	}
	out := api.ListNamesResponse{Items: []api.ListName{}, Listed: api.ListListedAll, MinFind: 1, Basis: api.ListBasis{Of: api.ListBasisOfSource}, AsOf: l.at.UnixMilli(),
		Window: &api.ListWindow{From: l.window.from, To: l.window.to}, Missing: q.missing(l.miss),
		Completeness: partly(!l.whole || l.partial, l.said.said...)}
	is := api.ListCountIsExact
	if !l.whole {
		out.Listed, is = api.ListListedSome, api.ListCountIsAtLeast
		if l.why != "" {
			out.Reason = &l.why
		}
	}
	if q.only == nil && (!namesWhole || l.large) {
		out.MinFind = findFewest
	}
	if !l.again.IsZero() {
		ms := l.again.UnixMilli()
		out.RetryAt = &ms
	}
	sure := int64(0)
	for _, x := range l.items {
		if x.checked && (!l.loose || q.types == nil || x.said) { // a type that is guessed may be wrong
			sure++
		}
	}
	if out.Total = countOf(sure, is); l.loose && sure == 0 {
		out.Total = nil
	}
	if l.unsaid && !slices.Contains(out.Missing, api.ListMissingTypes) {
		out.Missing = append(out.Missing, api.ListMissingTypes)
	}
	out.Changed = q.changed(l.name)
	out.Items, out.Next = pageOf(q, l.name, l.items, (*listedMetric).place, func(x *listedMetric) api.ListName { return x.wire(l.exact) })
	return out
}

// missing is what couldn't be read about the entries.
func (q *listAsk) missing(miss []api.ListMissing) []api.ListMissing {
	out := append([]api.ListMissing{}, miss...)
	if q.unsure {
		out = append(out, api.ListMissingUses)
	}
	return out
}

// insideOf is 1 for a name that has text, but doesn't begin with it.
func insideOf(name, text string) int {
	if len(name) >= len(text) && strings.EqualFold(name[:len(text)], text) {
		return 0
	}
	return 1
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
