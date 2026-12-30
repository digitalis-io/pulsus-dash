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
	distinct int  // of them, with those too long to be listed
	cut      bool // there are more
}

func listOf(vs []string, most int, truncated bool) (*textList, int) {
	vs = slices.DeleteFunc(vs, func(v string) bool { return v == "" })
	slices.Sort(vs)
	vs = slices.Compact(vs)
	out := &textList{cut: truncated || len(vs) > most}
	vs = vs[:min(len(vs), most)]
	out.distinct = len(vs)
	size := 0
	for _, v := range vs {
		if len(v) <= promplan.MaxLabelBytes {
			out.texts = append(out.texts, v)
			size += len(v) + keptPerText
		}
	}
	return out, size
}

// having are the texts of l with text in them, in any case, as the database would find them.
func (l *textList) having(text string) []string {
	re := regexp.MustCompile(`(?i)` + regexp.QuoteMeta(text))
	var out []string
	for _, t := range l.texts {
		if re.MatchString(t) {
			out = append(out, t)
		}
	}
	return out
}

func (p *promReads) look(l *textList) {
	for _, t := range l.texts {
		p.looked.Add(int64(len(t)))
	}
}

// but are the matchers that aren't about label.
func (q *promAsk) but(label string) []promplan.Matcher {
	return slices.DeleteFunc(slices.Clone(q.sel.Matchers), func(m promplan.Matcher) bool { return m.Label == label })
}

func (q *promAsk) match(selector string, limit int) pulsusdb.MatchQuery {
	out := pulsusdb.MatchQuery{Start: time.UnixMilli(q.s.from), End: time.UnixMilli(q.s.to), Limit: limit}
	if selector != "" {
		out.Match = []string{selector}
	}
	return out
}

func (q *promAsk) key(kind string, parts ...string) string {
	return key(q.rc, "prom "+kind, append(parts, q.s.key())...)
}

// labelNames are the labels of the series that match, without the metric's name.
func (q *promAsk) labelNames(ctx context.Context) (*textList, time.Time, error) {
	k, selector := q.labelNamesKey()
	v, at, err := q.once(ctx, k, promListAge, true, func(ctx context.Context) (any, int, error) {
		r, err := q.p.a.q.d.PulsusDB.Labels(ctx, q.rc, q.match(selector, maxLimit))
		if err != nil {
			return nil, 0, err
		}
		cut := r.Completeness.Truncated || len(r.Values) >= maxLimit
		l, size := listOf(slices.DeleteFunc(r.Values, func(n string) bool { return n == nameLabel }), maxLimit, cut)
		return l, size, nil
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

func (q *promAsk) labelNamesKey() (key, selector string) {
	selector = promplan.Selector(q.sel.Matchers, q.sel.Filters, nameLabel)
	return q.key("labels", selector), selector
}

func (q *promAsk) valuesKey(ms []promplan.Matcher, label, contains string) (key, selector string) {
	if contains != "" {
		ms = append(slices.Clone(ms), promplan.Matcher{Label: label, Op: "=~", Value: promplan.ContainsPattern(contains)})
	}
	selector = promplan.Selector(ms, q.sel.Filters, label)
	return q.key("values", label, selector), selector
}

// names are the metrics that match, or those of them with a part.
func (q *promAsk) names(ctx context.Context, contains string) (*textList, time.Time, error) {
	return q.list(ctx, q.sel.Matchers, nameLabel, contains)
}

// values are the first values of a label, or those with a part; its own matchers don't count.
func (q *promAsk) values(ctx context.Context, label, contains string) (*textList, time.Time, error) {
	return q.list(ctx, q.but(label), label, contains)
}

func (q *promAsk) list(ctx context.Context, ms []promplan.Matcher, label, contains string) (*textList, time.Time, error) {
	k, selector := q.valuesKey(ms, label, contains)
	v, at, err := q.once(ctx, k, promListAge, true, func(ctx context.Context) (any, int, error) {
		most, limit := headValues, headValues+1
		if label == nameLabel {
			most, limit = maxLimit, maxLimit
		}
		r, err := q.p.a.q.d.PulsusDB.LabelValues(ctx, q.rc, label, q.match(selector, limit))
		if err != nil {
			return nil, 0, err
		}
		l, size := listOf(r.Values, most, r.Completeness.Truncated || len(r.Values) >= limit)
		return l, size, nil
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*textList), at, nil
}

// keptValues is the list of a label that is there already; nil without one.
func (q *promAsk) keptValues(label, contains string) *textList {
	k, _ := q.valuesKey(q.but(label), label, contains)
	v, _, ok := q.p.kept.get(k, promListAge)
	if !ok {
		return nil
	}
	return v.(*textList)
}

// metricsWith is how many metrics have a value of a label, under the other labels' matchers.
func (q *promAsk) metricsWith(ctx context.Context, label, value string) (int, time.Time, error) {
	selector := promplan.Selector(append(q.but(label), promplan.Matcher{Label: label, Op: "=", Value: value}), q.sel.Filters, nameLabel)
	v, at, err := q.once(ctx, q.key("count", selector), promListAge, true, func(ctx context.Context) (any, int, error) {
		r, err := q.p.a.q.d.PulsusDB.LabelValues(ctx, q.rc, nameLabel, q.match(selector, maxLimit))
		if err != nil {
			return nil, 0, err
		}
		return len(r.Values), 0, nil
	})
	if err != nil {
		return 0, at, err
	}
	return v.(int), at, nil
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
		names = l.having(contains)
		if l.cut && *req.Want == "names" { // a list that was cut is no proof: the database looks behind it
			if l, at, err = q.names(ctx, contains); err != nil {
				p.a.refuse(w, r, err)
				return
			}
			names = l.texts
		}
	}
	p.a.done(r, "prom_lists", q.rc, "names", len(names), "cut", l.cut)
	answerJSON(w, api.PromListsResponse{Names: append([]string{}, names...), AsOf: at.UnixMilli(), Completeness: partly(l.cut)})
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
		metrics *int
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
	var failed error
	read, stopped := 0, false
	for i, name := range labels {
		h := api.PromLabelHead{Name: name, Items: []api.PromLabelHeadValue{}}
		if l := lists[i]; l != nil {
			read++
			asOf.add(times[i])
			h.Distinct, h.Capped = l.distinct, l.cut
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
		h := &out.Labels[x.label]
		h.Items = append(h.Items, api.PromLabelHeadValue{Value: x.value, Metrics: x.metrics})
		if x.metrics == nil {
			missing++
		} else {
			asOf.add(x.read)
		}
	}
	out.AsOf, out.Completeness = asOf.ms(p.a.q.now()), partly(missing > 0)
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

// searchLabel finds any value of a label. A list of it that is whole has them all; otherwise the database looks.
func (q *promAsk) searchLabel(ctx context.Context, label, contains string, limit int) (api.PromValueSearchResponse, error) {
	out := api.PromValueSearchResponse{Found: []api.PromFoundValue{}, Searched: 1, Of: 1}
	l, at := (*textList)(nil), time.Time{}
	if whole := q.keptValues(label, ""); whole != nil && !whole.cut {
		var err error
		if l, at, err = q.values(ctx, label, ""); err != nil {
			return out, err
		}
		l = &textList{texts: l.having(contains)}
	} else {
		var err error
		if l, at, err = q.values(ctx, label, contains); err != nil {
			return out, err
		}
	}
	for _, v := range l.texts[:min(limit, len(l.texts))] {
		out.Found = append(out.Found, api.PromFoundValue{Label: label, Value: v})
	}
	out.More = l.cut || len(l.texts) > limit
	out.AsOf, out.Completeness = at.UnixMilli(), partly(l.cut)
	return out, nil
}

// searchAll looks through the labels by name, from the one at after on, until it has made its reads. A label that can't be
// read for a reason of its own is passed over, or the search would never get behind it, and the answer says that it isn't
// whole. The first step also looks in every list that is there already.
func (q *promAsk) searchAll(ctx context.Context, contains string, after, limit int) (api.PromValueSearchResponse, error) {
	out := api.PromValueSearchResponse{Found: []api.PromFoundValue{}}
	reads := stepReads
	if k, _ := q.labelNamesKey(); !q.p.kept.has(k, promListAge) {
		reads--
	}
	all, at, err := q.labelNames(ctx)
	if err != nil {
		return out, err
	}
	var asOf oldest
	asOf.add(at)
	type looked struct {
		done, skipped, cut bool
		texts              []string
		at                 time.Time
		err                error
	}
	after = min(after, len(all.texts))
	left := all.texts[after:]
	seen := make([]looked, len(left))
	budget := make(chan struct{}, reads)
	for range reads {
		budget <- struct{}{}
	}
	// list is the label's list, by a read of the budget if it has to be; false: there is none left.
	list := func(ctx context.Context, x *looked, label, contains string) (*textList, bool) {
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
	q.each(ctx, len(left), func(ctx context.Context, i int) (stop bool) {
		x := &seen[i]
		l, ok := list(ctx, x, left[i], "")
		if ok && x.err == nil && l.cut {
			if l, ok = list(ctx, x, left[i], contains); ok && x.err == nil {
				x.texts, x.cut = l.texts, l.cut
			}
		} else if ok && x.err == nil {
			q.p.look(l)
			x.texts = l.having(contains)
		}
		if !ok || x.err != nil && (ends(x.err) || ctx.Err() != nil) {
			return true
		}
		x.done, x.skipped = true, x.err != nil
		return false
	})
	upTo := 0
	for upTo < len(left) && seen[upTo].done {
		upTo++
	}
	if upTo == 0 && len(left) > 0 {
		if err := seen[0].err; err != nil {
			return out, err
		}
		return out, pulsusdb.NewError(pulsusdb.KindTimeout)
	}
	skipped := 0
	for i, label := range left {
		x := &seen[i]
		if !x.done && after == 0 { // what is there of it, though it isn't counted as looked in
			if l := q.keptValues(label, ""); l != nil {
				q.p.look(l)
				x.texts = l.having(contains)
			}
		}
		if x.skipped {
			skipped++
		} else if x.done {
			asOf.add(x.at)
		}
		n := min(len(x.texts), foundOfLabel, limit-len(out.Found))
		for _, v := range x.texts[:n] {
			out.Found = append(out.Found, api.PromFoundValue{Label: label, Value: v})
		}
		out.More = out.More || x.cut || n < len(x.texts)
	}
	out.Searched, out.Of = after+upTo, len(all.texts)
	out.AsOf, out.Completeness = asOf.ms(q.p.a.q.now()), partly(skipped > 0 || all.cut)
	return out, nil
}
