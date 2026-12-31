// Package traces plans TraceQL queries on the server (ADR-0021, T06-029): it substitutes the
// variables and the step and range macros by the TraceQL lexical rules and the contexts of
// T07-031, adds a board's filters to every `{ … }`, tells a search from numbers over time, asks a
// search for the status of its steps, and applies the size limits. Every function here is pure and
// imports only the standard library, the shared variable values (vars) and the filters
// (labelfilter). Nothing here logs or returns the query text or a variable value in an error, and no
// attribute is built in (SRF-085).
package traces

import (
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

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
// query selects itself is answered beside it. It isn't added when the status is selected already, nor when the query names
// another attribute that is called `status`, which the answer couldn't tell from it.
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
	// Status: a search answers the status of its steps, and no other attribute that is called `status` can be taken for it.
	Status bool
	// sub maps Expanded to the raw text, flt the filtered text to Expanded (nil: the same text). What stands in Query
	// after the filtered text is ours.
	sub, flt []segment
	filtered int // len of the filtered text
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

// ToSource maps a byte offset of the sent text to the raw text: a copied byte to itself, a byte of
// a substituted value to its reference's '$', one of a filter to where it was put in, one of the stage that was added to
// the end, and the end to the end; false out of range.
func (p Planned) ToSource(sentByte int) (rawByte int, ok bool) {
	if sentByte > len(p.Query) {
		return 0, false
	}
	at := min(sentByte, p.filtered)
	if p.flt != nil {
		if at, ok = mapped(p.flt, p.filtered, at); !ok {
			return 0, false
		}
	}
	return mapped(p.sub, len(p.Expanded), at)
}

// RateWindowMs is max(step + DefaultScrapeMs, 4 × DefaultScrapeMs), the window of the other
// planners at the same step (#303).
func RateWindowMs(stepMs int64) int64 {
	return max(stepMs+DefaultScrapeMs, 4*DefaultScrapeMs)
}

var durationUnits = []struct {
	unit string
	ms   int64
}{{"h", 3_600_000}, {"m", 60_000}, {"s", 1_000}}

// FormatDuration is the largest of h, m, s that divides ms (> 0), else "<ms>ms". Days are written in hours: TraceQL has no unit for them.
func FormatDuration(ms int64) string {
	for _, u := range durationUnits {
		if ms > 0 && ms%u.ms == 0 {
			return strconv.FormatInt(ms/u.ms, 10) + u.unit
		}
	}
	return strconv.FormatInt(ms, 10) + "ms"
}

// RangeSeconds is the window of $__range and $__range_s: rangeMs rounded to the nearest whole
// second, a half second up, and at least 1 s.
func RangeSeconds(rangeMs int64) int64 {
	return max(1, (rangeMs+500)/1000)
}

// pointerToken escapes a JSON pointer reference token (RFC 6901).
func pointerToken(s string) string {
	return strings.NewReplacer("~", "~0", "/", "~1").Replace(s)
}

func inputError(pointer, key, msg string) *PlanError {
	return &PlanError{Kind: ErrInput, Message: msg, Fields: []FieldError{{Pointer: pointer, MessageKey: key}}}
}

func validName(n string) bool {
	if n == "" || len(n) > maxNameLen || !isNameStart(n[0]) {
		return false
	}
	for i := 1; i < len(n); i++ {
		if !isNameByte(n[i]) {
			return false
		}
	}
	return true
}

// checkInputs is the text and vars checks, first error wins.
func checkInputs(in Inputs) *PlanError {
	if !utf8.ValidString(in.Query) {
		return inputError("/query", "field.range", "query must be UTF-8")
	}
	if len(in.Query) == 0 || len(in.Query) > MaxRawBytes {
		return inputError("/query", "field.range", "query must be 1 to 131072 bytes")
	}
	if len(in.Vars) > MaxVars {
		return inputError("/vars", "field.range", "vars must have at most 64 entries")
	}
	names := make([]string, 0, len(in.Vars))
	for n := range in.Vars {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if !validName(n) {
			return inputError("/vars/"+pointerToken(n), "field.pattern", "a variable name must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$")
		}
		if v := in.Vars[n]; !validValue(v) {
			return inputError("/vars/"+pointerToken(n), "field.range", vars.RangeMessage(v))
		}
	}
	if p := labelfilter.Check(in.Filters); p != nil {
		return inputError(p.Pointer, p.Key, p.Message)
	}
	return nil
}

func validValue(v vars.Value) bool {
	_, ok := vars.Check(v)
	return ok
}

// processingCap is the refusal of a substituted text over MaxExpandedBytes. It carries no plan.
func processingCap() *PlanError {
	return &PlanError{Kind: ErrProcessingCap,
		Message: "the substituted query is over 2097152 bytes, the most the server processes",
		Fields:  []FieldError{{Pointer: "/query", MessageKey: "query.too_large_to_plan"}}}
}

// namesError is one field per name, in first-reference order.
func namesError(kind PlanErrorKind, names []string, key, prefix, suffix string) *PlanError {
	e := &PlanError{Kind: kind, Message: prefix + "$" + strings.Join(names, ", $") + suffix}
	for _, n := range names {
		e.Fields = append(e.Fields, FieldError{Pointer: "/vars/" + pointerToken(n), MessageKey: key})
	}
	return e
}

// unrepresentableError is the T07-031 refusal: the refused names, the message naming the place of
// the first refused reference.
func unrepresentableError(names []string, where string) *PlanError {
	suffix := " cannot be written where it is referenced"
	if where != "" {
		suffix += " (in " + where + ")"
	}
	return namesError(ErrInput, names, "variable.unrepresentable", "the value of variable ", suffix)
}

// Prepared is a query checked and substituted with placeholder macros.
type Prepared struct {
	in          Inputs
	substituted string
}

// Prepare checks the inputs and substitutes the variables (each macro as a placeholder), before
// any I/O: the text and vars bounds, a missing variable, a value that cannot be written where it
// is referenced (T07-031, with the regex probe guard), a range macro without a window, and the
// processing cap.
func Prepare(in Inputs) (*Prepared, *PlanError) {
	if e := checkInputs(in); e != nil {
		return nil, e
	}
	count := substitute(in.Query, in.Vars, placeholders(), false, &vars.Guard{})
	if len(count.missing) > 0 {
		return nil, namesError(ErrVariableMissing, count.missing, "variable.missing", "no value for variable ", "")
	}
	if names, where := count.unrepresentable(); len(names) > 0 {
		return nil, unrepresentableError(names, where)
	}
	if count.rangeMacro && in.RangeMs <= 0 {
		return nil, inputError("/query", "query.no_window", "$__range, $__range_s and $__range_ms need a time window, and the request has none")
	}
	if count.size > MaxExpandedBytes {
		return nil, processingCap()
	}
	built := substitute(in.Query, in.Vars, placeholders(), true, nil)
	return &Prepared{in: in, substituted: built.text}, nil
}

// Substituted is the placeholder text: the byte guard reads it, nothing sends it.
func (p *Prepared) Substituted() string { return p.substituted }

// Plan substitutes the step macros at stepMs and the range macros from the window, adds the filters, tells a search from
// numbers over time, and applies the processing cap and the encoded-size limit. Numbers of a query about two steps of one
// request, or with an operator between steps, are refused: the source counts one `{ … }` only. So is a query that the filters
// wouldn't hold for.
func (p *Prepared) Plan(stepMs int64) (Planned, *PlanError) {
	if stepMs <= 0 {
		return Planned{}, inputError("/step_ms", "field.range", "step_ms must be positive")
	}
	m := macrosAt(stepMs, p.in.RangeMs)
	if substitute(p.in.Query, p.in.Vars, m, false, nil).size > MaxExpandedBytes {
		return Planned{}, processingCap()
	}
	sub := substitute(p.in.Query, p.in.Vars, m, true, nil)
	text, flt, refused := applyFilters(sub.text, p.in.Filters)
	if refused != nil {
		return Planned{}, refused
	}
	out := Planned{Query: text, Expanded: sub.text, StepMs: stepMs, Class: Classify(text), sub: sub.segs, flt: flt, filtered: len(text)}
	if e := out.Class.countable(); e != nil {
		return Planned{}, e
	}
	if selected, other := statusOf(text); out.Class.Kind == KindSearch && !other {
		if !selected && !out.Class.Hints {
			out.Query += statusStage
			selected = true
		}
		out.Status = selected
	}
	out.Bytes = len(out.Query)
	if EncodedTooLong(out.Query) {
		planned := out
		return Planned{}, &PlanError{Kind: ErrSentTooLarge, Message: "the planned query is over 7168 bytes once URL-encoded",
			Fields: []FieldError{{Pointer: "/query", MessageKey: "query.sent_too_large"}}, Planned: &planned}
	}
	return out, nil
}

// EncodedTooLong reports whether text is over MaxEncodedBytes once URL-encoded.
func EncodedTooLong(text string) bool { return len(url.QueryEscape(text)) > MaxEncodedBytes }

// LookupTooLong reports whether an attribute and a query of its values are over MaxEncodedBytes together once URL-encoded:
// both stand in the request line.
func LookupTooLong(tag, query string) bool {
	return len(url.PathEscape(tag))+len(url.QueryEscape(query)) > MaxEncodedBytes
}

// Plan is Prepare, then Plan at in.StepMs.
func Plan(in Inputs) (Planned, *PlanError) {
	p, err := Prepare(in)
	if err != nil {
		return Planned{}, err
	}
	return p.Plan(in.StepMs)
}

// atByte is PulsusDB's TraceQL position, "at byte N" with N a 0-based byte offset.
var atByte = regexp.MustCompile(`\bat byte (\d{1,9})\b`)

// RewriteAtByte replaces the offset of the first "at byte N" of msg with off; msg is unchanged
// without one.
func RewriteAtByte(msg string, off int) string {
	m := atByte.FindStringSubmatchIndex(msg)
	if m == nil {
		return msg
	}
	return msg[:m[2]] + strconv.Itoa(off) + msg[m[3]:]
}
