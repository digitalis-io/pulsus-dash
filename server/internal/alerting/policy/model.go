// Package policy is the organisation's notification policy tree (#575, T16 §4.8, ADR-0077): its
// model and strict parser, validation and limits, the compiled form the dispatcher and the
// simulator share (Compiled.Route), the route and group keys, and the versioned store service.
package policy

import "time"

// Settings are the inheritable settings of a node: groupBy and the three timings, as written
// (durations keep their text, ADR-0077). nil is unset: the node inherits its parent's value, the
// root the defaults (T16-025).
type Settings struct {
	GroupBy        *[]string `json:"groupBy,omitempty"`
	GroupWait      *string   `json:"groupWait,omitempty"`
	GroupInterval  *string   `json:"groupInterval,omitempty"`
	RepeatInterval *string   `json:"repeatInterval,omitempty"`
	// OwnerOfOrigin pages the owner of the incident's origin entity (ALR-073, #703): nil inherits,
	// the root's default is false. It needs the effective groupBy ["@incident"].
	OwnerOfOrigin *bool `json:"ownerOfOrigin,omitempty"`
}

// Tree is the root of a policy: it matches every alert. Receiver nil is @default, the
// organisation's default contact point.
type Tree struct {
	Receiver *string `json:"receiver,omitempty"`
	Settings
	Routes []Route `json:"routes"`
	// InhibitRules are the organisation's inhibition rules (#635, §3.1): stored in the versioned
	// document, so one save, audit, import and switch covers them.
	InhibitRules []InhibitRule `json:"inhibitRules,omitempty"`
}

// InhibitRule is one inhibition rule (#635 §3.1): an alert matching every target matcher is not
// paged while a source alert matching every source matcher has the same value of each equal label
// (a missing label reads ""). [] matchers match every alert. ID is read-only (computed from the
// matcher sets and equal, §3.1); Name is for display only.
type InhibitRule struct {
	ID             string    `json:"id,omitempty"`
	Name           string    `json:"name,omitempty"`
	SourceMatchers []Matcher `json:"sourceMatchers"`
	TargetMatchers []Matcher `json:"targetMatchers"`
	Equal          []string  `json:"equal"`
}

// Route is a child node. ID is read-only (computed from the matchers' path, §3.2); Name is for
// display only.
type Route struct {
	ID       string    `json:"id,omitempty"`
	Name     string    `json:"name,omitempty"`
	Matchers []Matcher `json:"matchers"`
	Continue bool      `json:"continue"`
	Receiver *string   `json:"receiver,omitempty"`
	Settings
	Routes []Route `json:"routes"`
}

// Matcher is one label matcher: Op is "=", "!=", "=~" or "!~"; a regex is RE2, anchored.
type Matcher struct {
	Name  string `json:"name"`
	Op    string `json:"op"`
	Value string `json:"value"`
}

// Timing are a node's effective group timings: the first deadline of a group is GroupWait after
// its first copy became visible, the next ones GroupInterval apart; an unchanged firing set is sent
// again after RepeatInterval.
type Timing struct{ GroupWait, GroupInterval, RepeatInterval time.Duration }

// DefaultTiming are the root's timings when unset (T16-025).
var DefaultTiming = Timing{GroupWait: 10 * time.Second, GroupInterval: 5 * time.Minute, RepeatInterval: 4 * time.Hour}

// DefaultRef is the receiver reference of the organisation's default contact point.
const DefaultRef = "@default"

// OwnerPrefix marks an owner-of-origin group's placement reference (#703, ADR-0083):
// "@owner:" + the configured receiver reference, the fallback.
const OwnerPrefix = "@owner:"

// AllLabels is the groupBy value that groups by every routing label.
const AllLabels = "..."

// IncidentGroup is the groupBy value that groups by incident (#694): valid only as the sole element.
const IncidentGroup = "@incident"

// FieldError is one refused field: a JSON pointer into the tree and a message code (§3.1).
type FieldError struct {
	Pointer string `json:"pointer"`
	Code    string `json:"code"`
}
