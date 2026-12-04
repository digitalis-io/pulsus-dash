package overlays

import (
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
	// Unconstrained: some key may exist that no evidence covers (Overflow, or a live key with
	// rows the reads did not see).
	Unconstrained bool
	// LaterRows: some key has a row at To or later.
	LaterRows bool
}

// Evidence proves what the rows say of the window (§4.2 Start, Split cut, the evidence table).
func Evidence(in Input) Proof {
	return Proof{}
}
