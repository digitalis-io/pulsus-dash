// Package rca is T15's deterministic stage 1 (#706, T15 §4.2, ADR-0082).
package rca

import (
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/incidents"
)

// EngineVersion names the ranking; it is part of every inputs hash.
const EngineVersion = "s1-v2"

// Stage 1's bounds (T15-002, T15-003, T15-005).
const (
	MaxDepth   = 4
	MaxScope   = 500
	MaxVisited = 10000
	OnsetSlack = 30 * time.Second
	TimeScale  = 60 * time.Second
	Before     = 60 * time.Minute
	After      = 5 * time.Minute
	Budget     = 5 * time.Second
	WriteFrom  = 3 * time.Second
)

// Scope is the incident's scope (stub).
func Scope(own []string, g incidents.Graph) (scope []string, edges [][2]string, capped bool) {
	return nil, nil, false
}

// Candidate is one ranked origin candidate.
type Candidate struct {
	Entity             string
	Onset              time.Time
	Time, Cover, Score float64
	Explained          []string
}

// Rank ranks the anomalous entities (stub).
func Rank(onsets map[string]time.Time, edges [][2]string) []Candidate { return nil }

// Unit is a candidate's origin unit (stub).
func Unit(c Candidate) string { return "" }

// Inputs are one run's inputs.
type Inputs struct {
	Degraded, Capped bool
	From, To         time.Time
	Scope            []string
	Edges            [][2]string
	Onsets           map[string]time.Time
}

// Hash is the inputs' canonical hash (stub).
func (in Inputs) Hash() []byte { return nil }
