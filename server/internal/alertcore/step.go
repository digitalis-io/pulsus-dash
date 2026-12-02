package alertcore

// Timing constants of T16-002 and T16-004.
const (
	ResolvedHoldMs = 15 * 60 * 1000 // T16-002
	FlapWindowMs   = 60 * 60 * 1000 // T16-004
	FlapThreshold  = 6
)

// NewInstance is a new instance: Normal, nothing notified.
func NewInstance() InstanceState { return InstanceState{} }

// Step evaluates one tick.
func Step(prev InstanceState, in TickInput, rule CoreRule) (InstanceState, []Transition) {
	_, _ = in, rule
	return prev, nil
}
