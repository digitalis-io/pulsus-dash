package overlays

// Counts are a rule's live instances: in total, and firing (neither silenced nor in maintenance),
// firing and silenced, firing in maintenance, pending, nodata and error.
type Counts struct {
	Total, Firing, Silenced, Maintenance, Pending, NoData, Error int64
}

// The rule states of the body, in precedence order after paused (ALR-091).
const (
	StateFiring      = "firing"
	StateError       = "error"
	StateNoData      = "nodata"
	StatePending     = "pending"
	StateSilenced    = "silenced"
	StateMaintenance = "maintenance"
	StatePaused      = "paused"
	StateNormal      = "normal"
)

// CountRow is one group of a rule's live instances: its state, its flags & 6 and how many.
type CountRow struct {
	State string
	Flags int16
	N     int64
}

// AddCounts adds a group of live instances to c: a firing instance counts as silenced when its
// silenced bit is set, else in maintenance when that bit is, else firing.
func AddCounts(c *Counts, r CountRow) {
	c.Total += r.N
	switch r.State {
	case "firing":
		switch {
		case r.Flags&flagSilenced != 0:
			c.Silenced += r.N
		case r.Flags&flagMaintenance != 0:
			c.Maintenance += r.N
		default:
			c.Firing += r.N
		}
	case "pending":
		c.Pending += r.N
	case "nodata":
		c.NoData += r.N
	case "error":
		c.Error += r.N
	}
}

// RuleState is a rule's state (§4.2 Rule state): paused when paused, else the first of firing,
// error, nodata, pending, silenced and maintenance with a live count, else normal. missing says that the
// last evaluation found no data: pending and normal are then nodata, since nobody knows (T16-003).
func RuleState(paused, missing bool, c Counts) string {
	if paused {
		return StatePaused
	}
	if missing && c.Firing+c.Error+c.Silenced+c.Maintenance == 0 {
		return StateNoData
	}
	for _, x := range []struct {
		n     int64
		state string
	}{{c.Firing, StateFiring}, {c.Error, StateError}, {c.NoData, StateNoData}, {c.Pending, StatePending},
		{c.Silenced, StateSilenced}, {c.Maintenance, StateMaintenance}} {
		if x.n > 0 {
			return x.state
		}
	}
	return StateNormal
}
