package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/gateway/api"
	"github.com/digitalis-io/pulsus-dash/server/internal/logfields"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	logplan "github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/logs"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// The field routes (T07-033): POST /api/dash/v1/query/logql/{fields,field-values,compare}. PulsusDB
// finds fields in a sample of its own without counting their values, so the counting is done here, over
// one bounded sample of lines that every number of an answer is about.

const (
	sampleLines    = 1000     // of one sample
	sampleParts    = 4        // of the range, each read for itself
	sampleBody     = 16 << 20 // bytes of one read
	countTimeout   = 3 * time.Second
	readTimeout    = 5 * time.Second
	valuesTimeout  = 6 * time.Second
	maxParsedLines = 500_000 // to be parsed by the database for exact counts
	maxFieldsRange = 31 * 24 * time.Hour
	maxCompare     = 7 * 24 * time.Hour
	maxFieldBytes  = 300
)

// lineTimes is how long a count of all lines may take, a part of a sample, and a count by value.
type lineTimes struct{ count, read, values time.Duration }

type fieldsCommon struct {
	Query   *string              `json:"query"`
	From    *int64               `json:"from"`
	To      *int64               `json:"to"`
	Vars    vars.Map             `json:"vars"`
	Filters []labelfilter.Filter `json:"filters"`
}

func (c *fieldsCommon) rawQuery() *string { return c.Query }

type fieldsRequest struct {
	fieldsCommon
	Values *int `json:"values"`
	Shared bool `json:"shared"`
}

type fieldValuesRequest struct {
	fieldsCommon
	Field  *string `json:"field"`
	Source *string `json:"source"`
	Limit  *int    `json:"limit"`
}

type compareRequest struct {
	fieldsCommon
	RefFrom *int64 `json:"ref_from"`
	RefTo   *int64 `json:"ref_to"`
}

// stretch is the time (from, to] in ms.
type stretch struct{ from, to int64 }

func (s stretch) key() string {
	return strconv.FormatInt(s.from, 10) + "-" + strconv.FormatInt(s.to, 10)
}

// check checks a stretch at its two pointers.
func (s stretch) check(from, to string, longest time.Duration) *reqError {
	e := firstError(rangeIf(s.from < 0, "/"+from, from+" must be at least 0"), toBeyond(s.to), rangeIf(s.from >= s.to, "/"+to, to+" must be after "+from))
	if e == nil && s.to-s.from > longest.Milliseconds() {
		e = fieldError("/"+from, "range.too_long", "the time range may be at most "+strconv.Itoa(int(longest.Hours()/24))+" days long")
	}
	return e
}

// asked is a request that was checked and planned.
type asked struct {
	rc      *core.RequestCtx
	planned logplan.Planned
	stretch stretch
}

// read is what the three routes do first: the body, its checks (check has the route's own), the plan,
// that it is a query for lines, and the tenant. False: the refusal is written.
func (a *analysisRoutes) read(w http.ResponseWriter, r *http.Request, dst any, c *fieldsCommon, longest time.Duration, check func(stretch) *reqError) (asked, bool) {
	tenant, e := tenantParam(r)
	if e == nil {
		e = readBody(w, r, dst)
	}
	if e == nil {
		e = firstError(required("query", c.Query != nil), required("from", c.From != nil), required("to", c.To != nil))
	}
	var s stretch
	if e == nil {
		s = stretch{*c.From, *c.To}
		if e = s.check("from", "to", longest); e == nil {
			e = check(s)
		}
		if x, ok := dst.(*fieldsRequest); ok && x.Shared && e == nil {
			s = s.forAll()
			e = toBeyond(s.to)
		}
	}
	if e != nil {
		writeReqError(w, e)
		return asked{}, false
	}
	planned, e := a.q.logPlanFor(r.Context(), logplan.Inputs{Query: *c.Query, Vars: c.Vars, Kind: logplan.KindRange,
		StepMs: logplan.PatternStepMs(s.from, s.to), RangeMs: s.to - s.from, Filters: c.Filters})
	if e != nil {
		writeReqError(w, e)
		return asked{}, false
	}
	refuse := func(e *reqError) { writeReqError(w, withLogPlanned(e, planned)) }
	if !logplan.LineQuery(planned) {
		refuse(fieldError("/query", "logs.linesOnly", "the query must be one for log lines: a stream selector and its stages, without a function around it"))
		return asked{}, false
	}
	rc, ok := a.prepared(w, r, tenant, refuse)
	return asked{rc, planned, s}, ok
}

// fail answers an error of the reads, with a reason for the refusals a page can help with.
func (a *analysisRoutes) fail(w http.ResponseWriter, r *http.Request, err error, p logplan.Planned) {
	if r.Context().Err() != nil {
		return
	}
	e := a.q.failureLogPlanned(r.Context(), err, p)
	if e != errCancelled && e.body.Code == api.TooBroad {
		switch {
		case pulsusdb.IsBodyCap(err):
			e.body.Message = "the log lines are too large to read a sample of them"
			(*e.body.Hint)["reason"] = "lines_too_large"
		case strings.Contains(e.body.Message, "streams"):
			(*e.body.Hint)["reason"] = "too_many_streams" // of any time range: only a narrower selector helps
		}
	}
	writeReqError(w, e)
}

// sample is the lines read of a stretch, counted. It isn't changed once made.
type sample struct {
	logfields.Tally
	total  int64 // lines in the stretch; -1 unknown
	all    bool  // every line of the stretch was read, though of the partial ones not all fields
	reads  int
	missed int // of them, for not answering in time
	merged pulsusdb.Completeness
}

// exact reports whether the counts of a field are those of all lines: a field in the text may be in a part of
// a line that wasn't read.
func (s *sample) exact(source pulsusdb.FieldSource) bool {
	return s.all && (s.Partial == 0 || source != pulsusdb.SourceLine)
}

func (s *sample) wire() api.LogSample {
	out := api.LogSample{Lines: s.Lines, Exact: s.exact(pulsusdb.SourceLine), Reads: s.reads, Missed: s.missed, Partial: s.Partial}
	if s.total >= 0 {
		out.Total = &s.total
	}
	return out
}

// part is one read of a sample.
type part struct {
	stretch
	limit int
}

// sampleOf reads at most sampleLines lines of the stretch. When there are more it takes the newest of
// each quarter, as many as the quarter's part of all lines: so each line had about the same chance, and
// the share of a value in the sample is an estimate of its share of all. Old lines can take the database
// long: a part that doesn't answer in time is left out, and the sample says so.
func (a *analysisRoutes) sampleOf(ctx context.Context, t *turns, p logplan.Planned, s stretch) (*sample, error) {
	quarters := quartersOf(s)
	counts, err := a.count(ctx, t, p, s)
	if err != nil {
		return nil, err
	}
	parts := partsOf(s, quarters, counts)
	got := make([]*pulsusdb.LogSample, len(parts))
	g, gctx := errgroup.WithContext(ctx)
	for i, x := range parts {
		g.Go(func() error {
			return a.caught(gctx, func() error {
				err := t.read(gctx, func() (err error) {
					rctx, cancel := context.WithTimeout(gctx, a.lines.read)
					defer cancel()
					got[i], err = a.q.d.PulsusDB.LogSample(rctx, t.rc, pulsusdb.SampleQuery{Query: p.Query, LoNs: x.from * 1e6, HiNs: x.to * 1e6,
						Limit: x.limit, MaxBodyBytes: sampleBody})
					return err
				})
				if tooLate(gctx, err) {
					return nil // got[i] stays nil
				}
				return err
			})
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	out := &sample{total: -1, all: true, reads: len(parts)}
	var comps []pulsusdb.Completeness
	cut := false // by the database
	for i, x := range got {
		if x == nil {
			out.missed++
			continue
		}
		out.Add(x.Lines)
		out.all = out.all && len(x.Lines) < parts[i].limit
		cut = cut || x.Completeness.Truncated
		comps = append(comps, x.Completeness)
	}
	if out.missed == len(parts) {
		return nil, pulsusdb.NewError(pulsusdb.KindTimeout)
	}
	if counts != nil {
		for _, n := range counts {
			out.total += n
		}
		out.total++
		out.all = out.all || out.total == int64(out.Lines)
	}
	if out.all = out.all && !cut && out.missed == 0; out.all {
		out.total = int64(out.Lines)
	}
	out.merged = mergeCompleteness(comps...)
	return out, nil
}

// quartersOf are the parts of a stretch, oldest first, each as long as the others and the last ending
// with it; a stretch of a few ms has fewer.
func quartersOf(s stretch) []stretch {
	step := stepOf(s)
	var out []stretch
	for i := int64(sampleParts) - 1; i >= 0; i-- {
		hi := s.to - i*step
		if lo := max(s.from, hi-step); lo < hi {
			out = append(out, stretch{lo, hi})
		}
	}
	return out
}

func stepOf(s stretch) int64 { return (s.to - s.from + sampleParts - 1) / sampleParts }

// partsOf shares sampleLines out among the quarters by their counts (nil: unknown, so evenly); a
// stretch with no more lines than that is read at once.
func partsOf(s stretch, quarters []stretch, counts []int64) []part {
	var out []part
	if counts == nil {
		for _, q := range quarters {
			out = append(out, part{q, sampleLines / len(quarters)})
		}
		return out
	}
	total, most := int64(0), 0
	for i, n := range counts {
		total += n
		if n > counts[most] {
			most = i
		}
	}
	if total <= sampleLines {
		return []part{{s, sampleLines}}
	}
	left := sampleLines
	limits := make([]int, len(counts))
	for i, n := range counts {
		if n > 0 {
			limits[i] = max(1, int(float64(n)/float64(total)*sampleLines))
		}
		left -= limits[i]
	}
	limits[most] += left
	for i, n := range limits {
		if n > 0 {
			out = append(out, part{quarters[i], n})
		}
	}
	return out
}

// count counts the lines of each quarter by one query, or answers nil when the database can't in time:
// then the sample does without. An error is one that the reads after it would meet too.
func (a *analysisRoutes) count(ctx context.Context, t *turns, p logplan.Planned, s stretch) (counts []int64, err error) {
	quarters, step := quartersOf(s), stepOf(s)
	text := logplan.CountLines(p, step)
	if len(quarters) < sampleParts || len(text) > logplan.MaxSentBytes {
		return nil, nil
	}
	grid := pulsusdb.Grid{Start: s.to - (sampleParts-1)*step, End: s.to, Step: step}
	err = t.read(ctx, func() error {
		cctx, cancel := context.WithTimeout(ctx, a.lines.count)
		defer cancel()
		res, err := a.q.d.PulsusDB.LogQueryRange(cctx, t.rc, pulsusdb.LogRangeQuery{Query: text, Grid: grid,
			Window: pulsusdb.LogWindow{LoNs: grid.Start * 1e6, HiNs: grid.End * 1e6}, Limit: 1, MaxBodyBytes: 1 << 20})
		if err != nil || res.Series == nil {
			return err
		}
		defer func() { _ = res.Series.Close() }()
		sums := make([]int64, sampleParts)
		for {
			x, err := res.Series.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return err
			}
			for i, v := range x.Values {
				if i < len(sums) && x.Present[i] && v >= 0 && v < 1<<52 {
					sums[i] += int64(v)
				}
			}
		}
		if !res.Series.Completeness().Truncated {
			counts = sums
		}
		return nil
	})
	if tooLate(ctx, err) {
		return nil, nil
	}
	switch kindOf(err) {
	case 0, pulsusdb.KindTooBroad, pulsusdb.KindQueryInvalid, pulsusdb.KindProtocol:
		return counts, nil
	}
	return nil, err
}

// tooLate reports whether a read ended for want of time, its own or the run's: then the answer does without
// it. A run whose callers have gone, or that failed elsewhere, is another matter.
func tooLate(ctx context.Context, err error) bool {
	return !errors.Is(ctx.Err(), context.Canceled) && (kindOf(err) == pulsusdb.KindTimeout || errors.Is(err, context.DeadlineExceeded))
}

// kindOf is the kind of a call's error, 0 for none.
func kindOf(err error) pulsusdb.ErrorKind {
	var pe *pulsusdb.Error
	switch {
	case err == nil:
		return 0
	case errors.As(err, &pe):
		return pe.Kind
	}
	return -1
}

func toFieldValues(vs []logfields.Value) []api.LogFieldValue {
	out := make([]api.LogFieldValue, len(vs))
	for i, v := range vs {
		out[i] = api.LogFieldValue{Value: v.Value, Lines: v.Lines}
	}
	return out
}

func toParsers(ps []pulsusdb.FieldParser) []api.LogFieldParser {
	out := make([]api.LogFieldParser, len(ps))
	for i, p := range ps {
		out[i] = api.LogFieldParser(p)
	}
	return out
}

func toLogField(f logfields.Field) api.LogField {
	out := api.LogField{Name: f.Name, Source: api.LogFieldSource(f.Source), Parsers: toParsers(f.Parsers), Type: api.LogFieldType(f.Type),
		Lines: f.Lines, Distinct: f.Distinct, Min: f.Min, Max: f.Max, Values: toFieldValues(f.Values)}
	if f.Path != nil {
		out.Path = &f.Path
	}
	return out
}

// answerJSON writes a 200 body.
func answerJSON(w http.ResponseWriter, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, api.Internal, "internal error")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b)
}

// intIn is an optional number within its bounds.
func intIn(name string, v *int, lo, hi, def int) (int, *reqError) {
	if v == nil {
		return def, nil
	}
	return *v, rangeIf(*v < lo || *v > hi, "/"+name, name+" must be between "+strconv.Itoa(lo)+" and "+strconv.Itoa(hi))
}

func (a *analysisRoutes) serveFields(w http.ResponseWriter, r *http.Request) {
	var req fieldsRequest
	values := 0
	q, ok := a.read(w, r, &req, &req.fieldsCommon, maxFieldsRange, func(stretch) (e *reqError) {
		values, e = intIn("values", req.Values, 1, 10, 5)
		return e
	})
	if !ok {
		return
	}
	count := func(ctx context.Context) (*fieldsCounted, error) {
		s, err := a.sampleOf(ctx, a.turns(q.rc), q.planned, q.stretch)
		if err != nil {
			return nil, err
		}
		return countFields(s), nil
	}
	var v any
	var at time.Time
	var err error
	if req.Shared {
		v, at, err = a.countedOnce(r.Context(), q.rc, q.stretch, "fields", []string{q.planned.Query}, func(ctx context.Context) (any, int, error) {
			c, err := count(ctx)
			if err != nil {
				return nil, 0, err
			}
			return c, c.size(), nil
		})
	} else {
		v, err = a.run(r.Context(), key(q.rc, "sample", q.planned.Query, q.stretch.key()), func(ctx context.Context) (any, error) { return count(ctx) })
	}
	if err != nil {
		a.fail(w, r, err, q.planned)
		return
	}
	c := v.(*fieldsCounted)
	out := c.wire(values)
	out.Planned = toAPILogPlanned(q.planned.Wire())
	if req.Shared {
		ms := at.UnixMilli()
		out.From, out.To, out.AsOf = &q.stretch.from, &q.stretch.to, &ms
	}
	a.done(r, "logql_fields", q.rc, "lines", c.sample.Lines, "fields", len(out.Fields), "all", c.sample.Exact, "partial", c.sample.Partial, "shared", req.Shared)
	answerJSON(w, out)
}

// done logs an answer at debug: numbers only, never a query, a field or a value.
func (a *analysisRoutes) done(r *http.Request, msg string, rc *core.RequestCtx, kv ...any) {
	a.q.d.Logger.DebugContext(r.Context(), msg, append([]any{"tenant", rc.Tenant.Binding.Slug, "request_id", rc.RequestID}, kv...)...)
}

// fieldValues is the work of the second route.
type fieldValues struct {
	sample *sample
	field  *logfields.Field // nil: not in the sample
	values []logfields.Value
	exact  bool
	more   bool
	lines  int64 // the counts are of; -1 unknown
	reason api.LogqlFieldValuesResponseReason
	merged pulsusdb.Completeness
}

func (a *analysisRoutes) serveFieldValues(w http.ResponseWriter, r *http.Request) {
	var req fieldValuesRequest
	limit, source := 0, pulsusdb.FieldSource("")
	q, ok := a.read(w, r, &req, &req.fieldsCommon, maxFieldsRange, func(stretch) *reqError {
		if req.Field == nil {
			return required("field", false)
		}
		if req.Source != nil {
			source = pulsusdb.FieldSource(*req.Source)
			if !slices.Contains([]pulsusdb.FieldSource{pulsusdb.SourceLabel, pulsusdb.SourceMetadata, pulsusdb.SourceQuery, pulsusdb.SourceLine}, source) {
				return fieldError("/source", "field.range", "source must be label, metadata, query or line")
			}
		}
		var e *reqError
		limit, e = intIn("limit", req.Limit, 1, 100, 50)
		return firstError(rangeIf(*req.Field == "" || len(*req.Field) > maxFieldBytes, "/field", "field must be 1 to 300 bytes"), e)
	})
	if !ok {
		return
	}
	k := key(q.rc, "values", q.planned.Query, q.stretch.key(), *req.Field, string(source), strconv.Itoa(limit))
	v, err := a.run(r.Context(), k, func(ctx context.Context) (any, error) {
		return a.valuesOf(ctx, q, *req.Field, source, limit)
	})
	if err != nil {
		a.fail(w, r, err, q.planned)
		return
	}
	x := v.(*fieldValues)
	out := api.LogqlFieldValuesResponse{Planned: toAPILogPlanned(q.planned.Wire()), Sample: x.sample.wire(), Exact: x.exact,
		Values: toFieldValues(x.values), More: x.more, Completeness: toAPI(x.merged)}
	if x.field != nil {
		f := toLogField(*x.field)
		out.Field = &f
	}
	if x.lines >= 0 {
		out.Lines = &x.lines
	}
	if x.reason != "" {
		out.Reason = &x.reason
	}
	a.done(r, "logql_field_values", q.rc, "lines", x.sample.Lines, "values", len(x.values), "exact", x.exact, "reason", string(x.reason))
	answerJSON(w, out)
}

// valuesOf takes a sample, which says where the field is and what it is like, and then counts all lines
// by one query if that is worth its cost.
func (a *analysisRoutes) valuesOf(ctx context.Context, q asked, name string, source pulsusdb.FieldSource, limit int) (*fieldValues, error) {
	t := a.turns(q.rc)
	s, err := a.sampleOf(ctx, t, q.planned, q.stretch)
	if err != nil {
		return nil, err
	}
	out := &fieldValues{sample: s, lines: int64(s.Lines), merged: s.merged}
	f, ok := s.Field(name, source, limit)
	if ok {
		out.values, f.Values = f.Values, nil
		out.field, out.more = &f, f.Distinct > len(out.values)
	}
	parse := f.Source == pulsusdb.SourceLine || !logplan.SelectorOnly(q.planned.Query, q.planned.Class)
	switch {
	case ok && s.exact(f.Source), !ok && s.exact(pulsusdb.SourceLine) && !s.More:
		out.exact = true
		return out, nil
	case !ok:
		out.reason = api.LogqlFieldValuesResponseReasonNotInSample
	case f.IDLike():
		out.reason = api.LogqlFieldValuesResponseReasonManyValues
	case len(f.Parsers) > 1 || len(f.Parsers) == 1 && f.Path == nil:
		out.reason = api.LogqlFieldValuesResponseReasonManyPlaces
	case parse && (s.total < 0 || s.total > maxParsedLines):
		out.reason = api.LogqlFieldValuesResponseReasonManyLines
	}
	if out.reason != "" {
		return out, nil
	}
	ref := logplan.FieldRef{Name: f.Name, Path: f.Path}
	if len(f.Parsers) == 1 {
		ref.Parser = string(f.Parsers[0])
	}
	text, ok := logplan.CountValues(q.planned, ref, limit+1, q.stretch.to-q.stretch.from)
	if !ok {
		out.reason = api.LogqlFieldValuesResponseReasonNotCountable
		return out, nil
	}
	var values []logfields.Value
	cut := false
	complete := false
	err = t.read(ctx, func() error {
		cctx, cancel := context.WithTimeout(ctx, a.lines.values)
		defer cancel()
		rs, err := a.q.d.PulsusDB.LogQuery(cctx, q.rc, pulsusdb.LogInstantQuery{Query: text, At: time.UnixMilli(q.stretch.to)})
		if err != nil {
			return err
		}
		defer func() { _ = rs.Close() }()
		for {
			x, err := rs.Next()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return err
			}
			for _, l := range x.Labels {
				if l.Name == logplan.FieldOf(ref) && len(x.Values) > 0 && x.Present[0] {
					if len(l.Value) > logfields.MaxValueBytes {
						cut = true
						continue
					}
					values = append(values, logfields.Value{Value: l.Value, Lines: int64(x.Values[0])})
				}
			}
		}
		out.merged = mergeCompleteness(s.merged, rs.Completeness())
		complete = !rs.Completeness().Truncated
		return nil
	})
	if err != nil {
		if errors.Is(ctx.Err(), context.Canceled) {
			return nil, err
		}
		// The sample stands, with the reason; the database's own words stay here, since they can quote labels.
		switch k := kindOf(err); {
		case tooLate(ctx, err):
			out.reason = api.LogqlFieldValuesResponseReasonTooSlow
		case k == pulsusdb.KindTooBroad:
			out.reason = api.LogqlFieldValuesResponseReasonTooLarge
		case k == pulsusdb.KindBusy, k == pulsusdb.KindRateLimited:
			out.reason = api.LogqlFieldValuesResponseReasonBusy
		default:
			out.reason = api.LogqlFieldValuesResponseReasonFailed
		}
		return out, nil
	}
	if !complete { // the numbers may be too low
		out.reason = api.LogqlFieldValuesResponseReasonTooLarge
		return out, nil
	}
	logfields.SortValues(values)
	out.more = cut || len(values) > limit
	out.values = values[:min(limit, len(values))]
	out.exact, out.lines = true, s.total
	return out, nil
}

func (a *analysisRoutes) serveCompare(w http.ResponseWriter, r *http.Request) {
	var req compareRequest
	var ref stretch
	q, ok := a.read(w, r, &req, &req.fieldsCommon, maxCompare, func(s stretch) *reqError {
		if req.RefFrom == nil && req.RefTo == nil {
			ref = stretch{s.from - (s.to - s.from), s.from}
			return rangeIf(ref.from < 0, "/from", "the time before it starts before 1970")
		}
		if e := firstError(required("ref_from", req.RefFrom != nil), required("ref_to", req.RefTo != nil)); e != nil {
			return e
		}
		ref = stretch{*req.RefFrom, *req.RefTo}
		if e := ref.check("ref_from", "ref_to", maxCompare); e != nil {
			return e
		}
		if ref.from < s.to && s.from < ref.to {
			return fieldError("/ref_to", "compare.overlap", "the two stretches may not overlap")
		}
		return nil
	})
	if !ok {
		return
	}
	v, err := a.run(r.Context(), key(q.rc, "compare", q.planned.Query, q.stretch.key(), ref.key()), func(ctx context.Context) (any, error) {
		var both [2]*sample
		t := a.turns(q.rc)
		g, gctx := errgroup.WithContext(ctx)
		for i, s := range []stretch{q.stretch, ref} {
			g.Go(func() error {
				return a.caught(gctx, func() (err error) {
					both[i], err = a.sampleOf(gctx, t, q.planned, s)
					return err
				})
			})
		}
		return both, g.Wait()
	})
	if err != nil {
		a.fail(w, r, err, q.planned)
		return
	}
	both := v.([2]*sample)
	ds, enough, inText := logfields.Compare(&both[0].Tally, &both[1].Tally)
	out := api.LogqlCompareResponse{Planned: toAPILogPlanned(q.planned.Wire()), Enough: enough, EnoughInText: inText, MoreFields: both[0].More || both[1].More,
		Differences:  make([]api.LogDifference, len(ds)),
		Selection:    api.LogStretch{From: q.stretch.from, To: q.stretch.to, Sample: both[0].wire()},
		Reference:    api.LogStretch{From: ref.from, To: ref.to, Sample: both[1].wire()},
		Completeness: toAPI(mergeCompleteness(both[0].merged, both[1].merged))}
	for i, d := range ds {
		out.Differences[i] = api.LogDifference{Field: d.Field.Name, Source: api.LogFieldSource(d.Field.Source), Parsers: toParsers(d.Field.Parsers),
			Type: api.LogFieldType(d.Field.Type), Value: d.Value, Selection: api.LogShare{Lines: d.Sel, Share: d.SelS},
			Reference: api.LogShare{Lines: d.Ref, Share: d.RefS}, Change: d.SelS - d.RefS}
	}
	a.done(r, "logql_compare", q.rc, "lines", both[0].Lines, "ref_lines", both[1].Lines, "differences", len(ds))
	answerJSON(w, out)
}
