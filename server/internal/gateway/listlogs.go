package gateway

import (
	"cmp"
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/logfields"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	promplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/prom"
)

// The lists of logs (T07-041): labels of streams, fields of a sample of lines, and the values of both with their lines. They go the way of
// the lists of metrics; what they add is here. Labels are of the grid that the page of metrics had, lines of that of the counts for all.

// logAsk is what a request for a list of logs has beside others.
type logAsk struct {
	fields  bool                 // the list of fields is asked for
	source  pulsusdb.FieldSource // of the field whose values are
	planned logplan.Planned      // the query with the filters; without one: all streams
	stages  string               // of it, without the conditions on that field alone
	text    string               // the query without any condition of its own on that field
	lines   stretch              // that numbers are of
	rules   string               // of the redactor
}

func (q *logAsk) ofLines() bool {
	return q.fields || q.source != "" && q.source != pulsusdb.SourceLabel
}

// kind keeps what is known of labels of logs apart from that of metrics.
func (q *listAsk) kind(of string) string {
	if q.logs != nil {
		return "log " + of
	}
	return of
}

// readLogQuery checks the query of a request for logs, and gives the matchers of its selector.
func (p *promReads) readLogQuery(r *http.Request, req *listRequest, q *listAsk) (*promplan.Matchers, *reqError) {
	s, l := stretch{*req.From, *req.To}, q.logs
	not := func(pointer string, there bool) *reqError {
		if !there {
			return nil
		}
		return fieldError(pointer, "field.unexpected", "logql has a query in place of a metric and matchers")
	}
	e := firstError(not("/metric", req.Metric != nil), not("/matchers", req.Matchers != nil))
	if e == nil && l.ofLines() {
		if e = s.check("from", "to", maxFieldsRange); e == nil {
			e = required("query", req.Query != nil)
		}
	}
	if l.lines = s.forAll(); e == nil {
		e = firstError(toBeyond(l.lines.to), toBeyond(s.onGrid().to))
	}
	if e == nil {
		if pe := logplan.CheckFilters(req.Filters); pe != nil {
			e = logPlanError(pe)
		} else if len(req.Filters) > 0 {
			e = p.reserved(r, "filters", logplan.Streams(req.Filters))
		}
	}
	if e != nil {
		return nil, e
	}
	invalid := func(key, why string) (*promplan.Matchers, *reqError) { return nil, fieldError("/query", key, why) }
	var ms []promplan.Matcher
	if req.Query != nil {
		ms = []promplan.Matcher{}
		if l.planned, e = p.a.q.logPlanFor(r.Context(), logplan.Inputs{Query: *req.Query, Kind: logplan.KindRange, StepMs: logplan.PatternStepMs(l.lines.from, l.lines.to),
			RangeMs: l.lines.to - l.lines.from, Filters: req.Filters}); e != nil {
			return nil, e
		}
		if !logplan.LineQuery(l.planned) {
			return invalid("logs.linesOnly", "the query must be one for log lines: a stream selector and its stages, without a function around it")
		}
		each, ok := logplan.Matchers(l.planned.Expanded)
		if !ok {
			return invalid("query.invalid", "the selector can't be read")
		}
		for _, m := range each {
			ms = append(ms, promplan.Matcher(m))
		}
	}
	m, pe := promplan.ReadMatchers(ms, req.Filters)
	if pe != nil {
		return invalid(pe.Fields[0].MessageKey, pe.Message)
	}
	if req.Query != nil && !slices.ContainsFunc(m.Tests(), func(t promplan.Test) bool { return !t.Matches("") }) {
		return invalid("query.invalid", "the selector must ask for a label with a value")
	}
	if l.fields || q.label == "" {
		l.text = l.planned.Query
		return m, nil
	}
	to := 0
	if req.Query != nil {
		to, l.stages = l.planned.Class.Selectors[0].To, logplan.StagesWithout(l.planned, q.label)
	}
	switch own := l.source == pulsusdb.SourceLabel && m.Without(q.label) != m; {
	case own || req.Query == nil:
		l.text = logSelector(m, q.label, "") + l.stages
	default: // where nothing goes out of it, it is the text that the page's own sample is of
		l.text = l.planned.Query[:to] + l.stages
	}
	return m, nil
}

// logSelector is the streams that have a label, with a value that fits a pattern if there is one. What m asks of the label itself doesn't count.
func logSelector(m *promplan.Matchers, label, pattern string) string {
	return m.Without(label).Selector(label, promplan.Matcher{Label: label, Op: "=~", Value: cmp.Or(pattern, ".+")})
}

// logAsking is listAsking for logs.
func (p *promReads) logAsking(q *listAsk, w stretch) *promAsk {
	out := p.asking(q.rc, q.m, w)
	out.pre, out.paced = key(q.rc, "log list", q.logs.rules, w.key()), true
	return out
}

func (q *listAsk) logMatch(selector string, limit int) pulsusdb.LogMatchQuery {
	return pulsusdb.LogMatchQuery{Query: selector, StartNs: q.s.from * 1e6, EndNs: q.s.to * 1e6, Limit: limit}
}

// readValues is that of promAsk, or that of the values of a label of logs.
func (q *listAsk) readValues(ctx context.Context, m *promplan.Matchers, label, pattern string, within time.Duration) (found, error) {
	if q.logs == nil {
		return q.promAsk.readValues(ctx, m, label, pattern, within)
	}
	match := q.logMatch(m.Selector(label), headValues+1)
	if match.Within = within; match.Query != "" || pattern != "" {
		match.Query = logSelector(m, label, pattern)
	}
	read := func(ctx context.Context) (found, error) {
		r, err := q.p.a.q.d.PulsusDB.LogLabelValues(ctx, q.rc, label, match)
		if err != nil {
			return found{}, err
		}
		return listOf(r, headValues, headValues+1), nil
	}
	if pattern != "" { // a search has a pause of its own
		return read(ctx)
	}
	return q.resting(ctx, q.restKey(q.exact, "log "+"values", label, m.Key()), read)
}

// logUses is what the LogQL queries of shared boards ask for.
func (q *listAsk) logUses(ctx context.Context) (*boardUses, error) {
	read := q.p.a.q.d.BoardLogQueries
	if read == nil {
		return nil, pulsusdb.NewError(pulsusdb.KindConfig)
	}
	v, _, err := q.listRead(ctx, &q.p.kept, key(q.rc, "log list uses"), promListAge, listWay{outside: true, spare: true}, func(ctx context.Context) (found, error) {
		qs, err := read(ctx, q.rc.Tenant.Org)
		out, size := &boardUses{labels: map[string]int64{}, values: map[promplan.LabelValue]int64{}}, 0
		for _, x := range qs {
			labels, values := logplan.Used(x.Text)
			for _, n := range labels {
				out.labels[n] += x.Uses
				size += len(n) + 2*keptPerText
			}
			for _, v := range values {
				if len(v[1]) <= promplan.MaxLabelBytes {
					out.values[promplan.LabelValue{Label: v[0], Value: v[1]}] += x.Uses
					size += len(v[0]) + len(v[1]) + 3*keptPerText
				}
			}
		}
		return found{v: out, size: size}, err
	})
	if err != nil {
		return nil, err
	}
	return v.(*boardUses), nil
}

// ofStreams is a list about the streams that fit the selector.
func (q *listAsk) ofStreams(ctx context.Context, kind string, f func(context.Context) (found, error)) (any, time.Time, error) {
	return q.current(ctx, &q.p.kept, q.key(kind, q.m.Key()), listWay{}, func(ctx context.Context) (found, error) {
		return q.resting(ctx, q.restKey(q.exact, "log "+kind, q.m.Key()), f)
	})
}

// logLabels are the labels of the streams, each with its number of values, which the source knows but for labels whose values are all ids.
func (q *listAsk) logLabels(ctx context.Context) (*rowList, error) {
	l := &rowList{window: q.window, minFind: 1}
	var names *textList
	var numbers map[string]int64
	uses, match := &boardUses{}, q.logMatch(q.m.Selector(""), maxLimit)
	var numbersAt time.Time
	var late error
	l.miss, late = q.inTime(ctx, func(ctx context.Context) error {
		v, at, err := q.ofStreams(ctx, "labels", func(ctx context.Context) (found, error) {
			r, err := q.p.a.q.d.PulsusDB.LogLabels(ctx, q.rc, match)
			if err != nil {
				return found{}, err
			}
			return listOf(r, maxLimit, maxLimit), nil
		})
		if err == nil {
			names = v.(*textList)
			l.at.add(at)
		}
		return err
	}, []listPart{
		{api.ListMissingUses, func(ctx context.Context) (err error) { uses, err = q.boardUses(ctx); return err }},
		{api.ListMissingValues, func(ctx context.Context) error {
			v, at, err := q.ofStreams(ctx, "label numbers", func(ctx context.Context) (found, error) {
				x, err := q.p.a.q.d.PulsusDB.LogLabelNumbers(ctx, q.rc, match)
				of := make(map[string]int64, len(x))
				for _, n := range x {
					of[strings.Clone(n.Label)] = n.Values
				}
				return found{v: of, size: 64 * len(x)}, err
			})
			if errors.Is(err, errNotRead) {
				return nil
			} else if err == nil {
				numbers, numbersAt = v.(map[string]int64), at
			}
			return err
		}},
	})
	if l.at.add(numbersAt); late != nil {
		if err := q.instead(l, late); err != nil {
			return nil, err
		}
		if numbers == nil { // else those that have a number are there, now
			names = q.earlier(l, func(old *listAsk) string { return old.key("labels", q.m.Key()) })
		}
	}
	l.whole = late == nil && names.whole()
	fits, seen := q.fits(), map[string]bool{}
	add := func(name string, checked bool) {
		if seen[name] || !fits(name) {
			return
		}
		seen[name] = true
		x := listRow{name: name, n: -1, checked: checked, uses: uses.labels[name]}
		if n, ok := numbers[name]; ok {
			x.count, x.many = countOf(n, api.ListCountIsExact), n >= beyondHead
			if q.m.Without(name) != q.m { // it is counted under a condition of its own
				x.count, x.many = nil, false
			}
			if x.many {
				q.p.lists.many.put(q.rc.Tenant.Binding.ID, q.manyKey(name), found{v: q.window})
			}
		}
		l.rows = append(l.rows, x)
	}
	if names != nil {
		l.add(names.apart())
		for _, n := range names.texts {
			add(n, true)
		}
	}
	if !l.whole {
		for n := range numbers {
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

// sampled is what was counted of a sample of the lines of a query: the one that the log page shows (T07-033), if it is there.
func (q *listAsk) sampled(ctx context.Context, text string) (*fieldsCounted, time.Time, error) {
	a, s, rest := q.p.a, q.logs.lines, q.restKey(q.exact, "log "+"sample", text)
	k := key(q.rc, "fields", q.logs.rules, s.key(), text)
	v, at, ok := a.counted.get(k, s.counting())
	if failed, is := v.(uncounted); ok && is {
		return nil, at, stopped(failed.err, at.Add(s.counting()))
	}
	if !ok {
		if err := q.pause(rest); err != nil || !q.wait {
			return nil, at, cmp.Or(err, errNotRead)
		}
		count := func(ctx context.Context) (any, int, error) {
			_ = q.begins(rest) // a pause that came just now doesn't count for the page, which may wait for this run
			x, err := a.sampleOf(ctx, q.t, logplan.Planned{Query: text, Class: logplan.Classify(text)}, s)
			lctx := ctx
			if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) { // all its reads together, one after the other: that says little of the source
				lctx, err = context.WithoutCancel(ctx), errNoLongPlace
			}
			if err = q.learn(lctx, rest, false, tooLateOr(ctx, err)); err != nil {
				return nil, 0, err
			}
			c := countFields(x)
			return c, c.size(), nil
		}
		// The run has the time that the page's own would have, as the page may get what it finds. Only the list stops waiting, before its own time is over.
		done := make(chan error, 1)
		var got any
		var since time.Time
		go func() {
			done <- a.caught(ctx, func() (err error) {
				got, since, err = a.countedOnce(ctx, q.rc, s, "fields", []string{text}, count)
				return err
			})
		}()
		late := time.NewTimer(a.within * 3 / 4)
		defer late.Stop()
		var err error
		select {
		case err = <-done:
			v, at = got, since
		case <-late.C:
			a.flights.stay(k)
			return nil, at, errGoesOn
		}
		if err != nil {
			return nil, at, stopped(err, a.q.now().Add(s.counting()))
		}
	}
	return v.(*fieldsCounted), at, nil
}

// stopped is the pause after an error of a slow or refusing source, whoever had it.
func stopped(err error, until time.Time) error {
	var p *paused
	switch k := kindOf(err); {
	case errors.As(err, &p):
		if p.until.Before(until) { // the failure is kept for so long
			p = &paused{why: p.why, until: until, err: p.err}
		}
		return p
	case k == pulsusdb.KindTimeout:
		return &paused{why: api.ListReasonSlow, until: until, err: err}
	case k == pulsusdb.KindTooBroad:
		return &paused{why: api.ListReasonRefused, until: until, err: err}
	}
	return err
}

// logFields are the fields of the sample: metadata and those in the lines, the most useful first.
func (q *listAsk) logFields(ctx context.Context) (*rowList, error) {
	l := &rowList{window: q.logs.lines, minFind: 1}
	c, at, err := q.sampled(ctx, q.logs.text)
	if err != nil {
		return l, q.instead(l, err)
	}
	l.at.add(at)
	l.of, l.sampled, l.whole = c, c.sample.Lines, c.sample.Exact && !c.more
	l.add(apart{c.merged.Truncated, c.merged.Warnings})
	fits := q.fits()
	for i := range c.fields {
		f := &c.fields[i]
		if f.Source == pulsusdb.SourceLabel || !fits(f.Name) {
			continue
		}
		is := api.ListCountIsAtLeast
		if c.sample.Exact {
			is = api.ListCountIsExact
		}
		l.rows = append(l.rows, listRow{name: f.Name, n: int64(len(c.fields) - i), checked: true, count: countOf(int64(f.Distinct), is), many: f.IDLike(), field: f})
	}
	return l, nil
}

// lineCounts are the lines of each value.
type lineCounts struct {
	of    map[string]int64
	more  bool // there may be others: the source gives the 500 with the most lines
	long  bool // some that are too long to list are left out
	least bool // the source gave only a part
}

const countedMostValues = 500 // that PulsusDB gives in one answer; it refuses a count of more

var (
	errNotCountable = errors.New("no query can count it")
	errManyLines    = errors.New("too many lines to take apart")
)

// countLog counts all lines by a field, or only by its values that fit a pattern: one read.
func (q *listAsk) countLog(ctx context.Context, f logplan.FieldRef, pattern string) (*lineCounts, time.Time, error) {
	l := q.logs
	long := l.lines.to - l.lines.from
	text, ok, by := "", false, f.Name
	if l.source == pulsusdb.SourceLabel {
		text, ok = logplan.CountLabel(logSelector(q.m, f.Name, pattern), l.stages, f.Name, countedMostValues, long)
	} else {
		f.Like, by = pattern, logplan.FieldOf(f)
		text, ok = logplan.CountValues(logplan.Planned{Query: l.text, Class: logplan.Classify(l.text)}, f, countedMostValues, long)
	}
	if !ok {
		return nil, time.Time{}, errNotCountable
	}
	k := key(q.rc, "log counts", l.rules, l.lines.key(), text)
	if v, at, ok := q.p.a.counted.get(k, l.lines.counting()); ok {
		return v.(*lineCounts), at, nil
	}
	if l.source == pulsusdb.SourceLine || l.source == pulsusdb.SourceQuery || !levelName(f.Name) {
		if err := q.fewParsed(ctx); err != nil {
			return nil, time.Time{}, err
		}
	}
	parts := []string{string(l.source), f.Name, l.text}
	return q.ofLines(ctx, k, "log count", parts, pattern, func(ctx context.Context) (found, error) { return q.readCounts(ctx, text, by) })
}

// fewParsed is an error where a count would have to take over 500,000 lines apart (T07-033), or nobody knows how many.
func (q *listAsk) fewParsed(ctx context.Context) error {
	l := q.logs
	to := strings.LastIndex(l.text, l.stages)
	text, ok := logplan.CountParsed(l.text[:to], l.stages, l.lines.to-l.lines.from)
	if !ok {
		return nil
	}
	k := key(q.rc, "log lines", l.rules, l.lines.key(), text)
	c, _, err := q.ofLines(ctx, k, "log lines", []string{l.text}, "", func(ctx context.Context) (found, error) { return q.readCounts(ctx, text, "") })
	if err == nil && (c.least || c.of[""] > maxParsedLines) {
		err = errManyLines
	}
	return err
}

// ofLines is a read that counts lines, kept for as long as such counts may be. With a pattern it is one of many that people ask for.
func (q *listAsk) ofLines(ctx context.Context, k, what string, parts []string, pattern string, f func(context.Context) (found, error)) (*lineCounts, time.Time, error) {
	kept, age := &q.p.a.counted, q.logs.lines.counting()
	if v, at, ok := kept.get(k, age); ok {
		return v.(*lineCounts), at, nil
	}
	all := q.restKey(q.exact, what+" texts", append(slices.Clone(parts), strconv.FormatBool(q.only != nil))...)
	rest := q.restKey(q.exact, what, append(slices.Clone(parts), pattern)...)
	err := q.pause(rest)
	if err == nil && pattern != "" {
		err = q.labelPause(all)
	}
	if err != nil || !q.wait {
		return nil, time.Time{}, cmp.Or(err, errNotRead)
	}
	v, at, err := q.listRead(ctx, kept, k, age, listWay{soon: true}, func(ctx context.Context) (found, error) {
		if pattern != "" {
			return q.restingText(ctx, rest, all, pattern, f)
		}
		return q.resting(ctx, rest, f)
	})
	if err != nil {
		return nil, at, err
	}
	return v.(*lineCounts), at, nil
}

// readCounts reads the lines of each value; of all together, under "", where by is none.
func (q *listAsk) readCounts(ctx context.Context, text, by string) (found, error) {
	ctx, cancel := context.WithTimeout(ctx, valuesTimeout)
	defer cancel()
	rs, err := q.p.a.q.d.PulsusDB.LogQuery(ctx, q.rc, pulsusdb.LogInstantQuery{Query: text, At: time.UnixMilli(q.logs.lines.to)})
	if kindOf(err) == pulsusdb.KindQueryInvalid { // such as more values than it gives: it would be so each time
		err = pulsusdb.NewError(pulsusdb.KindTooBroad)
	}
	if err != nil {
		return found{}, err
	}
	defer func() { _ = rs.Close() }()
	out, rows := &lineCounts{of: map[string]int64{}}, 0
	for {
		x, err := rs.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return found{}, err
		}
		rows++
		if len(x.Values) == 0 || !x.Present[0] || !(x.Values[0] >= 0 && x.Values[0] < 1<<52) { // nor NaN
			continue
		}
		if by == "" {
			out.of[""] += int64(x.Values[0])
		}
		for _, v := range x.Labels {
			switch {
			case v.Name != by || v.Value == "":
			case len(v.Value) > promplan.MaxLabelBytes:
				out.long = true
			default:
				out.of[strings.Clone(v.Value)] += int64(x.Values[0]) // two values may be one after the redactor
			}
		}
	}
	size := 0
	for v := range out.of {
		size += len(v) + 4*keptPerText
	}
	out.more, out.least = rows >= countedMostValues, rs.Completeness().Truncated
	return found{out, size, out.least}, nil
}

// uncountedFor says in l why its numbers aren't those of all lines.
func (q *listAsk) uncountedFor(l *rowList, err error) {
	why, again, ok := q.whyNot(err)
	switch {
	case ok:
		l.numbers, l.again = api.ListNumbersWhy(why), again
	case errors.Is(err, errNotCountable):
		l.numbers = api.ListNumbersWhyNotCountable
	case errors.Is(err, errManyLines):
		l.numbers = api.ListNumbersWhyManyLines
	case kindOf(err) == pulsusdb.KindTimeout, errors.Is(err, context.DeadlineExceeded):
		l.numbers = api.ListNumbersWhySlow
	default:
		l.numbers = api.ListNumbersWhyFailed
	}
}

// onlyPattern fits the values of q.only.
func (q *listAsk) onlyPattern() string {
	out := make([]string, len(q.only))
	for i, v := range q.only {
		out[i] = regexp.QuoteMeta(v)
	}
	slices.Sort(out)
	return strings.Join(slices.Compact(out), "|")
}

// counted puts the numbers of c into the rows of l and adds the values that it lacks. Where c has all of them, a value that it doesn't have has no lines;
// one that only boards ask for then isn't there.
func (q *listAsk) counted(l *rowList, c *lineCounts, at time.Time, uses *boardUses) {
	l.window = q.logs.lines
	l.at.add(at)
	l.add(apart{is: c.least})
	is := api.ListCountIsExact
	all := !c.least && !c.more
	if c.more && q.only == nil {
		l.numbers = api.ListNumbersWhyManyValues
	}
	if c.least {
		is, l.numbers = api.ListCountIsAtLeast, api.ListNumbersWhyFailed
	}
	seen, fits := map[string]bool{}, q.fits()
	for i := range l.rows {
		x := &l.rows[i]
		seen[x.name] = true
		if n, ok := c.of[x.name]; ok || all && (x.checked || q.only != nil) {
			x.n, x.count, x.checked = n, countOf(n, is), true
		}
	}
	if all {
		l.rows = slices.DeleteFunc(l.rows, func(x listRow) bool { return !x.checked })
	}
	for v, n := range c.of {
		if !seen[v] && fits(v) {
			l.rows = append(l.rows, listRow{name: v, n: n, checked: true, count: countOf(n, is), uses: uses.of(q.label, v)})
		}
	}
}

// logValues are the values of a label or a field.
func (q *listAsk) logValues(ctx context.Context) (*rowList, *reqError, error) {
	l := &rowList{window: q.logs.lines, minFind: 1}
	var e *reqError
	var err error
	if q.logs.source != pulsusdb.SourceLabel || levelName(q.label) || q.only != nil {
		err = q.fieldValues(ctx, l)
	} else {
		if l, e, err = q.valuesOf(ctx); e != nil || err != nil {
			return nil, e, err
		}
		if l.why != "" { // a source that has just been late isn't asked for more
			if l.numbers = api.ListNumbersWhy(l.why); l.why == api.ListReasonMany {
				l.numbers = api.ListNumbersWhyManyValues
			}
		} else {
			uses, _ := q.boardUses(ctx)
			// The label may have any number of values beside those that were found.
			v, _, whole := q.p.kept.get(q.valuesKey(q.m.Without(q.label), q.label, ""), promStartOldest)
			many := q.find != "" && (!whole || v.(*textList).tooMany())
			if c, at, err := q.fitting(ctx, logplan.FieldRef{Name: q.label}, many); err != nil {
				q.uncountedFor(l, err)
			} else {
				q.counted(l, c, at, uses)
			}
		}
	}
	l.counted = api.ListValuesResponseCountedLines
	return l, nil, err
}

// levelName: a level in a label or metadata always has numbers.
func levelName(name string) bool { return name == "level" || name == "detected_level" }

// rowsOfOnly are the values of q.only, not yet looked up.
func (q *listAsk) rowsOfOnly(uses *boardUses) (out []listRow) {
	names := slices.Clone(q.only)
	slices.Sort(names)
	for _, v := range slices.Compact(names) {
		out = append(out, listRow{name: v, n: -1, uses: uses.of(q.label, v)})
	}
	return out
}

// fitting counts the lines of the values that are asked for. Mostly that is one count of all values, which then serves every text; of a field with
// many (ids) only those that fit are counted.
func (q *listAsk) fitting(ctx context.Context, f logplan.FieldRef, many bool) (*lineCounts, time.Time, error) {
	hand := *q
	hand.wait = false
	if c, at, err := hand.countLog(ctx, f, ""); err == nil && !c.more || q.only == nil && q.find == "" && !many {
		if err == nil {
			return c, at, nil
		}
		return q.countLog(ctx, f, "")
	}
	if q.only != nil {
		return q.countLog(ctx, f, q.onlyPattern())
	}
	if !many {
		if c, at, err := q.countLog(ctx, f, ""); err != nil || !c.more || q.short() {
			return c, at, err
		}
	}
	return q.countLog(ctx, f, promplan.ContainsPattern(q.find))
}

// short: a text that is too short for a search at the source.
func (q *listAsk) short() bool { return utf8.RuneCountInString(q.find) < findFewest }

// fieldValues are the values of a field, or of the level, or certain ones of a label. By the sample it is known where the field is and whether one count of all lines is worth its
// cost (T07-033); a label and the level, for which no line is taken apart, are counted without.
func (q *listAsk) fieldValues(ctx context.Context, l *rowList) error {
	if q.find != "" && q.wait {
		give, err := q.turn(ctx, q.rowsKey("find"))
		if err != nil {
			return err
		}
		defer give()
	}
	var c *fieldsCounted
	var f *logfields.Field
	split := false
	look := func() error {
		x, at, err := q.sampled(ctx, q.logs.text)
		if err != nil {
			return err
		}
		c = x
		f, split = q.fieldOf(x)
		l.at.add(at)
		l.add(apart{x.merged.Truncated, x.merged.Warnings})
		return nil
	}
	ref, many, uses := logplan.FieldRef{Name: q.label}, false, &boardUses{}
	switch label, level := q.logs.source == pulsusdb.SourceLabel, levelName(q.label); {
	case label:
		var err error
		uses, err = q.boardUses(ctx)
		l.missed(api.ListMissingUses, err)
	case level && q.logs.source == pulsusdb.SourceMetadata:
	default:
		if err := look(); err != nil {
			return q.withoutSample(l, err)
		}
		if f == nil || !split && c.sample.Exact && f.Distinct == len(f.Values) {
			q.fromSample(l, c, f, false)
			return nil
		}
		if ref.Path = f.Path; len(f.Parsers) == 1 {
			ref.Parser = string(f.Parsers[0])
		}
		many = f.IDLike()
		switch parse := f.Source == pulsusdb.SourceLine || strings.TrimSpace(q.logs.stages) != ""; {
		case split, len(f.Parsers) > 1, len(f.Parsers) == 1 && f.Path == nil:
			l.numbers = api.ListNumbersWhyManyPlaces
		case parse && (c.sample.Total == nil || *c.sample.Total > maxParsedLines):
			l.numbers = api.ListNumbersWhyManyLines
		case many && q.only == nil && q.short():
			l.numbers, l.minFind = api.ListNumbersWhyManyValues, findFewest
		}
	}
	if l.numbers == "" {
		n, at, err := q.fitting(ctx, ref, many)
		if err == nil {
			l.rows = q.rowsOfOnly(uses)
			q.counted(l, n, at, uses)
			if l.whole = q.only != nil && !n.least || !n.more && !n.long && !n.least; !l.whole && n.more {
				if l.why, l.minFind = api.ListReasonMany, findFewest; !n.least {
					l.numbers = "" // those that are listed have theirs
				}
				if q.find == "" {
					l.least = countedMostValues
				}
			}
			return nil
		}
		if q.uncountedFor(l, err); !levelName(q.label) && q.logs.source == pulsusdb.SourceLabel {
			l.rows = q.rowsOfOnly(uses)
			_ = q.instead(l, err) // or it isn't known why the list is a part
			return nil
		}
	}
	if c == nil {
		if err := look(); err != nil {
			return q.withoutSample(l, err)
		}
	}
	q.fromSample(l, c, f, split)
	return nil
}

// withoutSample is for values of lines that nothing is known of but, maybe, their names.
func (q *listAsk) withoutSample(l *rowList, err error) error {
	if l.rows = q.rowsOfOnly(&boardUses{}); q.only != nil {
		q.uncountedFor(l, err)
	}
	return q.instead(l, err)
}

// fieldOf is the field of q in a sample. What the stages of a query take from the line is called "query" there, whatever the page calls it. split: some
// lines have it by those stages and others without, so that neither is all of it.
func (q *listAsk) fieldOf(c *fieldsCounted) (out *logfields.Field, split bool) {
	inText := func(s pulsusdb.FieldSource) bool { return s == pulsusdb.SourceLine || s == pulsusdb.SourceQuery }
	for i := range c.fields {
		f := &c.fields[i]
		if same := f.Source == q.logs.source || inText(f.Source) && inText(q.logs.source); f.Name != q.label || !same {
			continue
		}
		if split = out != nil; !split || f.Source == q.logs.source {
			out = f
		}
	}
	return out, split
}

// fromSample puts the values of a field in the sample into l, each with about its part of all lines. When nobody knows how many those are, or a part of
// the time is missing, only as many are sure as were seen. What was asked for by name comes back in any case, with a number or without.
func (q *listAsk) fromSample(l *rowList, c *fieldsCounted, f *logfields.Field, split bool) {
	s, fits, all := c.sample, q.fits(), c.sample.Exact && !c.more
	l.sampled = s.Lines
	if f != nil {
		all = s.Exact && !split && len(f.Values) == f.Distinct
		if !all && q.find == "" && q.only == nil {
			l.least = int64(f.Distinct)
		}
		for _, v := range f.Values {
			if !fits(v.Value) {
				continue
			}
			x := listRow{name: v.Value, n: v.Lines, checked: true, count: countOf(v.Lines, api.ListCountIsAtLeast)}
			if split {
				// more lines may have it
			} else if s.Exact {
				x.count.Is = api.ListCountIsExact
			} else if s.Total != nil && s.Missed == 0 && s.Lines > 0 {
				x.count = countOf(int64(math.Round(float64(v.Lines)*float64(*s.Total)/float64(s.Lines))), api.ListCountIsAbout)
			}
			l.rows = append(l.rows, x)
		}
	}
	l.whole = all
	for _, x := range q.rowsOfOnly(&boardUses{}) {
		if slices.ContainsFunc(l.rows, func(y listRow) bool { return y.name == x.name }) {
			continue
		}
		if all {
			x.n, x.count, x.checked = 0, countOf(0, api.ListCountIsExact), true
		}
		l.rows = append(l.rows, x)
	}
}

// logExamples puts values of a label in the sample into l, which isn't whole.
func (q *listAsk) logExamples(ctx context.Context, l *rowList, add func(value string, checked bool)) {
	c, at, err := q.sampled(ctx, q.logs.text)
	if err != nil {
		if q.wait {
			l.miss = append(l.miss, api.ListMissingLines)
		}
		return
	}
	f, _ := q.fieldOf(c)
	if f == nil {
		return
	}
	if len(l.rows) == 0 {
		l.sampled = c.sample.Lines
	}
	l.at.add(at)
	for _, v := range f.Values {
		add(v.Value, true)
	}
}

// earlier is a list of the last hour, of a time that ended before; its time is then that of l. Nil: there is none.
func (q *listAsk) earlier(l *rowList, keyOf func(old *listAsk) string) *textList {
	for back := q.step; back <= max(q.step, time.Hour.Milliseconds()); back += q.step {
		old := q.over(stretch{q.window.from - back, q.window.to - back})
		if v, at, ok := q.p.kept.get(keyOf(old), promStartOldest); ok && !v.(*textList).tooMany() {
			l.window = old.window
			l.at.add(at)
			return v.(*textList)
		}
	}
	return nil
}
