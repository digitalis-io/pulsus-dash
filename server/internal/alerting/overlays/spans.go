package overlays

import "time"

// The caps of a rule's history in the overlay body (T16-035).
const (
	MaxSpans = 200
	MaxSteps = 1000
	MaxMarks = 200
)

// The lane states of a span (#526 §3.1).
const (
	LaneFiring      = "firing"
	LaneSilenced    = "silenced"
	LaneMaintenance = "maintenance"
	LanePending     = "pending"
	LaneNoData      = "nodata"
	LaneError       = "error"
	LaneUnknown     = "unknown"
)

// The mark kinds.
const (
	MarkOnset    = "onset"
	MarkResolved = "resolved"
)

// The problem series membership: exact, or unknown when a cap was hit or some time is unproven.
const (
	ProblemExact   = "exact"
	ProblemUnknown = "unknown"
)

// Span is one interval of the rule's lane: To nil is open (still in that state now); Clipped is a
// span that began before the proven start.
type Span struct {
	From    time.Time
	To      *time.Time
	Clipped bool
	State   string
}

// Step is the number of firing instances from At on; N nil is unproven.
type Step struct {
	At time.Time
	N  *int
}

// Mark is a proven episode event: an onset (0 → ≥ 1 firing) or a resolution (≥ 1 → 0).
type Mark struct {
	At   time.Time
	Kind string
}

// History is a rule's lane in the window: spans, steps, marks, problem keys and the caps.
type History struct {
	Spans       []Span
	Steps       []Step
	Marks       []Mark
	Problem     string
	ProblemKeys []string
	Truncated   bool
}

// Episodes are the proven onsets and resolutions of p's groups (§4.2 Marks).
func Episodes(p Proof) []Mark {
	return nil
}

// LaneSpans are p's lane spans and firing steps, and the hex keys with a proven firing, silenced
// or maintenance segment (§4.2 Lane union, Right end, Steps, Problem keys).
func LaneSpans(p Proof) ([]Span, []Step, []string) {
	return nil, nil, nil
}

// Cap applies the body's caps to h (§4.2 Cap): it reports whether any was hit.
func Cap(h *History, from time.Time) bool {
	return false
}

// Build is a rule's history from its evidence.
func Build(in Input) History {
	return History{}
}
