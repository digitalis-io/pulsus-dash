package pulsusdb

import (
	"context"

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

// Warnings of the calls.
const (
	jobsCut      = "the search stopped early; more may match"
	moreTraces   = "more traces match than these most recent ones"
	valuesLeft   = "values that a query can't name were left out: too long, or of another type"
	tagsLeft     = "attributes with names of over 1024 bytes were left out"
	noSeriesInfo = "nothing matched"
)

// TraceSearchQuery is a trace search.
type TraceSearchQuery struct {
	Query          string // the planned text, sent byte for byte (T07-002)
	StartNs, EndNs int64
	Limit          int // 1..MaxTraceLimit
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
}

// TraceSearchResult is a search's traces, the most recent first.
type TraceSearchResult struct {
	Traces       []TraceSummary
	Completeness Completeness
}

// TraceSearch runs a search and returns its traces after the whole body was read. It asks for one more than q.Limit, by
// which it knows whether there are more.
func (c *Client) TraceSearch(ctx context.Context, rc *core.RequestCtx, q TraceSearchQuery) (*TraceSearchResult, error) {
	return nil, protocolError()
}

// TraceMetricsQuery is a TraceQL query for numbers over time, on the grid.
type TraceMetricsQuery struct {
	Query string // the planned text
	Grid  Grid
	// OfSteps: the function measures steps, so a point without a value had none; else it is 0.
	OfSteps bool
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
	return nil, Completeness{}, protocolError()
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
	return nil, protocolError()
}

// TraceValue is a value of an attribute with its type: string, int, float, bool, duration or keyword.
type TraceValue struct{ Type, Value string }

// TraceValuesQuery is a lookup of an attribute's values.
type TraceValuesQuery struct {
	Tag            string // the attribute as the source writes it, without quotes
	Keyword        bool   // its values are keywords
	Query          string // "" = none; sent as q
	StartNs, EndNs int64
	Limit          int // applied here, within MaxValues
}

// TraceValuesResult is an attribute's values.
type TraceValuesResult struct {
	Values       []TraceValue
	Completeness Completeness
}

// TraceTagValues lists the values of an attribute (Metadata timeout). One that couldn't be asked for as it stands, too
// long or of a type that no query can name, is left out, and Completeness says so.
func (c *Client) TraceTagValues(ctx context.Context, rc *core.RequestCtx, q TraceValuesQuery) (*TraceValuesResult, error) {
	return nil, protocolError()
}
