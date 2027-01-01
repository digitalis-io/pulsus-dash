package pulsusdb

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// The calls of the search over traces (T06-031) on PulsusDB's native traces API: GET only, JSON bodies. The API has no
// timeout parameter, so none is sent: the caller's deadline cancels the request (T06-010). A call is sent again only
// before a body has begun (T06-009).

// Bounds of the calls.
const (
	MaxTraceLimit = 1000 // traces of a search
	// MaxTracePoints is the most points of all series of an answer, less than Limits.MaxPoints: the answer is held whole.
	MaxTracePoints = 500_000
	// maxTraceBody is the most that is read of a search: 1,000 traces with 100 steps each are about 25 MB.
	maxTraceBody = 64 << 20
	// traceSpans is how many steps a search answers of each trace, the most that the source takes.
	traceSpans = 100
	// maxTagKey is the longest key of an attribute that is listed; a longer one couldn't be asked for.
	maxTagKey = 1024
)

// noSeriesText is what PulsusDB answers with a 500 when nothing matches a query with `by` and `topk` or `bottomk`.
var noSeriesText = regexp.MustCompile(`^clickhouse: decode: a series of 0 key values for \d+ keys?\s*$`)

// Warnings of the calls.
const (
	jobsCut      = "the search stopped early; more may match"
	moreTraces   = "more traces match than these most recent ones"
	valuesLeft   = "values that a query can't name were left out: too long, or of another type"
	tagsLeft     = "attributes with names of over 1024 bytes were left out"
	seriesLeft   = "series with a list as a label were left out"
	noValueInfo  = "where a value is null there was no step, or the number was 0: the source does not say which"
	noSeriesInfo = "nothing matched"
)

// TraceSearchQuery is a trace search.
type TraceSearchQuery struct {
	Query          string // the planned text, sent byte for byte (T07-002)
	StartNs, EndNs int64
	Limit          int // 1..MaxTraceLimit
	// Status: the query asks for the status of the steps, and nothing else in it is called `status`. Without it Failed is unknown.
	Status bool
	// PerTrace is how many of its steps are answered of each trace; 0 is as many as the source gives. Matched counts all.
	PerTrace int
}

// TraceFailed is whether a step that was found failed.
type TraceFailed uint8

// Unknown: the search didn't say.
const (
	FailedUnknown TraceFailed = iota
	FailedNo
	FailedYes
)

// TraceSummary is one trace of a search.
type TraceSummary struct {
	TraceID    string // 32 lowercase hex
	Name       string // of the first step; "" when it wasn't received
	StartNs    int64
	DurationNs int64 // to the millisecond, unless the longest step was found
	Matched    int   // steps that were found
	Failed     TraceFailed
	// FoundNs and FoundFor are when a step that was found began and how long it took, that of the first one answered.
	FoundNs, FoundFor int64
}

// TraceSearchResult is a search's traces, the most recent first.
type TraceSearchResult struct {
	Traces       []TraceSummary
	Completeness Completeness
}

// TraceSearch runs a search and returns its traces after the whole body was read. It asks for one more than q.Limit, by
// which it knows whether there are more.
func (c *Client) TraceSearch(ctx context.Context, rc *core.RequestCtx, q TraceSearchQuery) (*TraceSearchResult, error) {
	if q.Limit < 1 || q.Limit > MaxTraceLimit || q.StartNs < 0 || q.EndNs < q.StartNs {
		return nil, protocolError()
	}
	steps := q.PerTrace
	if steps <= 0 || steps > traceSpans {
		steps = traceSpans
	}
	cl := call{route: "traces_search", method: http.MethodGet, path: "/api/traces/v1/search", query: q.Query,
		form: url.Values{"q": {q.Query}, "start": {nsParam(q.StartNs)}, "end": {nsParam(q.EndNs)},
			"limit": {strconv.Itoa(q.Limit + 1)}, "spss": {strconv.Itoa(steps)}},
		inputs: []guardInput{{"query", q.Query}}, limit: min(c.o.Limits.DataBody, maxTraceBody), capped: true, retry: true}
	out := &TraceSearchResult{Traces: []TraceSummary{}}
	var jobs jobCount
	comp, err := c.traceObject(ctx, rc, cl, 0, func(d *upstreamDecoder, b *compBuilder, key string) error {
		switch key {
		case "traces":
			return eachElement(d, func() error {
				s, err := readSummary(d, q.Status)
				switch {
				case err != nil:
				case len(out.Traces) < q.Limit:
					out.Traces = append(out.Traces, s)
				case !b.c.Truncated:
					b.c.Truncated = true
					b.c.Infos = append(b.c.Infos, moreTraces)
				}
				return err
			}, tokObjStart)
		case "metrics":
			return jobs.read(d)
		}
		return skipValue(d)
	}, jobs.mark)
	if err != nil {
		return nil, err
	}
	// The source orders by the steps that it found.
	slices.SortStableFunc(out.Traces, func(x, y TraceSummary) int {
		switch {
		case x.StartNs > y.StartNs:
			return -1
		case x.StartNs < y.StartNs:
			return 1
		}
		return 0
	})
	out.Completeness = comp
	return out, nil
}

// TraceMetricsQuery is a TraceQL query for numbers over time, on the grid.
type TraceMetricsQuery struct {
	Query string // the planned text
	Grid  Grid
	// OfSteps: the function measures steps, so a point without a value has no number; else it is 0. The source may leave out
	// a measure of 0, too, so for all but durations Completeness says that it isn't known.
	OfSteps bool
	// Time: it measures a duration, which is hardly ever 0.
	Time bool
	// Ranked: the query has by and topk or bottomk, for which the source answers 500 when nothing matches.
	Ranked bool
}

// TraceSeries is a series whose labels keep their types.
type TraceSeries struct {
	Series
	// Types are the types of Labels, in their order: string, int, float, bool or keyword. Key differs for "1" and 1.
	Types []string
}

// TraceMetricsRange returns the series of a query on q.Grid, in PulsusDB's order, after the body was read (T06-011
// case 4). Labels are sorted; a point without a number is not present (T04-005). Series past MaxTracePoints are cut, and reading
// ends there.
func (c *Client) TraceMetricsRange(ctx context.Context, rc *core.RequestCtx, q TraceMetricsQuery) ([]*TraceSeries, Completeness, error) {
	g := q.Grid
	if g.Step <= 0 || g.Start < 0 || g.End < g.Start || g.End > maxGridMs {
		return nil, Completeness{}, protocolError()
	}
	cl := call{route: "traces_metrics", method: http.MethodGet, path: "/api/traces/v1/metrics/query_range", query: q.Query,
		form:   url.Values{"q": {q.Query}, "start": {nsParam(g.Start * 1e6)}, "end": {nsParam(g.End * 1e6)}, "step": {stepParam(g)}},
		inputs: []guardInput{{"query", q.Query}}, limit: c.o.Limits.DataBody, capped: true, retry: true, noSeries: q.Ranked}
	md := &metricsDecoder{grid: g, max: min(c.o.Limits.MaxPoints, MaxTracePoints), ofSteps: q.OfSteps, time: q.Time, out: []*TraceSeries{}}
	var jobs jobCount
	comp, err := c.traceObject(ctx, rc, cl, 0, func(d *upstreamDecoder, b *compBuilder, key string) error {
		switch key {
		case "series":
			return md.series(d, b)
		case "metrics":
			return jobs.read(d)
		}
		return skipValue(d)
	}, func(b *compBuilder) {
		jobs.mark(b)
		md.mark(b)
	})
	var pe *Error
	if errors.As(err, &pe) && pe.noSeries {
		b := newComp(upstreamHeaders{QueryID: pe.QueryID, ReadCacheThroughMs: -1}, c.o.Limits)
		b.c.Infos = append(b.c.Infos, noSeriesInfo)
		return md.out, b.finish(), nil
	}
	if err != nil {
		return nil, Completeness{}, err
	}
	return md.out, comp, nil
}

// TraceTag is the key of an attribute with the source's name of its scope.
type TraceTag struct{ Scope, Key string }

// TraceTagsResult is the attributes there are.
type TraceTagsResult struct {
	Tags         []TraceTag
	Completeness Completeness
}

// TraceTags lists the attributes of scope, or with "" of all scopes, that keep accepts; at most MaxValues (Metadata
// timeout).
func (c *Client) TraceTags(ctx context.Context, rc *core.RequestCtx, scope string, keep func(scope string) bool) (*TraceTagsResult, error) {
	form := url.Values{}
	if scope != "" {
		form.Set("scope", scope)
	}
	cl := call{route: "traces_tags", method: http.MethodGet, path: "/api/traces/v1/tags", form: form,
		limit: c.o.Limits.MetaBody, capped: true, retry: true}
	out := &TraceTagsResult{Tags: []TraceTag{}}
	comp, err := c.traceObject(ctx, rc, cl, c.o.Timeouts.Metadata, func(d *upstreamDecoder, b *compBuilder, key string) error {
		switch key {
		case "scopes":
			return eachElement(d, func() error {
				tags, err := readTagScope(d, b, keep, c.o.Limits.MaxValues-len(out.Tags))
				out.Tags = append(out.Tags, tags...)
				return err
			}, tokObjStart)
		case "truncated":
			return b.flag(d)
		}
		return skipValue(d)
	}, nil)
	if err != nil {
		return nil, err
	}
	out.Completeness = comp
	return out, nil
}

// TraceValue is a value of an attribute with its type: string, int, float, bool, duration or keyword.
type TraceValue struct{ Type, Value string }

// TraceValuesQuery is a lookup of an attribute's values.
type TraceValuesQuery struct {
	Tag            string // the attribute as the source writes it, without quotes
	Keyword        bool   // its values are keywords
	Query          string // "" = none; sent as q
	StartNs, EndNs int64  // none is sent without an end: the values of an attribute alone are of all time
	Limit          int    // applied here, within MaxValues
}

// TraceValuesResult is an attribute's values.
type TraceValuesResult struct {
	Values       []TraceValue
	Seen         int // how many the source gave, with those left out
	Completeness Completeness
}

// TraceTagValues lists the values of an attribute (Metadata timeout). One that couldn't be asked for as it stands, too
// long or of a type that no query can name, is left out, and Completeness says so.
func (c *Client) TraceTagValues(ctx context.Context, rc *core.RequestCtx, q TraceValuesQuery) (*TraceValuesResult, error) {
	form := url.Values{}
	if q.EndNs > 0 {
		form.Set("start", nsParam(q.StartNs))
		form.Set("end", nsParam(q.EndNs))
	}
	var in []guardInput
	if q.Query != "" {
		form.Set("q", q.Query)
		in = []guardInput{{"query", q.Query}}
	}
	cl := call{route: "traces_tag_values", method: http.MethodGet, path: "/api/traces/v1/tag/" + url.PathEscape(q.Tag) + "/values",
		form: form, inputs: in, query: q.Query, limit: c.o.Limits.MetaBody, capped: true, retry: true, cut: c.cutOf(q.Limit)}
	out := &TraceValuesResult{Values: []TraceValue{}}
	left := false
	comp, err := c.traceObject(ctx, rc, cl, c.o.Timeouts.Metadata, func(d *upstreamDecoder, b *compBuilder, key string) error {
		switch key {
		case "tagValues":
			return eachElement(d, func() error {
				v, ok, err := readTagValue(d, q.Keyword)
				out.Seen++
				switch {
				case err != nil:
				case !ok:
					left = true
				case len(out.Values) >= cl.cut:
					b.c.Truncated = true
				default:
					out.Values = append(out.Values, v)
				}
				return err
			}, tokObjStart)
		case "truncated":
			return b.flag(d)
		}
		return skipValue(d)
	}, func(b *compBuilder) {
		if left {
			b.c.Truncated = true
			b.c.Warnings = append(b.c.Warnings, valuesLeft)
		}
	})
	if err != nil {
		return nil, err
	}
	out.Completeness = comp
	return out, nil
}

// traceObject runs cl and decodes its body, one JSON object, member by member: member must read
// the whole value of key, or return errEnough when the rest of the body isn't needed. finish, if set, runs on the completeness before it is final. timeout > 0
// bounds the call (the lookups); else only the caller's deadline does. Each call's goroutine owns
// its decode; the body is closed and the slot freed before it returns.
func (c *Client) traceObject(ctx context.Context, rc *core.RequestCtx, cl call, timeout time.Duration,
	member func(d *upstreamDecoder, b *compBuilder, key string) error, finish func(b *compBuilder)) (Completeness, error) {
	start := time.Now()
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	resp, err := c.do(ctx, rc, cl)
	if err != nil {
		c.logCall(ctx, rc, cl.route, start, resp, err)
		return Completeness{}, err
	}
	defer resp.close()
	comp := newComp(resp.hdr, c.o.Limits)
	if resp.format == formatJSON {
		d := newUpstreamDecoder(resp.body, resp.red)
		if cl.one != nil {
			d.keep = traceString
		}
		err = decodeObject(d, func(key string) error { return member(d, comp, key) })
		if cl.one != nil && IsBodyCap(err) {
			cl.one.capped()
			err = nil
		}
	} else {
		err = protocolError() // the traces bodies have one decoder
	}
	if err != nil && !errors.Is(err, errEnough) {
		err = resp.stamp(readError(ctx, err))
		var pe *Error
		if errors.As(err, &pe) {
			pe.QueryID = resp.hdr.QueryID
		}
		c.logCall(ctx, rc, cl.route, start, resp, err)
		return Completeness{}, err
	}
	if finish != nil {
		finish(comp)
	}
	c.logCall(ctx, rc, cl.route, start, resp, nil)
	return comp.finish(), nil
}
