// Package spec is the alert rule spec (T16 §5.3 AlertRuleSpec, #524 Part A): its Go types, the
// three validation passes (raw text, shape, rules), the canonical form and the content hash. It
// is imported as rulespec beside the board spec (internal/spec). The TS mirror is
// client/src/alerts/spec.ts; both read wire/fixtures/alert-rule-spec/.
package spec

import (
	"errors"
	"slices"
)

// SchemaVersion is the newest rule spec version this build reads and writes: 2 since a query may
// have a data interval (Query.ScrapeMs, #888). A rule is stored at SchemaVersionOf, the oldest
// version that has its fields, so a server of the previous release reads every other rule.
const SchemaVersion int64 = 2

// SchemaVersionOf is the schema version r is written at (T11-015): 2 when a query has a data
// interval, else 1, with the bytes and hash of version 1.
func SchemaVersionOf(r Rule) int64 {
	if slices.ContainsFunc(r.Queries, func(q Query) bool { return q.ScrapeMs != nil }) {
		return 2
	}
	return 1
}

// ErrSchemaTooNew is returned for a stored spec of a newer schema version than this build's.
var ErrSchemaTooNew = errors.New("rulespec: schema version too new")

// maxFieldErrors bounds a ValidationError (as the board spec's).
const maxFieldErrors = 50

// FieldError is one problem of a spec: an RFC 6901 pointer relative to the spec (to the body for
// CheckEnvelope) and a message key.
type FieldError struct{ Pointer, MessageKey string }

// ValidationError lists at most 50 problems of a spec, in the order of the passes.
type ValidationError struct{ Fields []FieldError }

func (e *ValidationError) Error() string { return "invalid alert rule" }

// Rule is AlertRuleSpec (T16 §5.3) plus Tenant (#524 §7): the PulsusDB binding slug the rule
// queries; absent is the organisation's default binding. A variable's board selection is stored
// as the board sends it (#570): literal values in Vars (`$__all` included), or All, its Vars list
// [] and VarAll[name] the regex.
type Rule struct {
	Title         string              `json:"title"`
	OwnerTeam     string              `json:"ownerTeam"`
	Tenant        *string             `json:"tenant,omitempty"`
	Kind          string              `json:"kind"`
	Queries       []Query             `json:"queries"`
	Condition     Condition           `json:"condition"`
	Interval      string              `json:"interval"`
	For           string              `json:"for"`
	KeepFiringFor *string             `json:"keepFiringFor,omitempty"`
	Severity      string              `json:"severity"`
	NoData        *string             `json:"noData,omitempty"`
	Error         *string             `json:"error,omitempty"`
	Notify        *bool               `json:"notify,omitempty"`
	Damping       *bool               `json:"damping,omitempty"`
	Labels        map[string]string   `json:"labels,omitempty"`
	Annotations   map[string]string   `json:"annotations,omitempty"`
	Vars          map[string][]string `json:"vars,omitempty"`
	VarAll        map[string]string   `json:"varAll,omitempty"` // All markers: name → the regex sent; Vars[name] is then []
	Filters       []Filter            `json:"filters,omitempty"`
	FanOut        *FanOut             `json:"fanOut,omitempty"`
	SloRef        *string             `json:"sloRef,omitempty"`
	Links         []Link              `json:"links,omitempty"`
}

// What a rule does when its data is missing (Rule.NoData): nothing, which is also what an absent
// one means, or an alert of its own.
const (
	NoDataIgnore = "ignore"
	NoDataAlert  = "alert"
)

// Query is RuleQuery: a ref A–D, its language (promql, logql or expression), its text and its
// planning inputs.
type Query struct {
	Ref        string  `json:"ref"`
	Lang       string  `json:"lang"`
	Text       string  `json:"text"`
	Rate       *string `json:"rate,omitempty"`
	PlanStepMs *int64  `json:"planStepMs,omitempty"`
	// ScrapeMs is the data interval in ms (#888), 15 s to 1 d, of the rate window alone; absent is
	// 15 s, or on an expression the largest of the queries it names (decided by the planner,
	// pdbsource).
	ScrapeMs *int64 `json:"scrapeMs,omitempty"`
}

// Condition is RuleCondition (product 07 Table 4.3).
type Condition struct {
	Type     string   `json:"type"`
	Ref      *string  `json:"ref,omitempty"`
	Op       *string  `json:"op,omitempty"`
	Value    *float64 `json:"value,omitempty"`
	Low      *float64 `json:"low,omitempty"`
	High     *float64 `json:"high,omitempty"`
	By       *float64 `json:"by,omitempty"`
	ByMode   *string  `json:"byMode,omitempty"`
	Over     *string  `json:"over,omitempty"`
	MinScore *float64 `json:"minScore,omitempty"`
	// Objective is an SLO burn condition's objective in per cent (#684 §3.1).
	Objective *float64 `json:"objective,omitempty"`
	// Windows are an SLO burn condition's 1–4 window pairs.
	Windows []BurnWindowSpec `json:"windows,omitempty"`
}

// BurnWindowSpec is one window pair of an SLO burn condition: the long and the short window and
// the factor both must burn faster than (#684 §3.1).
type BurnWindowSpec struct {
	Long   string  `json:"long"`
	Short  string  `json:"short"`
	Factor float64 `json:"factor"`
}

// Filter is one board filter in effect when the rule was made.
type Filter struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

// FanOut is RuleFanOut (T16-034). Values are literal; AllValue present fans out over All, its
// value the regex sent (Values then []).
type FanOut struct {
	Variable string   `json:"variable"`
	Label    string   `json:"label"`
	Values   []string `json:"values"`
	AllValue *string  `json:"allValue,omitempty"`
}

// Link is RuleLink: the rule's link to one board panel.
type Link struct {
	Board  string     `json:"board"`
	Panel  string     `json:"panel"`
	Refs   []string   `json:"refs"`
	Origin bool       `json:"origin"`
	Source LinkSource `json:"source"`
}

// LinkSource is the board version and the panel's query hash when the link was made (T16-032).
type LinkSource struct {
	BoardVersion int64  `json:"boardVersion"`
	QueryHash    string `json:"queryHash"`
}
