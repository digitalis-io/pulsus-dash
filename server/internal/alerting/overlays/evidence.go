package overlays

import (
	"slices"
	"time"
)

// The caps of the evidence reads (T16 §4.17, #526 §4.2): a rule's window rows and its boundary
// rows are each read up to the cap plus one, so a full read tells that the cap was hit.
const (
	WindowCap   = 5000
	BoundaryCap = 5000
)

// Row is one alert_transitions row of a rule as the overlay reads it: either kind (state or flag).
// From is nil for an instance's first row (absent before it).
type Row struct {
	At                      time.Time
	Key                     [8]byte
	From                    *string
	To                      string
	FlagsBefore, FlagsAfter int16
}

// Live is one alert_instances row of a rule: HistorySince is the time of its last transitions row.
type Live struct {
	Key          [8]byte
	State        string
	Flags        int16
	HistorySince time.Time
	Placeholder  bool
}

// Input is everything one rule's history in [From, To) is built from, read in one snapshot.
type Input struct {
	From, To, Now time.Time
	// Floor is pulsus_floor('alert_history'): rows before it are hidden by RLS; nil is no floor.
	Floor *time.Time
	// Window are the rows at [max(From, Floor), To), newest first, at most WindowCap + 1.
	Window []Row
	// Boundary are the rows at To or later, oldest first, at most BoundaryCap + 1 (the raw scan).
	Boundary []Row
	// Live are the rule's alert_instances rows.
	Live []Live
}

// keyState is an instance's state and flag bits.
type keyState struct {
	state string
	flags int16
}

// Group is the window rows sharing one time, applied together.
type Group struct {
	At   time.Time
	Rows []Row
}

// Proof is what the evidence proves of a rule's instances in [From, To) (§4.2 Evidence): the
// proven start, each seen key's state just after it, the groups of rows after it in time order,
// and whether unseen keys may exist (Unconstrained).
type Proof struct {
	From, To, Now time.Time
	// Start is the proven start: max(From, Floor), or the split cut c when Cut.
	Start time.Time
	// Cut: the window cap was hit and Start is the oldest kept time c; its rows were discarded and
	// the count before it is unproven.
	Cut bool
	// Empty: the floor is at or after To; nothing of the window is proven.
	Empty bool
	// Seed is every seen key's (state, flags) just after Start, before the groups at Start (a key
	// absent from it is Normal).
	Seed map[[8]byte]keyState
	// Groups are the rows after Start (at Start too, unless Cut), before To, oldest first.
	Groups []Group
	// Overflow: the boundary scan returned BoundaryCap + 1 rows.
	Overflow bool
	// ScanCapped: the window scan or the boundary scan returned more rows than its cap, whatever
	// the rest of the proof (an Empty window too): the history is truncated.
	ScanCapped bool
	// Unconstrained: some key may exist that no evidence covers (Overflow, or a live key with
	// rows the reads did not see).
	Unconstrained bool
	// LaterRows: some key has a row at To or later.
	LaterRows bool
}

// The DB flag bits the lane reads (alert_instances.flags).
const (
	flagSilenced    int16 = 1 << 1
	flagMaintenance int16 = 1 << 2
)

// Evidence proves what the rows say of the window (§4.2 Start, Split cut, the evidence table).
//
// The proven start s is max(From, Floor), inclusive: rows at s are an ordinary group and each
// key's state just before s is its first window row's (from_state, flags_before), else its first
// boundary row's, else its live row's when history_since ≤ s. When the window cap is hit, c (the
// oldest kept time) is the start instead: its kept rows are discarded and the proof starts just
// after it (Cut). A key the reads cannot place (a live row whose last row the reads did not see)
// leaves the rule unconstrained, as a boundary scan that overflowed does.
func Evidence(in Input) Proof {
	p := Proof{From: in.From, To: in.To, Now: in.Now, Start: in.From, Seed: map[[8]byte]keyState{}}
	if in.Floor != nil && in.Floor.After(p.Start) {
		p.Start = *in.Floor
	}
	// The scans' caps first: every path below, the early one included, reports them.
	p.Overflow = len(in.Boundary) > BoundaryCap
	p.LaterRows = len(in.Boundary) > 0
	p.ScanCapped = p.Overflow || len(in.Window) > WindowCap
	if !p.Start.Before(in.To) {
		p.Empty, p.Start = true, in.To
		return p
	}
	win := in.Window
	if len(win) > WindowCap {
		kept := win[:WindowCap]
		c := kept[len(kept)-1].At
		n := len(kept)
		for n > 0 && !kept[n-1].At.After(c) {
			n--
		}
		win, p.Start, p.Cut = kept[:n], c, true
	}
	p.Unconstrained = p.Overflow

	// The window rows oldest first, grouped by time: each key's first row seeds it.
	asc := slices.Clone(win)
	slices.Reverse(asc)
	seen := map[[8]byte]bool{}
	for _, r := range asc {
		if !seen[r.Key] {
			seen[r.Key] = true
			if r.From != nil {
				p.Seed[r.Key] = keyState{state: *r.From, flags: r.FlagsBefore}
			}
		}
		if n := len(p.Groups); n > 0 && p.Groups[n-1].At.Equal(r.At) {
			p.Groups[n-1].Rows = append(p.Groups[n-1].Rows, r)
		} else {
			p.Groups = append(p.Groups, Group{At: r.At, Rows: []Row{r}})
		}
	}
	// No window row: the first boundary row of the key (either kind).
	for _, r := range in.Boundary {
		if seen[r.Key] {
			continue
		}
		seen[r.Key] = true
		if r.From != nil {
			p.Seed[r.Key] = keyState{state: *r.From, flags: r.FlagsBefore}
		}
	}
	// No window or boundary row: the live row, when its last row is at or before the start.
	for _, l := range in.Live {
		if seen[l.Key] {
			continue
		}
		seen[l.Key] = true
		if l.HistorySince.After(p.Start) {
			// Its last row is after the start and none was seen: only a scan that stopped short
			// misses it. Nothing about it is proven.
			p.Unconstrained = true
			continue
		}
		p.Seed[l.Key] = keyState{state: l.State, flags: l.Flags}
	}
	return p
}

// lane is the lane state of an instance's (state, flags): "" when it draws nothing.
func lane(k keyState) string {
	switch k.state {
	case "firing":
		switch {
		case k.flags&flagSilenced != 0:
			return LaneSilenced
		case k.flags&flagMaintenance != 0:
			return LaneMaintenance
		}
		return LaneFiring
	case "pending":
		return LanePending
	case "nodata":
		return LaneNoData
	case "error":
		return LaneError
	}
	return ""
}
