package gateway

import (
	"context"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

const (
	nameLabel     = "__name__"
	headValues    = 1000 // of a label are read; more are "at least"
	maxHeads      = 12   // labels
	maxHeadValues = 20
	maxHeadCounts = 36      // labels times values: a read each
	stepReads     = 12      // of a search through all labels
	stepLabels    = 200     // looked in, by a read or not
	stepBytes     = 4 << 20 // of their values, looked through
	foundOfLabel  = 10      // in such a search, so that one label doesn't fill the answer
)

// textList is a kept list of names or values, by name. It isn't changed once made.
type textList struct {
	texts    []string
	distinct int      // of them, with those too long to be listed
	cut      bool     // there are more
	partial  bool     // the source said that this is only a part of what it has
	warnings []string // then its words
}

// listOf is the list of a read that asked for limit texts; most of them are listed.
func listOf(r *pulsusdb.ValuesResult, most, limit int) found {
	n := len(r.Values)
	partial := partlyRead(r.Completeness, n, limit)
	vs := slices.DeleteFunc(r.Values, func(v string) bool { return v == "" })
	slices.Sort(vs)
	vs = slices.Compact(vs)
	out := &textList{partial: partial, cut: partial || r.Completeness.Truncated || n >= limit || len(vs) > most}
	if partial {
		out.warnings = r.Completeness.Warnings
	}
	vs = vs[:min(len(vs), most)]
	out.distinct = len(vs)
	size := 0
	for _, v := range vs {
		if len(v) <= promplan.MaxLabelBytes {
			out.texts = append(out.texts, v)
			size += len(v) + keptPerText
		}
	}
	return found{out, size, partial}
}

// apart is what the source said of the list, when it is only a part.
func (l *textList) apart() apart { return apart{l.partial, l.warnings} }

// containing matches the texts with text in them, in any case, as the database would find them.
func containing(text string) *regexp.Regexp {
	return regexp.MustCompile(`(?i)` + regexp.QuoteMeta(text))
}

func (l *textList) having(re *regexp.Regexp) []string {
	var out []string
	for _, t := range l.texts {
		if re.MatchString(t) {
			out = append(out, t)
		}
	}
	return out
}

func (l *textList) bytes() (n int) {
	for _, t := range l.texts {
		n += len(t)
	}
	return n
}

func (q *promAsk) match(selector string, limit int) pulsusdb.MatchQuery {
	out := pulsusdb.MatchQuery{Start: time.UnixMilli(q.s.from), End: time.UnixMilli(q.s.to), Limit: limit}
	if selector != "" {
		out.Match = []string{selector}
	}
	return out
}

func (q *promAsk) key(kind string, parts ...string) string {
	return q.pre + "\x00" + kind + "\x00" + strings.Join(parts, "\x00")
}

// labelNames are the labels of the series that match, without the metric's name.
func (q *promAsk) labelNames(ctx context.Context) (*textList, time.Time, error) {
	return q.list(ctx, q.key("labels", q.m.Key()), func(ctx context.Context) (found, error) {
		return q.readLabelNames(ctx, 0)
	})
}

// readLabelNames is their read; within is its time, 0 that of every small read.
func (q *promAsk) readLabelNames(ctx context.Context, within time.Duration) (found, error) {
	m := q.match(q.m.Selector(nameLabel), maxLimit)
	m.Within = within
	r, err := q.p.a.q.d.PulsusDB.Labels(ctx, q.rc, m)
	if err != nil {
		return found{}, err
	}
	x := listOf(r, maxLimit, maxLimit)
	l := x.v.(*textList)
	if i, ok := slices.BinarySearch(l.texts, nameLabel); ok {
		l.texts = slices.Delete(l.texts, i, i+1)
		l.distinct--
	}
	return x, nil
}

func (q *promAsk) list(ctx context.Context, key string, f func(context.Context) (found, error)) (*textList, time.Time, error) {
	v, at, err := q.once(ctx, key, promListAge, true, f)
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

// names are the metrics that match, or those of them with a part.
func (q *promAsk) names(ctx context.Context, contains string) (*textList, time.Time, error) {
	return q.valuesUnder(ctx, q.m, nameLabel, contains)
}

// values are the first values of a label, or those with a part; its own matchers don't count.
func (q *promAsk) values(ctx context.Context, label, contains string) (*textList, time.Time, error) {
	return q.valuesUnder(ctx, q.m.Without(label), label, contains)
}

func (q *promAsk) valuesKey(m *promplan.Matchers, label, contains string) string {
	return q.key("values", label, contains, m.Key())
}

func (q *promAsk) valuesUnder(ctx context.Context, m *promplan.Matchers, label, contains string) (*textList, time.Time, error) {
	return q.list(ctx, q.valuesKey(m, label, contains), func(ctx context.Context) (found, error) {
		pattern := ""
		if contains != "" {
			pattern = promplan.ContainsPattern(contains)
		}
		return q.readValues(ctx, m, label, pattern, 0)
	})
}

// readValues reads the values of a label under m, those that fit pattern if there is one; within is its time, 0 that of every small read.
func (q *promAsk) readValues(ctx context.Context, m *promplan.Matchers, label, pattern string, within time.Duration) (found, error) {
	most, limit := headValues, headValues+1
	if label == nameLabel {
		most, limit = maxLimit, maxLimit
	}
	var part []promplan.Matcher
	if pattern != "" {
		part = []promplan.Matcher{{Label: label, Op: "=~", Value: pattern}}
	}
	match := q.match(m.Selector(label, part...), limit)
	match.Within = within
	r, err := q.p.a.q.d.PulsusDB.LabelValues(ctx, q.rc, label, match)
	if err != nil {
		return found{}, err
	}
	return listOf(r, most, limit), nil
}

// keptValues is the list of a label that is there already; nil without one.
func (q *promAsk) keptValues(label, contains string) *textList {
	v, _, ok := q.p.kept.get(q.valuesKey(q.m.Without(label), label, contains), promListAge)
	if !ok {
		return nil
	}
	return v.(*textList)
}

// metricCount is a number of metrics; atLeast: there may be more.
type metricCount struct {
	n       int
	atLeast bool
}

// metricsWith is how many metrics have a value of a label, under the other labels' matchers.
func (q *promAsk) metricsWith(ctx context.Context, label, value string) (metricCount, time.Time, error) {
	m := q.m.Without(label)
	v, at, err := q.once(ctx, q.key("count", label, value, m.Key()), promListAge, true, func(ctx context.Context) (found, error) {
		return q.readMetricsWith(ctx, m, label, value, 0)
	})
	if err != nil {
		return metricCount{}, at, err
	}
	return v.(metricCount), at, nil
}

func (q *promAsk) readMetricsWith(ctx context.Context, m *promplan.Matchers, label, value string, within time.Duration) (found, error) {
	match := q.match(m.Selector(nameLabel, promplan.Matcher{Label: label, Op: "=", Value: value}), maxLimit)
	match.Within = within
	r, err := q.p.a.q.d.PulsusDB.LabelValues(ctx, q.rc, nameLabel, match)
	if err != nil {
		return found{}, err
	}
	partial := partlyRead(r.Completeness, len(r.Values), maxLimit)
	return found{metricCount{len(r.Values), partial || len(r.Values) >= maxLimit}, 0, partial}, nil
}

// textIn checks a text of the body.
func textIn(pointer, v string) *reqError {
	return rangeIf(v == "" || len(v) > promplan.MaxLabelBytes, pointer, strings.TrimLeft(pointer, "/")+" must be 1 to 256 bytes")
}

type promListsRequest struct {
	promSelect
	Want     *string `json:"want"`
	Contains *string `json:"contains"`
}

func (p *promReads) serveLists(w http.ResponseWriter, r *http.Request) {
	var req promListsRequest
	contains := ""
	q, ok := p.read(w, r, &req, &req.promSelect, func() *reqError {
		if req.Want == nil {
			return required("want", false)
		}
		e := rangeIf(*req.Want != "names" && *req.Want != "labels", "/want", "want must be names or labels")
		if e == nil && req.Contains != nil {
			contains = *req.Contains
			if e = textIn("/contains", contains); e == nil {
				e = p.reserved(r, "contains", contains)
			}
		}
		return e
	})
	if !ok {
		return
	}
	ctx, cancel := p.within(r)
	defer cancel()
	var l *textList
	var at time.Time
	var err error
	if *req.Want == "labels" {
		l, at, err = q.labelNames(ctx)
	} else {
		l, at, err = q.names(ctx, "")
	}
	if err != nil {
		p.a.refuse(w, r, err)
		return
	}
	names := l.texts
	if contains != "" {
		names = l.having(containing(contains))
		if l.cut && *req.Want == "names" { // a list that was cut is no proof: the database looks behind it
			if l, at, err = q.names(ctx, contains); err != nil {
				p.a.refuse(w, r, err)
				return
			}
			names = l.texts
		}
	}
	p.a.done(r, "prom_lists", q.rc, "names", len(names), "cut", l.cut)
	answerJSON(w, api.PromListsResponse{Names: append([]string{}, names...), AsOf: at.UnixMilli(), Completeness: partly(l.cut, l.warnings...)})
}

type promHeadsRequest struct {
	promSelect
	Labels *[]string `json:"labels"`
	Values *int      `json:"values"`
	Only   *[]string `json:"only"`
}

func (p *promReads) serveLabelHeads(w http.ResponseWriter, r *http.Request) {
	var req promHeadsRequest
	var labels, only []string
	values := 0
	q, ok := p.read(w, r, &req, &req.promSelect, func() (e *reqError) {
		if req.Labels == nil {
			return required("labels", false)
		}
		labels = *req.Labels
		if values, e = intIn("values", req.Values, 0, maxHeadValues, 3); e == nil {
			e = rangeIf(len(labels) == 0 || len(labels) > maxHeads, "/labels", "1 to 12 labels")
		}
		if e == nil && req.Only != nil {
			only, values = *req.Only, 0
			e = rangeIf(len(only) == 0 || len(only) > maxHeadValues || len(labels) != 1, "/only", "only takes 1 to 20 values of one label")
		}
		if e == nil {
			e = rangeIf(len(labels)*values > maxHeadCounts, "/values", "at most 36 values of all labels together")
		}
		for i, l := range labels {
			e = firstError(e, textIn("/labels/"+strconv.Itoa(i), l), p.reserved(r, "labels", l))
		}
		for i, v := range only {
			e = firstError(e, textIn("/only/"+strconv.Itoa(i), v), p.reserved(r, "only", v))
		}
		return e
	})
	if !ok {
		return
	}
	ctx, cancel := p.within(r)
	defer cancel()
	type item struct {
		label   int
		value   string
		metrics *metricCount
		read    time.Time
	}
	lists, times, errs := make([]*textList, len(labels)), make([]time.Time, len(labels)), make([]error, len(labels))
	q.each(ctx, len(labels), func(ctx context.Context, i int) bool {
		lists[i], times[i], errs[i] = q.values(ctx, labels[i], "")
		return errs[i] != nil && ends(errs[i])
	})
	out := api.PromLabelHeadsResponse{Labels: make([]api.PromLabelHead, len(labels))}
	var asOf oldest
	var items []*item
	var warnings said
	var failed error
	read, stopped := 0, false
	for i, name := range labels {
		h := api.PromLabelHead{Name: name, Items: []api.PromLabelHeadValue{}}
		if l := lists[i]; l != nil {
			read++
			asOf.add(times[i])
			h.Distinct, h.Capped = l.distinct, l.cut
			warnings.add(l)
			of := only
			if of == nil {
				of = l.texts[:min(values, len(l.texts))]
			}
			for _, v := range of {
				items = append(items, &item{label: i, value: v})
			}
		} else {
			yes := true
			h.Failed = &yes
			if errs[i] != nil {
				failed = errs[i]
				stopped = stopped || ends(errs[i])
			}
		}
		out.Labels[i] = h
	}
	if read == 0 {
		if failed == nil {
			failed = pulsusdb.NewError(pulsusdb.KindTimeout)
		}
		p.a.refuse(w, r, failed)
		return
	}
	if !stopped {
		q.each(ctx, len(items), func(ctx context.Context, i int) bool {
			n, at, err := q.metricsWith(ctx, labels[items[i].label], items[i].value)
			if err != nil {
				return ends(err)
			}
			items[i].metrics, items[i].read = &n, at
			return false
		})
	}
	if r.Context().Err() != nil {
		return
	}
	missing := len(labels) - read
	for _, x := range items {
		v := api.PromLabelHeadValue{Value: x.value}
		if x.metrics == nil {
			missing++
		} else {
			asOf.add(x.read)
			if v.Metrics = &x.metrics.n; x.metrics.atLeast {
				v.AtLeast = &x.metrics.atLeast
			}
		}
		h := &out.Labels[x.label]
		h.Items = append(h.Items, v)
	}
	out.AsOf, out.Completeness = asOf.ms(p.a.q.now()), partly(missing > 0, warnings.said...)
	p.a.done(r, "prom_label_heads", q.rc, "labels", len(labels), "values", len(items), "missing", missing)
	answerJSON(w, out)
}

type promValuesRequest struct {
	promSelect
	Contains *string `json:"contains"`
	Label    *string `json:"label"`
	After    *int    `json:"after"`
	Limit    *int    `json:"limit"`
}

func (p *promReads) serveValues(w http.ResponseWriter, r *http.Request) {
	var req promValuesRequest
	after, limit := 0, 0
	q, ok := p.read(w, r, &req, &req.promSelect, func() (e *reqError) {
		if req.Contains == nil {
			return required("contains", false)
		}
		if limit, e = intIn("limit", req.Limit, 1, 500, 100); e == nil && req.After != nil {
			after = *req.After
			e = rangeIf(after < 0 || after > 0 && req.Label != nil, "/after", "after must be at least 0, and is for a search without label")
		}
		if e == nil && req.Label != nil {
			e = firstError(textIn("/label", *req.Label), p.reserved(r, "label", *req.Label))
		}
		return firstError(e, textIn("/contains", *req.Contains), p.reserved(r, "contains", *req.Contains))
	})
	if !ok {
		return
	}
	ctx, cancel := p.within(r)
	defer cancel()
	var out api.PromValueSearchResponse
	var err error
	if req.Label != nil {
		out, err = q.searchLabel(ctx, *req.Label, *req.Contains, limit)
	} else {
		out, err = q.searchAll(ctx, *req.Contains, after, limit)
	}
	if err != nil {
		p.a.refuse(w, r, err)
		return
	}
	if r.Context().Err() != nil {
		return
	}
	p.a.done(r, "prom_values", q.rc, "found", len(out.Found), "searched", out.Searched, "of", out.Of)
	answerJSON(w, out)
}

// said collects the warnings of the source, each once.
type said struct{ said []string }

func (s *said) add(l *textList) { s.texts(l.warnings) }

func (s *said) texts(warnings []string) {
	for _, w := range warnings {
		if len(s.said) < maxPatternMessages && !slices.Contains(s.said, w) {
			s.said = append(s.said, w)
		}
	}
}

// searchLabel finds any value of a label. A list of it that is whole has them all; otherwise the database looks.
func (q *promAsk) searchLabel(ctx context.Context, label, contains string, limit int) (api.PromValueSearchResponse, error) {
	out := api.PromValueSearchResponse{Found: []api.PromFoundValue{}, Searched: 1, Of: 1}
	part := contains
	if whole := q.keptValues(label, ""); whole != nil && !whole.cut {
		part = ""
	}
	l, at, err := q.values(ctx, label, part)
	if err != nil {
		return out, err
	}
	texts := l.texts
	if part == "" {
		texts = l.having(containing(contains))
	}
	for _, v := range texts[:min(limit, len(texts))] {
		out.Found = append(out.Found, api.PromFoundValue{Label: label, Value: v})
	}
	out.More = l.cut || len(texts) > limit
	out.AsOf, out.Completeness = at.UnixMilli(), partly(l.cut, l.warnings...)
	return out, nil
}

// searchAll looks through the labels by name, from the one at after on. It is one run for all who ask the same. What it may
// cost is bounded for a step: 12 reads, and 200 lists and 4 MiB of their texts, read or kept. Looking through them is
// work as a read is, so that it has a place of the same quarter, and ends when nobody waits for it.
func (q *promAsk) searchAll(ctx context.Context, contains string, after, limit int) (api.PromValueSearchResponse, error) {
	k := q.key("search", contains, strconv.Itoa(after), strconv.Itoa(limit), q.m.Key())
	v, err := q.p.a.run(ctx, k, func(ctx context.Context) (any, error) { return q.search(ctx, contains, after, limit) })
	if err != nil {
		return api.PromValueSearchResponse{}, tooLateOr(ctx, err)
	}
	return v.(api.PromValueSearchResponse), nil
}

// searched is a label of a step.
type searched struct {
	list    *textList // nil: not read
	matches bool      // of list are all what is looked for: the database looked
	at      time.Time
	err     error
	done    bool // the search goes on behind it, with a list or without
}

func (q *promAsk) search(ctx context.Context, contains string, after, limit int) (api.PromValueSearchResponse, error) {
	out := api.PromValueSearchResponse{Found: []api.PromFoundValue{}}
	reads := stepReads
	if !q.p.kept.has(q.key("labels", q.m.Key()), promListAge) {
		reads--
	}
	all, at, err := q.labelNames(ctx)
	if err != nil {
		return out, err
	}
	after = min(after, len(all.texts))
	left := all.texts[after:]
	step := left[:min(len(left), stepLabels)]
	seen := q.readStep(ctx, step, contains, reads)
	if len(step) > 0 && !seen[0].done {
		if err := seen[0].err; err != nil {
			return out, err
		}
		return out, pulsusdb.NewError(pulsusdb.KindTimeout)
	}
	err = q.t.read(ctx, func() error { return q.lookThrough(ctx, &out, left, seen, contains, after == 0, limit) })
	if err != nil {
		return out, err
	}
	var asOf oldest
	var warnings said
	asOf.add(at)
	warnings.add(all)
	skipped := 0
	for _, x := range seen[:out.Searched] {
		if x.list == nil {
			skipped++
			continue
		}
		asOf.add(x.at)
		warnings.add(x.list)
	}
	out.Searched, out.Of = after+out.Searched, len(all.texts)
	out.AsOf, out.Completeness = asOf.ms(q.p.a.q.now()), partly(skipped > 0 || all.cut, warnings.said...)
	return out, nil
}

// readStep gets the lists of labels, by at most reads new ones. A label that can't be read for a reason of its own is
// passed over, or the search would never get behind it.
func (q *promAsk) readStep(ctx context.Context, labels []string, contains string, reads int) []searched {
	seen := make([]searched, len(labels))
	budget := make(chan struct{}, reads)
	for range reads {
		budget <- struct{}{}
	}
	// list is the label's list, by a read of the budget if it has to be; false: there is none left.
	list := func(ctx context.Context, x *searched, label, contains string) (*textList, bool) {
		if q.keptValues(label, contains) == nil {
			select {
			case <-budget:
			default:
				return nil, false
			}
		}
		l, at, err := q.values(ctx, label, contains)
		x.at, x.err = at, err
		return l, true
	}
	q.each(ctx, len(labels), func(ctx context.Context, i int) (stop bool) {
		x := &seen[i]
		l, ok := list(ctx, x, labels[i], "")
		if ok && x.err == nil && l.cut {
			l, ok = list(ctx, x, labels[i], contains)
			x.matches = true
		}
		if !ok || x.err != nil && (ends(x.err) || ctx.Err() != nil) {
			return true
		}
		x.list, x.done = l, true
		return false
	})
	return seen
}

// lookThrough finds the matches in the lists of a step, which begins at the first of labels, and sets how many labels were
// looked in. It ends before a label whose matches have no room any more, so that the next step begins with it. The first
// step then also looks into other lists that are there, which don't count as looked in.
func (q *promAsk) lookThrough(ctx context.Context, out *api.PromValueSearchResponse, labels []string, seen []searched, contains string, first bool, limit int) error {
	re, bytes, lists := containing(contains), 0, 0
	matches := func(l *textList) []string {
		n := l.bytes()
		bytes, lists = bytes+n, lists+1
		q.p.looked.Add(int64(n))
		return l.having(re)
	}
	add := func(label string, texts []string) {
		for _, v := range texts {
			out.Found = append(out.Found, api.PromFoundValue{Label: label, Value: v})
		}
	}
	for i := range seen {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		x := &seen[i]
		if !x.done || bytes >= stepBytes {
			break
		}
		if x.list != nil {
			texts := x.list.texts
			if !x.matches {
				texts = matches(x.list)
			}
			n := min(len(texts), foundOfLabel)
			if room := limit - len(out.Found); n > room {
				if room < limit {
					out.More = true
					return nil
				}
				n = room // the answer has room for this one label only, and not for all of it
			}
			add(labels[i], texts[:n])
			out.More = out.More || x.matches && x.list.cut || n < len(texts)
		}
		out.Searched++
	}
	if !first {
		return nil
	}
	for _, label := range labels[out.Searched:] {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if bytes >= stepBytes || lists >= stepLabels || len(out.Found) == limit {
			break
		}
		if l := q.keptValues(label, ""); l != nil {
			texts := matches(l)
			add(label, texts[:min(len(texts), foundOfLabel, limit-len(out.Found))])
		}
	}
	return nil
}
