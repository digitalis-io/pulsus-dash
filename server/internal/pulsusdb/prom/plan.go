// Package prom plans PromQL queries on the server (ADR-0021, plan #112): it substitutes
// variables and the step macros, reads the query's shape with the upstream PromQL parser,
// classifies its reserved selectors (T07 §4.1 step 1a), applies the bare-counter and
// bare-histogram rate rewrites and the 65 536-byte limit on the final planned text. Every
// function here is pure: metric types come from the caller (TypesSource). Nothing here logs or
// returns the query text or a variable value in an error.
package prom

import (
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/vars"
)

// Limits of a plan (plan #112 §3.1).
const (
	MaxRawBytes   = 131_072
	MaxSentBytes  = 65_536
	MaxVars       = 64
	MaxValueBytes = 4_096
	// MaxExpandedBytes is the processing cap, the request-body limit (T06-021): a substituted
	// text over it is refused (row 9) even if a rewrite would shrink it.
	MaxExpandedBytes = 2 << 20
	// DefaultScrapeMs is the scrape interval S of ADR-0021 of a query without a data interval of
	// its own (Inputs.ScrapeMs, #888).
	DefaultScrapeMs = 15_000
)

// Kind is the query kind of a route.
type Kind int

// The query kinds.
const (
	KindRange Kind = iota + 1
	KindInstant
)

// Inputs are what a route hands the planner: the raw text and the request members.
type Inputs struct {
	Query string
	Vars  map[string]vars.Value // legacy strings and the structured values of plan #289 §3.4
	Kind  Kind
	Rate  bool
	// StepMs is the base step: range, the PromGrid step; instant, step_ms or 0.
	StepMs int64
	// RangeMs is the request window, to − from, for $__range, $__range_s and $__range_ms: range,
	// the request's; instant, the request's range_ms (#563), or 0 when it has none.
	RangeMs int64
	// ScrapeMs is the data interval S of the query (scrape_ms): 0 is DefaultScrapeMs. It sets the
	// rate window alone (RateWindowMs), of $__rate_interval and of the rate rewrites.
	ScrapeMs int64
	// Filters are the label filters (#193): every selector gains each as an equality matcher.
	Filters []labelfilter.Filter
	// Rank is the statistic of a stable top-k (SRF-079, T07-032), range only; RankNone ranks per
	// step (today's behaviour).
	Rank RankBy
	// RegexVars are the variables an alert rule fans out over (T16-034); panels never set it. Each
	// must be the whole value of a positive selector matcher, `l="$v"` or `l=~"$v"`, else the plan
	// is refused rule.fanout.partialUse; with several values or All, `l="$v"` is written
	// `l=~"<the regex rendering>"`, so one query covers every value.
	RegexVars []string
}

// Planned is a plan: the text sent to PulsusDB and the facts the client reads.
type Planned struct {
	Query, Expanded                       string // sent text; substituted text before the rate rewrite
	Bytes                                 int    // len(Query)
	ValueType                             ValueType
	RateCandidate, RateApplied, Histogram bool
	// Partition: the values are the parts of a whole (T22 §4.5, #175): a top-level `count by
	// (L)`, or `sum by (L) (rate|increase(m[…]))` of a counter m by its metric types.
	Partition            bool
	StepMs, RateWindowMs int64 // RateWindowMs is 0 unless RateApplied
	// Rank is the applied stable top-k (T07-032), nil unless applied; Decline is why a ranked
	// request runs per step, and DeclineSeries the series read before the cap (too_many).
	Rank          *Rank
	Decline       RankDecline
	DeclineSeries int
	// Top is how the answer was cut to its highest series (T07-043), nil when it is whole. The route
	// sets it: the text doesn't change with it.
	Top *TopWire
	// rankBy is the request's statistic, and ranked whether the text has a topk or bottomk: the
	// wire rank is present iff both.
	rankBy RankBy
	ranked bool
	// sub maps Expanded to the raw text, flt the filtered text to Expanded (nil: no filters, the
	// identity) and rw the sent text to the filtered text.
	sub, flt, rw []segment
}

// PlannedWire is the wire form of a plan (OpenAPI PlannedQuery).
type PlannedWire struct {
	Query         string `json:"query"`
	Expanded      string `json:"expanded"`
	Bytes         int    `json:"bytes"`
	ValueType     string `json:"value_type"`
	RateCandidate bool   `json:"rate_candidate"`
	RateApplied   bool   `json:"rate_applied"`
	Histogram     bool   `json:"histogram"`
	Partition     bool   `json:"partition,omitempty"`
	StepMs        int64  `json:"step_ms,omitempty"`
	RateWindowMs  int64  `json:"rate_window_ms,omitempty"`
	// Rank is present iff the request ranked and the text has a topk or bottomk (T07-032).
	Rank *RankWire `json:"rank,omitempty"`
	// Top is present iff the answer was cut to its highest series (T07-043).
	Top *TopWire `json:"top,omitempty"`
}

// Wire is the plan's wire form.
func (p Planned) Wire() PlannedWire {
	return PlannedWire{Query: p.Query, Expanded: p.Expanded, Bytes: p.Bytes, ValueType: string(p.ValueType),
		RateCandidate: p.RateCandidate, RateApplied: p.RateApplied, Histogram: p.Histogram,
		Partition: p.Partition, StepMs: p.StepMs, RateWindowMs: p.RateWindowMs, Rank: p.rankWire(), Top: p.Top}
}

// ToSource maps a byte offset of the sent text to the raw text (plan #112 §4.2): none inside a
// rewrite prefix or suffix (its first byte included), or out of range; a byte of an inserted
// label filter maps to its insertion point (#193).
func (p Planned) ToSource(sentByte int) (rawByte int, ok bool) {
	f, ok := at(p.rw, len(p.Query), sentByte)
	if !ok {
		return 0, false
	}
	e := f
	if p.flt != nil {
		if e, ok = at(p.flt, p.filteredLen(), f); !ok {
			return 0, false
		}
	}
	return at(p.sub, len(p.Expanded), e)
}

// filteredLen is the length of the filtered text: the rw map's input side.
func (p Planned) filteredLen() int {
	if p.flt == nil {
		return len(p.Expanded)
	}
	last := p.flt[len(p.flt)-1]
	return last.sentFrom + last.sentLen
}

// Source is the data source a query reads (T07 §4.1 step 1a).
type Source string

// The sources.
const (
	SourcePulsusDB Source = "pulsus_db"
	SourceVirtual  Source = "virtual"
	SourceMixed    Source = "mixed"
)

// Class is the classification of a query: its source, the reserved names it reads (first
// appearance, distinct) and the largest of their step floors.
type Class struct {
	Source   Source
	Reserved []string
	FloorMs  int64
}

// reservedFloors are the virtual metric names of T07 §0 and their step floors (T07 §4.3).
var reservedFloors = map[string]int64{"ALERTS": 15_000, "ALERTS_FOR_STATE": 15_000, "pulsus_anomaly_score": 300_000}

// ClassifyShape classifies a shape (plan #112 §4.3): selectors without a metric name are not
// counted (T07 §4.11 decides them at Lower), and an unknown shape is pulsus_db; the T07-020
// byte guard covers both.
func ClassifyShape(s Shape) Class {
	c := Class{Source: SourcePulsusDB, Reserved: []string{}}
	for _, m := range s.Metrics {
		if f, ok := reservedFloors[m]; ok {
			c.Reserved = append(c.Reserved, m)
			c.FloorMs = max(c.FloorMs, f)
		}
	}
	switch {
	case len(c.Reserved) == 0:
	case len(c.Reserved) == len(s.Metrics):
		c.Source = SourceVirtual
	default:
		c.Source = SourceMixed
	}
	return c
}

// FloorStep is stepMs when floorMs ≤ 0, else the least multiple of floorMs at least stepMs
// (T07 §4.3).
func FloorStep(stepMs, floorMs int64) int64 {
	if floorMs <= 0 || stepMs <= 0 {
		return stepMs
	}
	return (stepMs + floorMs - 1) / floorMs * floorMs
}

// RateWindowMs is max(step + S, 4 × S) (#303) for the data interval S = scrapeMs (#888), or
// DefaultScrapeMs when scrapeMs is 0: the conventional window, one scrape longer than the step and
// at least four scrapes, so a rate follows the step and keeps its short spikes.
func RateWindowMs(stepMs, scrapeMs int64) int64 {
	if scrapeMs <= 0 {
		scrapeMs = DefaultScrapeMs
	}
	return max(stepMs+scrapeMs, 4*scrapeMs)
}

var durationUnits = []struct {
	unit string
	ms   int64
}{{"d", 86_400_000}, {"h", 3_600_000}, {"m", 60_000}, {"s", 1_000}}

// FormatDuration is the largest of d, h, m, s that divides ms (> 0), else "<ms>ms".
func FormatDuration(ms int64) string {
	for _, u := range durationUnits {
		if ms > 0 && ms%u.ms == 0 {
			return strconv.FormatInt(ms/u.ms, 10) + u.unit
		}
	}
	return strconv.FormatInt(ms, 10) + "ms"
}

// RangeSeconds is the window of $__range and $__range_s (#291): rangeMs rounded to the nearest
// whole second, a half second up, and at least 1 s, so a sub-second window is never a zero range.
// $__range_ms is rangeMs itself.
func RangeSeconds(rangeMs int64) int64 {
	return max(1, (rangeMs+500)/1000)
}

// noWindow is the refusal of a range macro without a window (#291): an instant request without
// range_ms (#563) has no from and to, so $__range has no value.
func noWindow() *PlanError {
	return inputError("/query", "query.no_window", "$__range, $__range_s and $__range_ms need a time window, and the request has none")
}

// Prepared is a query checked, substituted with placeholder macros and classified.
type Prepared struct {
	in          Inputs
	substituted string
	shape       Shape
	class       Class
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

// checkInputs is rows 1–5 of §3.1, first error wins.
func checkInputs(in Inputs) *PlanError {
	if !utf8.ValidString(in.Query) {
		return inputError("/query", "field.range", "query must be UTF-8")
	}
	if len(in.Query) == 0 || len(in.Query) > MaxRawBytes {
		return inputError("/query", "field.range", "query must be 1 to 131072 bytes")
	}
	if e := checkVars(in.Vars); e != nil {
		return e
	}
	if p := labelfilter.Check(in.Filters); p != nil {
		return filterError(p)
	}
	if !ValidRank(in.Rank) {
		return inputError("/rank", "field.range", "rank must be mean, max, p95 or last")
	}
	return nil
}

// CheckVars is rows 3–5 of §3.1 alone: the count, the names and the values of vs (the value
// route's label_values(label), which plans no selector, #289).
func CheckVars(vs map[string]vars.Value) *PlanError { return checkVars(vs) }

func checkVars(vs map[string]vars.Value) *PlanError {
	if len(vs) > MaxVars {
		return inputError("/vars", "field.range", "vars must have at most 64 entries")
	}
	names := make([]string, 0, len(vs))
	for n := range vs {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		if !validName(n) {
			return inputError("/vars/"+pointerToken(n), "field.pattern", "a variable name must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$")
		}
		if v := vs[n]; !validValue(v) {
			return inputError("/vars/"+pointerToken(n), "field.range", vars.RangeMessage(v))
		}
	}
	return nil
}

// validValue is row 5 for one value (vars.Check).
func validValue(v vars.Value) bool {
	_, ok := vars.Check(v)
	return ok
}

// unrepresentableError is row 7b and T07-031 (plan #289 §3.4): the refused names, the message
// naming the place of the first refused reference.
func unrepresentableError(names []string, where string) *PlanError {
	suffix := " cannot be written where it is referenced"
	if where != "" {
		suffix += " (in " + where + ")"
	}
	return namesError(ErrInput, names, "variable.unrepresentable", "the value of variable ", suffix)
}

// namesError is one refusal naming variables: "<prefix>$a, $b<suffix>", one field per name.
func namesError(kind PlanErrorKind, names []string, key, prefix, suffix string) *PlanError {
	e := &PlanError{Kind: kind, Message: prefix + "$" + strings.Join(names, ", $") + suffix}
	for _, n := range names {
		e.Fields = append(e.Fields, FieldError{Pointer: "/vars/" + pointerToken(n), MessageKey: key})
	}
	return e
}

// partialUseError is the refusal of a fan-out variable used other than as the whole value of a
// positive selector matcher (T16-034), one field per name.
func partialUseError(names []string) *PlanError {
	return namesError(ErrInput, names, "rule.fanout.partialUse", "the fan-out variable ",
		` must be the whole value of a selector matcher (l="$v" or l=~"$v")`)
}

// processingCap is the refusal of a substituted text over MaxExpandedBytes (row 9). It carries no
// plan: nothing was planned.
func processingCap() *PlanError {
	return &PlanError{Kind: ErrProcessingCap,
		Message: "the substituted query is over 2097152 bytes, the most the server processes",
		Fields:  []FieldError{{Pointer: "/query", MessageKey: "query.too_large_to_plan"}}}
}

// Prepare checks the inputs, substitutes the variables (each macro as its placeholder: "1s" for
// a duration, "1" for $__range_s and $__range_ms), reads the shape and classifies it: rows 1–5, 7,
// 7b (plan #118 §4.3), 8, 8b (a range macro without a window, #291) and 9 of §3.1, before any I/O.
func Prepare(in Inputs) (*Prepared, *PlanError) {
	if e := checkInputs(in); e != nil {
		return nil, e
	}
	count := substitute(in.Query, in.Vars, placeholders(), false, scanOptions{guard: &vars.Guard{}, regexVars: in.RegexVars})
	if len(count.missing) > 0 {
		return nil, namesError(ErrVariableMissing, count.missing, "variable.missing", "no value for variable ", "")
	}
	if len(count.partial) > 0 {
		return nil, partialUseError(count.partial)
	}
	// Row 7b and T07-031 depend only on the raw text and the values, never on the step (plan #118
	// §4.3, plan #289 §3.4).
	if names, where := count.unrepresentable(); len(names) > 0 {
		return nil, unrepresentableError(names, where)
	}
	if count.macro && in.StepMs == 0 {
		return nil, inputError("/step_ms", "field.required", "step_ms is required for $__interval and $__rate_interval")
	}
	if count.rangeMacro && in.RangeMs <= 0 {
		return nil, noWindow()
	}
	if count.size > MaxExpandedBytes {
		return nil, processingCap()
	}
	text := substitute(in.Query, in.Vars, placeholders(), true, scanOptions{regexVars: in.RegexVars}).text
	shape := ShapeOf(text)
	// Row 9c (#193): filters need a text the parser reads; the macros never change that.
	if len(in.Filters) > 0 && shape.ValueType == ValueUnknown {
		return nil, filtersUnparsed()
	}
	return &Prepared{in: in, substituted: text, shape: shape, class: ClassifyShape(shape)}, nil
}

// Substituted is the placeholder text: the byte guard and Classify read it, nothing sends it.
func (p *Prepared) Substituted() string { return p.substituted }

// Class is the query's classification.
func (p *Prepared) Class() Class { return p.class }

// NeedsTypes reports whether the plan depends on metric types (plan #112 §4.1), from the
// placeholder shape: the macros never change the selectors. False guarantees that Plan gives the
// same plan with any types.
func (p *Prepared) NeedsTypes() bool {
	s := p.shape
	if s.Bare != nil {
		return !strings.HasSuffix(s.Bare.Metric, "_total")
	}
	if s.HasHistogramQuantile {
		return false
	}
	for _, m := range s.Metrics {
		if strings.HasSuffix(m, "_bucket") {
			return true
		}
	}
	return false
}

func isCounter(n string, t MetricTypes) bool {
	return strings.HasSuffix(n, "_total") || KindOf(n, t) == MetricCounter
}

// isPartition: a count by one label, or a sum by one label of a rate or increase of a counter by
// its metadata (a `_total` suffix alone is not enough; T22 §4.5).
func isPartition(p *PartitionShape, t MetricTypes) bool {
	return p != nil && (p.Count || KindOf(p.Metric, t) == MetricCounter)
}

func isHistogram(n string, t MetricTypes) bool {
	if !strings.HasSuffix(n, "_bucket") {
		return false
	}
	k := KindOf(n, t)
	return k == MetricHistogram || k == MetricUnknown
}

// CheckCap is row 9 at the resolved step: a macro's text there may be longer than the "1s"
// placeholder Prepare counted, so the substituted length is counted again, without building the
// text. It is pure: the routes call it right after resolving the step, before tenant resolution or
// any metadata read; Plan repeats it.
func (p *Prepared) CheckCap(stepMs int64) *PlanError {
	if substitute(p.in.Query, p.in.Vars, macrosAt(stepMs, p.in.ScrapeMs, p.in.RangeMs), false, scanOptions{regexVars: p.in.RegexVars}).size > MaxExpandedBytes {
		return processingCap()
	}
	return nil
}

// Plan substitutes the step macros at stepMs and the range macros from the window, reads the shape, applies the rewrites and the size
// limit: rows 6, 9 (the processing cap at the resolved step) and 10 of §3.1 (plan #112 §4.1).
func (p *Prepared) Plan(stepMs int64, types MetricTypes) (Planned, *PlanError) {
	if (p.in.Kind == KindRange && stepMs <= 0) || stepMs < 0 {
		return Planned{}, inputError("/step_ms", "field.range", "step_ms must be positive")
	}
	// The cap at the resolved step again, in defence: callers check it with CheckCap first.
	if pe := p.CheckCap(stepMs); pe != nil {
		return Planned{}, pe
	}
	sub := substitute(p.in.Query, p.in.Vars, macrosAt(stepMs, p.in.ScrapeMs, p.in.RangeMs), true, scanOptions{regexVars: p.in.RegexVars})
	expanded := sub.text
	// The label filters (#193) go on every selector before the rewrites, so a rate wraps the
	// filtered selector; Expanded stays the substituted text.
	filtered, flt := expanded, []segment(nil)
	if len(p.in.Filters) > 0 {
		text, segs, ok, capped := applyFilters(expanded, p.in.Filters)
		switch {
		case !ok:
			return Planned{}, filtersUnparsed()
		case capped:
			return Planned{}, processingCap()
		}
		filtered, flt = text, segs
	}
	shape := ShapeOf(filtered)
	out := Planned{Query: filtered, Expanded: expanded, ValueType: shape.ValueType, StepMs: stepMs, sub: sub.segs, flt: flt,
		Partition: isPartition(shape.Partition, types),
		rw:        []segment{{sentFrom: 0, sentLen: len(filtered), rawFrom: 0, rawLen: len(filtered), kind: segCopy}}}
	rated := stepMs > 0 && p.in.Rate
	wrap := func(prefix, suffix string, histogram bool) {
		b := shape.Bare
		span := filtered[b.From:b.To]
		out.Query = prefix + span + suffix
		out.RateCandidate, out.RateApplied, out.Histogram = true, true, histogram
		out.RateWindowMs = RateWindowMs(stepMs, p.in.ScrapeMs)
		out.rw = []segment{
			{sentFrom: 0, sentLen: len(prefix), kind: segAdded},
			{sentFrom: len(prefix), sentLen: len(span), rawFrom: b.From, rawLen: len(span), kind: segCopy},
			{sentFrom: len(prefix) + len(span), sentLen: len(suffix), kind: segAdded},
		}
	}
	window := func() string { return FormatDuration(RateWindowMs(stepMs, p.in.ScrapeMs)) }
	switch b := shape.Bare; {
	case b != nil && isHistogram(b.Metric, types):
		if rated {
			wrap("sum by (le) (rate(", "["+window()+"]))", true)
		} else {
			out.RateCandidate = true
		}
	case b != nil && isCounter(b.Metric, types):
		if rated {
			wrap("rate(", "["+window()+"])", false)
		} else {
			out.RateCandidate = true
		}
	default:
		if !shape.HasHistogramQuantile {
			for _, m := range shape.Metrics {
				if isHistogram(m, types) {
					out.Histogram = true
					break
				}
			}
		}
	}
	// Stable top-k (T07-032), after the rate switch: a range plan with a statistic sends the top-k's
	// inner expression; the BFF selects the set over the window.
	if p.in.Kind == KindRange && p.in.Rank != RankNone {
		applyRank(&out, filtered, p.in.Rank)
	}
	out.Bytes = len(out.Query)
	if out.Bytes > MaxSentBytes {
		planned := out
		return Planned{}, &PlanError{Kind: ErrSentTooLarge, Message: "the planned query is over 65536 bytes",
			Fields: []FieldError{{Pointer: "/query", MessageKey: "query.sent_too_large"}}, Planned: &planned}
	}
	return out, nil
}

// Plan is Prepare, then Plan at FloorStep(in.StepMs, Class().FloorMs).
func Plan(in Inputs, types MetricTypes) (Planned, *PlanError) {
	p, err := Prepare(in)
	if err != nil {
		return Planned{}, err
	}
	return p.Plan(FloorStep(in.StepMs, p.Class().FloorMs), types)
}

// VarUse is one reference of a variable in a query text (VarUses).
type VarUse = vars.Use
