package gateway

import (
	"cmp"
	"context"
	"math"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
	traceplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/traces"
)

// The attributes of traces and their values (T07-041). Without a query they are what the source has of all the time that it keeps. Under one
// the source counts the steps of each value, all of them: its own list of values under a query ends at the newest steps and doesn't say so.
// That list is taken only where there are too many values to count, and is never called whole.

// traceListAsk is a request for such a list.
type traceListAsk struct {
	tracesAsked
	under bool                // of the steps of a query, in its time
	at    traceplan.Attribute // whose values
	rules string              // of the redactor
}

func (req *listNamesRequest) ofTraces() *reqError {
	why := "the attributes are those of all traces"
	return firstError(unexpectedIf(req.Query != nil, "/query", why), unexpectedIf(req.Filters != nil, "/filters", why), rangeIf(*req.What != "labels", "/what", "what must be labels"))
}

func unexpectedIf(is bool, pointer, why string) *reqError {
	if !is {
		return nil
	}
	return fieldError(pointer, "field.unexpected", why)
}

func (req *listValuesRequest) ofTraces(p *promReads, r *http.Request, q *listAsk) *reqError {
	of := req.Of
	if of == nil {
		return required("of", false)
	}
	if e := firstError(required("of/name", of.Name != nil), unexpectedIf(of.Source != nil, "/of/source", "the attributes of traces have a scope and no source")); e != nil {
		return e
	}
	in := attributeIn{Scope: of.Scope, Key: of.Name}
	if of.Scope == nil {
		in = attributeIn{Intrinsic: of.Name}
	}
	at, e := in.read("/of", false)
	if e != nil && (*e.body.Fields)[0].Pointer != "/of/scope" {
		e = fieldError("/of/name", "field.range", "name must be 1 to 1024 bytes, and without a scope name, kind or status")
	}
	q.traces = &traceListAsk{at: at}
	return firstError(e, p.reserved(r, "of/name", at.Text()))
}

// readTraceQuery checks and plans what only a request about traces has. There are no matchers.
func (p *promReads) readTraceQuery(r *http.Request, req *listRequest, q *listAsk) (*promplan.Matchers, *reqError) {
	if e := firstError(unexpectedIf(req.Metric != nil, "/metric", "metric is for promql"), unexpectedIf(req.Matchers != nil, "/matchers", "matchers are for promql")); e != nil {
		return nil, e
	}
	t := q.traces
	t.from, t.to = max(1, *req.From), *req.To // at the source 0 is no time at all
	query := "{ }"
	if req.Query != nil {
		query = *req.Query
	}
	var e *reqError
	if t.planned, e = p.a.q.tracePlanFor(r.Context(), traceplan.Inputs{Query: query, StepMs: 1000, RangeMs: t.to - t.from, Filters: req.Filters}); e != nil {
		return nil, e
	}
	var pe *traceplan.PlanError
	if t.steps, pe = traceplan.StepsOf(t.planned); pe == nil {
		pe = t.steps.Countable()
	}
	if pe != nil {
		return nil, tracePlanError(pe)
	}
	t.steps = t.steps.Without(t.at)                                                                  // what is chosen of it leaves the others their numbers
	t.under = req.Query != nil || len(req.Filters) > 0 || t.at == (traceplan.Attribute{Key: "name"}) // of names the source keeps no list
	if q.only != nil {
		q.limit *= 4 // a key may be there in each scope, and a text as several types
	}
	m, _ := promplan.ReadMatchers(nil, nil)
	return m, nil
}

// traceAsking is listAsking for traces. The time is in the keys of what is counted in it.
func (p *promReads) traceAsking(q *listAsk, w stretch) *promAsk {
	out := p.asking(q.rc, q.m, w)
	out.pre, out.paced = key(q.rc, "traces list", q.traces.rules), true
	return out
}

// allKey is that of the values of all time, and countsKey of those under the query that also meet more.
func (q *listAsk) allKey(at traceplan.Attribute) string { return q.key("values", at.Text()) }
func (q *listAsk) countsKey(more string) string {
	t := q.traces
	return q.key("counts", t.at.Text(), t.steps.Then("").Query, t.key(), more)
}

// restsAs is the key of the pause for such a count, whatever minute its time ends in.
func (q *listAsk) restsAs(what, more string) string {
	t := q.traces
	return q.restKey(q.exact, "traces "+what, t.at.Text(), t.steps.Then("").Query, more)
}

// traceEntries are values as they were read. Their rows have the value in label; the name is their place.
type traceEntries struct {
	rows    []listRow
	whole   bool
	newest  bool
	counted bool
	why     api.ListReason
	apart
}

// placeOf is the place of a value or an attribute by name, with its type or scope.
func placeOf(text, kind string) string { return text + "\x00" + kind }

func kindOfPlace(place string) string { return place[strings.LastIndexByte(place, 0)+1:] }

func (f *traceEntries) add(v pulsusdb.TraceValue, checked bool, n int64, is api.ListCountIs) {
	x := listRow{name: placeOf(v.Value, v.Type), label: v.Value, n: -1, checked: checked}
	if n > 0 {
		x.n, x.count = n, countOf(n, is)
	}
	f.rows = append(f.rows, x)
}

func (f *traceEntries) found(stopped bool) found {
	size := 0
	for i := range f.rows {
		size += listRowKept + len(f.rows[i].name) + len(f.rows[i].label)
	}
	return found{f, size, stopped}
}

// listed is the source's own list of values: with "" of all the time that it keeps, else what it finds in the newest steps. Of the latter it
// doesn't say where it stopped, and it passes over conditions that it can't look up there, so none of them is sure to fit.
func (q *listAsk) listed(ctx context.Context, query string) (found, error) {
	t := q.traces
	if traceplan.LookupTooLong(t.at.Tag(), query) {
		return found{}, errTooLongAsked
	}
	ask := pulsusdb.TraceValuesQuery{Tag: t.at.Tag(), Keyword: t.at.Keyword(), Query: query, Limit: headValues}
	if query != "" { // else no time counts, and none is sent
		ask.StartNs, ask.EndNs = t.from*1e6, t.to*1e6
	}
	r, err := q.p.a.q.d.PulsusDB.TraceTagValues(ctx, q.rc, ask)
	if err != nil {
		return found{}, err
	}
	out := &traceEntries{whole: query == "" && !r.Completeness.Truncated, newest: query != "", apart: apartOf(r.Completeness, len(r.Values), headValues)}
	if r.Seen >= headValues && !out.whole {
		out.why = api.ListReasonMany
	} else if out.newest {
		out.why = api.ListReasonRefused
	}
	for _, v := range r.Values { // of the words of the language nobody knows whether a step has them
		out.add(v, !t.at.Keyword() && (!out.newest || !t.steps.Narrow()), 0, "")
	}
	return out.found(r.Completeness.Stopped), nil
}

// count counts the steps of each value under the query that also meet more. Of over 1,000 values, which the source refuses, those of the
// newest steps are read.
func (q *listAsk) count(ctx context.Context, more string, within time.Duration) (found, error) {
	ctx, cancel := context.WithTimeout(ctx, within)
	defer cancel()
	t := q.traces
	asked := t.steps.Then
	if more != "" {
		asked = func(stages string) traceplan.Asked { return t.steps.With(more, stages) }
	}
	ns, c, err := q.p.a.numbers(ctx, t.tracesAsked, asked("| count_over_time() by ("+t.at.Text()+")"), t.from, t.to)
	if kindOf(err) == pulsusdb.KindTooBroad {
		if x, e := q.listed(ctx, asked("").Query); e == nil {
			return x, nil
		}
	}
	if err != nil {
		return found{}, err
	}
	out := &traceEntries{whole: !c.Truncated, counted: true, apart: apart{c.Truncated, c.Warnings}}
	is := api.ListCountIsExact
	if c.Stopped {
		is, out.why = api.ListCountIsAtLeast, api.ListReasonSlow
	}
	if t.at.Scope == "event" { // a step is counted by the first of its events alone
		is, out.whole = api.ListCountIsAtLeast, false
	}
	for i := range ns {
		v, ok := ns[i].Label(t.at.Named)
		if t.at.Scope != "" && (!ok || v == saidNone) { // of a list; steps without the attribute weren't asked for
			out.whole = false
			continue
		}
		out.add(v, true, int64(math.Round(ns[i].Value)), is)
	}
	return out.found(c.Stopped), nil
}

// inNumbers is a text that a number or a yes or no may have in it, which the source doesn't look through.
var inNumbers = regexp.MustCompile(`(?i)^([0-9.+-]*(e[0-9+-]*)?|t?r?u?e?|f?a?l?s?e?|n?a?n?|[+-]?i?n?f?)$`)

// lookUp asks for the values with a text in them, or for certain ones, whatever number there are.
func (q *listAsk) lookUp(ctx context.Context) (*traceEntries, time.Time, error) {
	t, rules := q.traces, &q.p.lists
	if q.only != nil {
		more, sure := t.at.OneOf(q.only)
		rest, all := q.restsAs("only", more), q.restsAs("only", "")
		return q.countedValues(ctx, more, rest, cmp.Or(q.pause(rest), q.labelPause(all)), func(ctx context.Context) (found, error) {
			return q.restingText(ctx, rest, all, more, func(ctx context.Context) (found, error) {
				x, err := q.count(ctx, more, q.countTime())
				if err == nil && !sure {
					x.v.(*traceEntries).whole = false
				}
				return x, err
			})
		})
	}
	more := t.at.Contains(q.find)
	k, rest := q.countsKey(more), q.restsAs("text", more)
	way := listWay{label: q.restsAs("texts", ""), text: q.find}
	if x, at, ok := q.textFound(); ok {
		return x, at, nil
	}
	if err := cmp.Or(q.pause(rest), q.labelPause(way.label)); err != nil {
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
	if x, at, ok := q.textFound(); ok {
		return x, at, nil
	}
	v, at, err := q.listRead(ctx, &q.p.kept, k, promListAge, way, func(ctx context.Context) (found, error) {
		return q.resting(ctx, rest, func(ctx context.Context) (found, error) {
			x, err := q.count(ctx, more, rules.find)
			q.learnLabel(ctx, way.label, way.text, tooLateOr(ctx, err)) // who began the search sees only the pause
			if err == nil && t.at.Scope != "" && inNumbers.MatchString(q.find) {
				x.v.(*traceEntries).whole = false
			}
			return x, err
		})
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*traceEntries), at, nil
}

// textFound is an answer for q.find that is there: its own, or a whole one for the beginning of it, which has them all.
func (q *listAsk) textFound() (*traceEntries, time.Time, bool) {
	for i := range q.find + "." {
		if utf8.RuneCountInString(q.find[:i]) < findFewest {
			continue
		}
		if v, at, ok := q.p.kept.get(q.countsKey(q.traces.at.Contains(q.find[:i])), promListAge); ok && (i == len(q.find) || v.(*traceEntries).whole) {
			return v.(*traceEntries), at, true
		}
	}
	return nil, time.Time{}, false
}

// countTime is what a count has, so that who asks also has an answer when it first waited for its place.
func (q *listAsk) countTime() time.Duration { return (q.p.a.within - q.p.a.wait) * 9 / 10 }

// countedValues are those kept of a count, or read by f, unless they rest.
func (q *listAsk) countedValues(ctx context.Context, more, rest string, rests error, f func(context.Context) (found, error)) (*traceEntries, time.Time, error) {
	k := q.countsKey(more)
	if rests = cmp.Or(rests, q.pause(rest)); rests != nil && !q.p.kept.has(k, promStartOldest) {
		return nil, time.Time{}, rests
	}
	return q.currentValues(ctx, k, f)
}

func (q *listAsk) currentValues(ctx context.Context, key string, f func(context.Context) (found, error)) (*traceEntries, time.Time, error) {
	v, at, err := q.current(ctx, &q.p.kept, key, listWay{}, f)
	if err != nil {
		return nil, at, err
	}
	return v.(*traceEntries), at, nil
}

// traceAll are all values: of all time, or with their numbers under the query.
func (q *listAsk) traceAll(ctx context.Context) (*traceEntries, time.Time, error) {
	t := q.traces
	if !t.under {
		return q.currentValues(ctx, q.allKey(t.at), func(ctx context.Context) (found, error) { return q.listed(ctx, "") })
	}
	more := ""
	if t.at.Scope != "" {
		more = t.at.Text() + " != nil"
	}
	rest := q.restsAs("values", "")
	return q.countedValues(ctx, "", rest, nil, func(ctx context.Context) (found, error) {
		return q.resting(ctx, rest, func(ctx context.Context) (found, error) { return q.count(ctx, more, q.countTime()) })
	})
}

func (q *listAsk) traceValues(ctx context.Context) (*rowList, *reqError, error) {
	if l := q.sameList(); l != nil {
		return l, nil, nil
	}
	t := q.traces
	short := utf8.RuneCountInString(q.find) < findFewest
	looks := (q.only != nil || !short) && !t.at.Keyword()
	hand := *q
	hand.wait = q.wait && (!looks || !t.under && q.only == nil) // all of them aren't read for a few
	x, at, late := hand.traceAll(ctx)
	under, searched := t.under, false
	if looks && (late == nil && !x.whole || late != nil && !hand.wait) {
		x, at, late = q.lookUp(ctx)
		under, searched = true, q.find != ""
	}
	l := &rowList{minFind: 1}
	if under {
		l.window = q.window
	}
	if late != nil {
		if err := q.instead(l, late); err != nil {
			return nil, nil, err
		}
		x = &traceEntries{}
	} else if short && q.find != "" && q.wait && (x.why == api.ListReasonMany || x.why == api.ListReasonRefused) {
		return nil, fieldError("/find", "lists.find_short", "there are too many values to look for fewer than 3 letters"), nil
	}
	if x.counted {
		l.counted = api.ListValuesResponseCountedSteps
	}
	if !x.whole || searched {
		l.minFind = findFewest
	}
	return q.madeOf(l, x, at), nil, nil
}

// madeOf puts what was asked for of x into l.
func (q *listAsk) madeOf(l *rowList, x *traceEntries, at time.Time) *rowList {
	l.whole, l.newest, l.why = x.whole, x.newest, cmp.Or(l.why, x.why)
	l.at.add(at)
	l.add(x.apart)
	fits := q.fits()
	for _, row := range x.rows {
		if kindOfPlace(row.name) == "float" { // one number may be written in several ways: then as it was asked for
			for _, text := range q.only {
				if traceplan.SameNumber(text, row.label) {
					row.label = text
				}
			}
		}
		if fits(row.label) {
			l.rows = append(l.rows, row)
		}
	}
	return q.ordered(l)
}

func (q *listAsk) traceNames(ctx context.Context) (*rowList, error) {
	if l := q.sameList(); l != nil {
		return l, nil
	}
	l := &rowList{minFind: 1}
	x, at, err := q.currentValues(ctx, q.key("names"), func(ctx context.Context) (found, error) {
		r, err := q.p.a.q.d.PulsusDB.TraceTags(ctx, q.rc, "", func(of string) bool { _, ok := traceplan.ScopeOf(of); return ok })
		if err != nil {
			return found{}, err
		}
		out := &traceEntries{whole: !r.Completeness.Truncated, apart: apart{len(r.Completeness.Warnings) > 0, r.Completeness.Warnings}}
		for _, tag := range r.Tags {
			scope, _ := traceplan.ScopeOf(tag.Scope)
			out.add(pulsusdb.TraceValue{Type: scope, Value: tag.Key}, true, 0, "")
		}
		return out.found(false), nil
	})
	if err != nil {
		if err := q.instead(l, err); err != nil {
			return nil, err
		}
		x = &traceEntries{}
	}
	return q.madeOf(l, x, at), nil
}

// traceHead is what an answer says of its list.
func (q *listAsk) traceHead(l *rowList) api.ListValuesResponse {
	out := q.head(l)
	out.Missing = []api.ListMissing{} // no board asks for traces
	if l.whole {
		out.Total = countOf(int64(len(l.rows)), api.ListCountIsExact)
	}
	if l.window == (stretch{}) {
		out.Window = nil
	}
	if l.newest {
		out.Basis.Of = api.ListBasisOfNewest
	}
	return out
}

func (a *analysisRoutes) serveTraceNames(w http.ResponseWriter, r *http.Request, q *listAsk) {
	ctx, cancel := a.prom.within(r)
	defer cancel()
	q.label = "attributes"
	l, err := q.traceNames(ctx)
	if err != nil {
		a.failTraces(w, r, err)
		return
	}
	h := q.traceHead(l)
	out := api.ListNamesResponse{Listed: h.Listed, Reason: h.Reason, Total: h.Total, MinFind: l.minFind, RetryAt: h.RetryAt, Basis: h.Basis,
		Missing: h.Missing, Completeness: h.Completeness, Changed: q.changed(l.name)}
	at := l.at
	out.Items, out.Next = pageOf(q, l.name, l.rows, q.place, func(x listRow) api.ListName {
		scope := api.TraceScope(kindOfPlace(x.name))
		y := api.ListName{Name: x.label, Scope: &scope, Checked: true}
		if v, since, ok := q.p.kept.get(q.allKey(traceplan.Attribute{Scope: string(scope), Key: x.label}), promListAge); ok { // somebody pressed it
			f := v.(*traceEntries)
			y.Values, y.Many = countOf(int64(len(f.rows)), api.ListCountIsExact), f.why == api.ListReasonMany
			if !f.whole {
				y.Values.Is = api.ListCountIsAtLeast
			}
			at.add(since)
		}
		return y
	})
	out.AsOf = at.ms(a.q.now())
	a.done(r, "list_trace_names", q.rc, "items", len(out.Items), "listed", out.Listed, "find", q.find != "", "only", len(q.only))
	answerJSON(w, out)
}

func (a *analysisRoutes) serveTraceValues(ctx context.Context, w http.ResponseWriter, r *http.Request, q *listAsk) {
	t := q.traces
	if q.label = q.allKey(t.at); t.under {
		q.label = q.countsKey("")
	}
	l, e, err := q.traceValues(ctx)
	if e != nil {
		writeReqError(w, e)
		return
	}
	if err != nil {
		a.failTraces(w, r, err)
		return
	}
	out := q.traceHead(l)
	out.MinFind = api.ListValuesResponseMinFind(l.minFind)
	if l.counted != "" {
		out.Counted = &l.counted
	}
	out.Changed = q.changed(l.name)
	out.Items, out.Next = pageOf(q, l.name, l.rows, q.place, func(x listRow) api.ListValue {
		typ := api.TraceValueType(kindOfPlace(x.name))
		return api.ListValue{Value: x.label, Type: &typ, Checked: x.checked, Count: x.count}
	})
	a.done(r, "list_trace_values", q.rc, "items", len(out.Items), "listed", out.Listed, "find", q.find != "", "only", len(q.only), "under", t.under)
	answerJSON(w, out)
}
