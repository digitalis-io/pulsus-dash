// Package traces plans TraceQL queries on the server (ADR-0021, T06-029). Not built yet.
package traces

import (
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// Limits of a plan.
const (
	MaxRawBytes   = 131_072
	MaxVars       = 64
	MaxValueBytes = 4_096
	// MaxExpandedBytes is the processing cap, the request-body limit (T06-021).
	MaxExpandedBytes = 2 << 20
	// MaxEncodedBytes bounds len(url.QueryEscape(Query)): the traces API is GET only, so the
	// request line stays under the core's 8 KiB.
	MaxEncodedBytes = 7_168
	// DefaultScrapeMs is S of $__rate_interval, the value of the other planners.
	DefaultScrapeMs = 15_000
)

// statusStage asks a search for the status of the steps it answers: only so can it say whether one failed. What the
// query selects itself is answered beside it.
const statusStage = " | select(status)"

// Inputs are what a route hands the planner: the raw text and the request members.
type Inputs struct {
	Query  string
	Vars   map[string]vars.Value
	StepMs int64 // the grid step
	// RangeMs is the request window, to − from, for $__range, $__range_s and $__range_ms; 0 = none.
	RangeMs int64
	// Filters are a board's (T07-039): each is added to every `{ … }` as `.name = "value"`.
	Filters []labelfilter.Filter
}

// Planned is a plan: the text sent to PulsusDB and what the client reads of it.
type Planned struct {
	Query    string // sent: Expanded with the filters and, for a search, statusStage
	Expanded string // the raw text with the variables and macros put in
	Bytes    int    // len(Query)
	StepMs   int64
	Class    Class // of Query
}

// PlannedWire is the wire form of a plan (OpenAPI TraceqlPlannedQuery).
type PlannedWire struct {
	Query    string `json:"query"`
	Expanded string `json:"expanded"`
	Bytes    int    `json:"bytes"`
	StepMs   int64  `json:"step_ms"`
}

// Wire is the plan's wire form.
func (p Planned) Wire() PlannedWire {
	return PlannedWire{Query: p.Query, Expanded: p.Expanded, Bytes: p.Bytes, StepMs: p.StepMs}
}

// ToSource maps a byte offset of the sent text to the raw text.
func (p Planned) ToSource(int) (rawByte int, ok bool) { return 0, false }

// Prepared is a query checked and substituted with placeholder macros.
type Prepared struct{ in Inputs }

// Prepare checks the inputs.
func Prepare(in Inputs) (*Prepared, *PlanError) { return &Prepared{in}, nil }

// Substituted is the placeholder text.
func (p *Prepared) Substituted() string { return "" }

// Plan plans at the step.
func (p *Prepared) Plan(int64) (Planned, *PlanError) { return Planned{}, nil }

// Plan is Prepare, then Plan at in.StepMs.
func Plan(Inputs) (Planned, *PlanError) { return Planned{}, nil }

// EncodedTooLong reports whether text is over MaxEncodedBytes once URL-encoded.
func EncodedTooLong(string) bool { return false }

// RewriteAtByte replaces the offset of the first "at byte N" of msg with off.
func RewriteAtByte(string, int) string { return "" }
