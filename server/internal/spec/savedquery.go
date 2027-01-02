package spec

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb/labelfilter"
)

// Message keys of a saved query's spec (SRF-083). SavedQueryInvalid is also that of any other member of the wrong shape.
const (
	SavedQueryInvalid         = "savedQueries.schema.invalid"
	savedQueryTextRequired    = "savedQueries.text.required"
	savedQueryTextInvalid     = "savedQueries.text.invalid"
	savedQueryTextTooLong     = "savedQueries.text.tooLong"
	savedQueryFilterRepeated  = "savedQueries.filters.repeated"
	savedQueryFilterInvalid   = "savedQueries.filters.invalid"
	savedQueryCompareInvalid  = "savedQueries.compare.invalid"
	savedQueryTextBytes       = 65_536
	savedQueryRefs            = "ABCDEF"
	savedQueryByKeyBytes      = 1024 // as traces.MaxKeyBytes
	savedQueryCompareLength   = 64
	savedQueryCompareShortest = 1000
	savedQueryCompareLongest  = 5 * 31_536_000_000
)

// SavedQuery is what a saved query holds: what the address of a query page says, in named fields.
type SavedQuery struct {
	Lang    string               `json:"lang"`
	Queries []SavedQueryText     `json:"queries"`
	Filters []labelfilter.Filter `json:"filters,omitempty"`
	Chart   *SavedQueryChart     `json:"chart,omitempty"`
	Lines   *SavedQueryLines     `json:"lines,omitempty"`
	Traces  *SavedQueryTraces    `json:"traces,omitempty"`
}

// SavedQueryText is one query. Rate, absent as true, and Hidden are a PromQL query's.
type SavedQueryText struct {
	Ref    string `json:"ref"`
	Text   string `json:"text"`
	Rate   *bool  `json:"rate,omitempty"`
	Hidden *bool  `json:"hidden,omitempty"`
}

// SavedQueryChart is how PromQL is drawn: the kind, how a top chooses its series, how many of them show, an earlier time beside the present, a line at a limit.
type SavedQueryChart struct {
	Vis     *string  `json:"vis,omitempty"`
	RankBy  *string  `json:"rankBy,omitempty"`
	Shown   *string  `json:"shown,omitempty"`
	Compare *string  `json:"compare,omitempty"`
	Limit   *float64 `json:"limit,omitempty"`
}

// SavedQueryLines is how the lines of LogQL are shown.
type SavedQueryLines struct {
	Order    *string `json:"order,omitempty"`
	Dedupe   *string `json:"dedupe,omitempty"`
	View     *string `json:"view,omitempty"`
	Baseline *string `json:"baseline,omitempty"`
}

// SavedQueryTraces is what TraceQL is shown by: the attribute that the rows of the list are told apart by, as TraceQL writes it. Absent: the
// page chooses.
type SavedQueryTraces struct {
	By *string `json:"by,omitempty"`
}

var (
	savedQueryShape = valueType{kind: kObject, shape: []field{{"lang", true, tString},
		{"queries", true, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: []field{{"ref", true, tString}, {"text", true, tString},
			{"rate", false, tBool}, {"hidden", false, tBool}}}}},
		{"filters", false, valueType{kind: kArray, elem: &valueType{kind: kObject, shape: []field{{"name", true, tString}, {"value", true, tString}}}}},
		{"chart", false, valueType{kind: kObject, shape: []field{{"vis", false, tString}, {"rankBy", false, tString}, {"shown", false, tString}, {"compare", false, tString}, {"limit", false, tNumber}}}},
		{"lines", false, valueType{kind: kObject, shape: []field{{"order", false, tString}, {"dedupe", false, tString}, {"view", false, tString}, {"baseline", false, tString}}}},
		{"traces", false, valueType{kind: kObject, shape: []field{{"by", false, tString}}}}}}

	// The values are those of the address: client/src/state/exploreParams.ts and logsParams.ts.
	savedQueryKinds     = []string{"line", "bars", "heatmap", "stat", "barchart", "pie", "stateTimeline"}
	savedQueryShown     = append([]string{"all"}, shownChoices...)
	savedQueryOrders    = []string{"newest", "oldest"}
	savedQueryDedupes   = []string{"exact", "numbers", "signature"}
	savedQueryViews     = []string{"patterns"}
	savedQueryBaselines = []string{"prev", "1d"}

	// An attribute that steps can be told apart by, as isAttribute and fieldText of client/src/traces/query/field.ts have it: what every step
	// has, or a scope and a key, in quotes if need be.
	savedQueryBy = regexp.MustCompile(`^(?:name|kind|status|(?:resource|span|event|instrumentation)\.([A-Za-z_][0-9A-Za-z_.\-/]*|".+"))$`)

	// A time such as 1d or 1h30m, as agoMs of client/src/state/promParams.ts reads it.
	compareTime  = regexp.MustCompile(`^([0-9]+(ms|[smhdwy]))+$`)
	comparePart  = regexp.MustCompile(`([0-9]+)(ms|[smhdwy])`)
	compareUnits = map[string]float64{"ms": 1, "s": 1000, "m": 60_000, "h": 3_600_000, "d": 86_400_000, "w": 604_800_000, "y": 31_536_000_000}
)

// ParseSavedQuery reads and checks a saved query's spec. The problem, nil for none, is the first one, with a pointer in the spec. The
// syntax of the queries isn't looked at: a half-written one can be saved.
func ParseSavedQuery(raw []byte) (SavedQuery, *FieldError) {
	if fields := checkValue(raw, savedQueryShape); len(fields) > 0 {
		return SavedQuery{}, &FieldError{fields[0].Pointer, SavedQueryInvalid}
	}
	var q SavedQuery
	if err := json.Unmarshal(raw, &q); err != nil {
		return SavedQuery{}, &FieldError{"", SavedQueryInvalid}
	}
	if q.Chart != nil && q.Chart.Limit != nil && *q.Chart.Limit == 0 {
		*q.Chart.Limit = 0 // jsonb has no -0
	}
	if p := q.problem(); p != nil {
		return SavedQuery{}, p
	}
	return q, nil
}

// StoredSavedQuery reads a spec that was stored. It isn't checked again: a later rule doesn't close what was saved before it.
func StoredSavedQuery(raw []byte) (SavedQuery, error) {
	var q SavedQuery
	if err := json.Unmarshal(raw, &q); err != nil {
		return SavedQuery{}, fmt.Errorf("spec: stored saved query: %w", err)
	}
	return q, nil
}

func (q SavedQuery) problem() *FieldError {
	wrong := func(pointer string) *FieldError { return &FieldError{pointer, SavedQueryInvalid} }
	most := 1
	switch q.Lang {
	case "promql":
		most = len(savedQueryRefs)
	case "logql", "traceql":
	default:
		return wrong("/lang")
	}
	if len(q.Queries) < 1 || len(q.Queries) > most {
		return wrong("/queries")
	}
	bytes, last := 0, ""
	for i, x := range q.Queries {
		at := "/queries/" + strconv.Itoa(i)
		switch {
		case len(x.Ref) != 1 || !strings.Contains(savedQueryRefs[:most], x.Ref) || x.Ref <= last:
			return wrong(at + "/ref")
		case isBlank(x.Text):
			return &FieldError{at + "/text", savedQueryTextRequired}
		case strings.ContainsRune(x.Text, 0):
			return &FieldError{at + "/text", savedQueryTextInvalid}
		case x.Rate != nil && q.Lang != "promql":
			return wrong(at + "/rate")
		case x.Hidden != nil && q.Lang != "promql":
			return wrong(at + "/hidden")
		}
		bytes += len(x.Text)
		last = x.Ref
	}
	if bytes > savedQueryTextBytes {
		return &FieldError{"/queries", savedQueryTextTooLong}
	}
	if q.Filters != nil && q.Lang == "traceql" {
		return wrong("/filters") // its page has none
	}
	if p := labelfilter.Check(q.Filters); p != nil {
		return wrong(p.Pointer)
	}
	names := map[string]bool{}
	for i, f := range q.Filters {
		at := "/filters/" + strconv.Itoa(i)
		if names[f.Name] {
			return &FieldError{at + "/name", savedQueryFilterRepeated}
		}
		if strings.ContainsRune(f.Value, 0) {
			return &FieldError{at + "/value", savedQueryFilterInvalid}
		}
		names[f.Name] = true
	}
	type choice struct {
		pointer string
		value   *string
		of      []string
	}
	var choices []choice
	if c := q.Chart; c != nil {
		if q.Lang != "promql" {
			return wrong("/chart")
		}
		if c.Compare != nil && !isCompareTime(*c.Compare) {
			return &FieldError{"/chart/compare", savedQueryCompareInvalid}
		}
		choices = append(choices, choice{"/chart/vis", c.Vis, savedQueryKinds}, choice{"/chart/rankBy", c.RankBy, rankStats},
			choice{"/chart/shown", c.Shown, savedQueryShown})
	}
	if l := q.Lines; l != nil {
		if q.Lang != "logql" {
			return wrong("/lines")
		}
		choices = append(choices, choice{"/lines/order", l.Order, savedQueryOrders}, choice{"/lines/dedupe", l.Dedupe, savedQueryDedupes},
			choice{"/lines/view", l.View, savedQueryViews}, choice{"/lines/baseline", l.Baseline, savedQueryBaselines})
	}
	if t := q.Traces; t != nil {
		if q.Lang != "traceql" {
			return wrong("/traces")
		}
		if t.By != nil && !isTraceAttribute(*t.By) {
			return wrong("/traces/by")
		}
	}
	for _, c := range choices {
		if c.value != nil && !slices.Contains(c.of, *c.value) {
			return wrong(c.pointer)
		}
	}
	return nil
}

// isBlank reports a text of white space alone, as the server or the page sees it: to the page U+FEFF is white space too.
func isBlank(s string) bool {
	return strings.TrimFunc(s, func(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' }) == ""
}

// isTraceAttribute reports an attribute that the page for traces can list by.
func isTraceAttribute(s string) bool {
	m := savedQueryBy.FindStringSubmatch(s)
	if m == nil || strings.ContainsRune(s, 0) {
		return false
	}
	key := m[1]
	if strings.HasPrefix(key, `"`) {
		k, err := strconv.Unquote(key)
		if err != nil || k == "" {
			return false
		}
		key = k
	}
	return len(key) <= savedQueryByKeyBytes
}

// isCompareTime reports a time of at most 64 characters, from 1 s to 5 years, summed in floating point like the client's.
func isCompareTime(s string) bool {
	if len(s) > savedQueryCompareLength || !compareTime.MatchString(s) {
		return false
	}
	sum := 0.0
	for _, m := range comparePart.FindAllStringSubmatch(s, -1) {
		n, err := strconv.ParseFloat(m[1], 64)
		if err != nil {
			n = math.Inf(1) // out of range
		}
		sum += n * compareUnits[m[2]]
	}
	return sum >= savedQueryCompareShortest && sum <= savedQueryCompareLongest
}
