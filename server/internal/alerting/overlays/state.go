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

// AddCounts adds a group of live instances to c.
func AddCounts(c *Counts, r CountRow) {}

// RuleState is a rule's state (§4.2 Rule state): paused when paused, else the first of firing,
// error, nodata, pending, silenced and maintenance with a live count, else normal.
func RuleState(paused bool, c Counts) string {
	return ""
}
