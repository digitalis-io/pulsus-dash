package overlays

import (
	"encoding/hex"
	"slices"
	"time"
)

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

// rank orders the lane states for the union at an instant: firing, error, nodata, pending,
// silenced, maintenance (§4.2 Lane union).
var rank = map[string]int{LaneFiring: 6, LaneError: 5, LaneNoData: 4, LanePending: 3, LaneSilenced: 2, LaneMaintenance: 1}

// walker steps p's keys through its groups, keeping the lane counts and the firing count.
type walker struct {
	p      Proof
	keys   map[[8]byte]keyState
	lanes  map[string]int
	firing int
}

func newWalker(p Proof) *walker {
	w := &walker{p: p, keys: make(map[[8]byte]keyState, len(p.Seed)), lanes: map[string]int{}}
	for k, s := range p.Seed {
		w.set(k, s)
	}
	return w
}

// set moves key k to s.
func (w *walker) set(k [8]byte, s keyState) {
	if old, ok := w.keys[k]; ok {
		if l := lane(old); l != "" {
			w.lanes[l]--
		}
		if old.state == "firing" {
			w.firing--
		}
	}
	w.keys[k] = s
	if l := lane(s); l != "" {
		w.lanes[l]++
	}
	if s.state == "firing" {
		w.firing++
	}
}

// apply moves every row's key of g to the row's (to_state, flags_after).
func (w *walker) apply(g Group) {
	for _, r := range g.Rows {
		w.set(r.Key, keyState{state: r.To, flags: r.FlagsAfter})
	}
}

// union is the lane state at this instant: the worst present when every key is proven; when some
// key is unconstrained, firing if a proven key fires (nothing outranks it), else unknown.
func (w *walker) union() string {
	if w.p.Unconstrained {
		if w.lanes[LaneFiring] > 0 {
			return LaneFiring
		}
		return LaneUnknown
	}
	best, br := "", 0
	for l, n := range w.lanes {
		if n > 0 && rank[l] > br {
			best, br = l, rank[l]
		}
	}
	return best
}

// count is the firing count, nil while some key is unconstrained.
func (w *walker) count() *int {
	if w.p.Unconstrained {
		return nil
	}
	n := w.firing
	return &n
}

// Episodes are the proven onsets and resolutions of p's groups (§4.2 Marks): an onset where a
// proven 0 becomes a proven ≥ 1, a resolution where a proven ≥ 1 becomes a proven 0 and every row
// of the group that leaves firing goes to resolved or normal. The count before the first group is
// the proven one at the start; after a split cut the cut's own rows are never applied, so nothing
// at c makes a mark. Flags, clipping and caps never make marks.
func Episodes(p Proof) []Mark {
	if p.Empty || p.Unconstrained {
		return []Mark{}
	}
	w := newWalker(p)
	out := []Mark{}
	prev := w.firing
	for _, g := range p.Groups {
		w.apply(g)
		n := w.firing
		switch {
		case prev == 0 && n >= 1:
			out = append(out, Mark{At: g.At, Kind: MarkOnset})
		case prev >= 1 && n == 0 && cleanResolution(g):
			out = append(out, Mark{At: g.At, Kind: MarkResolved})
		}
		prev = n
	}
	return out
}

// cleanResolution: every row of g that leaves firing goes to resolved or normal (to error, nodata
// or paused is no ✓).
func cleanResolution(g Group) bool {
	for _, r := range g.Rows {
		if r.From != nil && *r.From == "firing" && r.To != "firing" && r.To != "resolved" && r.To != "normal" {
			return false
		}
	}
	return true
}

// isProblem: a lane state that makes its key a problem series.
func isProblem(l string) bool { return l == LaneFiring || l == LaneSilenced || l == LaneMaintenance }

// LaneSpans are p's lane spans and firing steps, and the hex keys with a proven firing, silenced
// or maintenance segment (§4.2 Lane union, Right end, Steps, Problem keys). [From, Start) is
// unknown; equal neighbours join; a span reaching To is open only when To ≥ Now − 1 min and no
// key has a row at To or later.
func LaneSpans(p Proof) ([]Span, []Step, []string) {
	if p.Empty {
		to := p.To
		return []Span{{From: p.From, To: &to, State: LaneUnknown}}, []Step{{At: p.From}}, []string{}
	}
	spans, steps := []Span{}, []Step{}
	if p.Start.After(p.From) {
		start := p.Start
		spans = append(spans, Span{From: p.From, To: &start, State: LaneUnknown})
		steps = append(steps, Step{At: p.From})
	}
	w := newWalker(p)
	steps = addStep(steps, p.Start, w.count())
	// since is when each key entered its current lane: a problem lane held for some time makes it
	// a problem key.
	since := make(map[[8]byte]time.Time, len(w.keys))
	for k := range w.keys {
		since[k] = p.Start
	}
	problems := map[[8]byte]bool{}
	cur, curFrom, clipped := w.union(), p.Start, true
	for _, g := range p.Groups {
		for _, r := range g.Rows {
			old, had := w.keys[r.Key]
			next := lane(keyState{state: r.To, flags: r.FlagsAfter})
			if had && isProblem(lane(old)) && g.At.After(since[r.Key]) {
				problems[r.Key] = true
			}
			if !had || lane(old) != next {
				since[r.Key] = g.At
			}
		}
		w.apply(g)
		steps = addStep(steps, g.At, w.count())
		u := w.union()
		if u == cur {
			continue
		}
		if g.At.After(curFrom) && cur != "" {
			end := g.At
			spans = append(spans, Span{From: curFrom, To: &end, Clipped: clipped, State: cur})
		}
		cur, curFrom, clipped = u, g.At, false
	}
	if cur != "" {
		s := Span{From: curFrom, Clipped: clipped, State: cur}
		if p.To.Before(p.Now.Add(-time.Minute)) || p.LaterRows {
			end := p.To
			s.To = &end
		}
		spans = append(spans, s)
	}
	keys := []string{}
	if !p.Unconstrained {
		for k, s := range w.keys {
			if isProblem(lane(s)) && p.To.After(since[k]) {
				problems[k] = true
			}
		}
		for k := range problems {
			keys = append(keys, hex.EncodeToString(k[:]))
		}
		slices.Sort(keys)
	}
	return join(spans), steps, keys
}

// addStep appends n from at: a step at the last step's time replaces it, and an equal count adds
// none.
func addStep(steps []Step, at time.Time, n *int) []Step {
	if len(steps) > 0 && steps[len(steps)-1].At.Equal(at) {
		steps = steps[:len(steps)-1]
	}
	if len(steps) > 0 && sameN(steps[len(steps)-1].N, n) {
		return steps
	}
	return append(steps, Step{At: at, N: n})
}

func sameN(a, b *int) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// join merges adjacent spans of one state that touch; the first keeps its start and clipping.
func join(spans []Span) []Span {
	out := spans[:0]
	for _, s := range spans {
		if n := len(out); n > 0 {
			last := &out[n-1]
			if last.State == s.State && last.To != nil && last.To.Equal(s.From) {
				last.To = s.To
				continue
			}
		}
		out = append(out, s)
	}
	return out
}

// Cap applies the body's caps to h (§4.2 Cap), without merging: past MaxSpans the newest
// MaxSpans − 1 are kept and [from, start of the oldest kept) becomes one unknown span; past
// MaxSteps the newest are kept and the time before them reads unproven; marks keep the newest
// MaxMarks. It reports whether any cap was hit.
func Cap(h *History, from time.Time) bool {
	hit := false
	if len(h.Spans) > MaxSpans {
		kept := h.Spans[len(h.Spans)-(MaxSpans-1):]
		end := kept[0].From
		h.Spans = append([]Span{{From: from, To: &end, State: LaneUnknown}}, kept...)
		hit = true
	}
	if len(h.Steps) > MaxSteps {
		kept := h.Steps[len(h.Steps)-(MaxSteps-1):]
		h.Steps = append([]Step{{At: from}}, kept...)
		hit = true
	}
	if len(h.Marks) > MaxMarks {
		h.Marks = h.Marks[len(h.Marks)-MaxMarks:]
		hit = true
	}
	return hit
}

// Build is a rule's history from its evidence: spans, steps, marks and problem keys, capped.
// Problem membership is exact only when every time of the window is proven and no cap was hit.
// Truncated reports any cap: an output cap (Cap), or the window or boundary scan's (ScanCapped,
// also when the floor leaves nothing of the window proven).
func Build(in Input) History {
	p := Evidence(in)
	spans, steps, keys := LaneSpans(p)
	h := History{Spans: spans, Steps: steps, Marks: Episodes(p), ProblemKeys: keys, Problem: ProblemExact}
	h.Truncated = Cap(&h, in.From) || p.ScanCapped
	if h.Truncated || p.Cut || p.Empty || p.Unconstrained || p.Start.After(in.From) {
		h.Problem, h.ProblemKeys = ProblemUnknown, []string{}
	}
	return h
}
