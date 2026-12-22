package policy

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The limits of a destinations answer (#764).
const (
	MaxMovedRules = 200
)

// Why nobody is notified at a node.
const (
	NobodyNoDefault     = "no_default"
	NobodyMissing       = "missing"
	NobodyNoIntegration = "no_integration"
)

// DestRequest is a destinations question: a Draft tree in place of the head (nil: none), one Rule
// (nil: every rule the caller reads), and the caller's readable rules.
type DestRequest struct {
	Draft    []byte
	Rule     *RuleIn
	Readable core.RuleSet
}

// DestPoint is a contact point as a destination names it.
type DestPoint struct {
	UID  string `json:"uid"`
	Name string `json:"name"`
}

// Destination is one place a rule's alerts go: the node, and its contact point (nil: none) or, with
// OwnerOfOrigin, the owner of the origin and the contact point as the fallback.
type Destination struct {
	At            []int      `json:"at"`
	RouteID       string     `json:"routeId"`
	RouteName     string     `json:"routeName"`
	OwnerOfOrigin bool       `json:"ownerOfOrigin"`
	Certain       bool       `json:"certain"`
	ContactPoint  *DestPoint `json:"contactPoint"`
	Nobody        string     `json:"nobody,omitempty"`
}

// RouteDest is a node of the shown tree with the numbers of rules placed there.
type RouteDest struct {
	At           []int      `json:"at"`
	RouteID      string     `json:"routeId"`
	ContactPoint *DestPoint `json:"contactPoint"`
	Nobody       string     `json:"nobody,omitempty"`
	Certain      int        `json:"certain"`
	Possible     int        `json:"possible"`
}

// LabelValues is a label name of the rules with its values.
type LabelValues struct {
	Name   string   `json:"name"`
	Values []string `json:"values"`
}

// RuleDest is a rule with its destinations now and, with a draft, under it.
type RuleDest struct {
	UID     *string           `json:"uid"`
	Title   string            `json:"title"`
	Labels  map[string]string `json:"labels"`
	Depends []string          `json:"depends"`
	Now     []Destination     `json:"now"`
	Next    []Destination     `json:"next,omitempty"`
}

// DestResult is a destinations answer (§3.1 of #764).
type DestResult struct {
	Version       int64         `json:"version"`
	RoutedVersion int64         `json:"routedVersion"`
	Draft         bool          `json:"draft"`
	Scope         string        `json:"scope"`
	Routes        []RouteDest   `json:"routes"`
	Labels        []LabelValues `json:"labels"`
	Moved         int           `json:"moved"`
	MayMove       int           `json:"mayMove"`
	Nobody        int           `json:"nobody"`
	Rules         []RuleDest    `json:"rules"`
}

// Destinations is a stub.
func (s *Service) Destinations(context.Context, *core.RequestCtx, DestRequest) (DestResult, error) {
	return DestResult{Rules: []RuleDest{{Now: []Destination{{}}}}, Routes: []RouteDest{{ContactPoint: &DestPoint{}}}}, nil
}

type destInput struct {
	now, next *Compiled
	rules     []RuleIn
	live      map[string]store.LiveContactPoint
}

func (in *destInput) compute(context.Context, *DestResult) error { return nil }

func labelValues([]RuleIn) []LabelValues { return []LabelValues{{}} }
