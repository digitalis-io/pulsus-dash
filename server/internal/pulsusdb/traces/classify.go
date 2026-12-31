package traces

// Kind is what a TraceQL query asks for.
type Kind int

// The kinds: a search for traces, or numbers over time.
const (
	KindSearch Kind = iota + 1
	KindMetrics
)

// Class is what the shape of a query says. Nothing in strings counts.
type Class struct {
	Kind Kind
	Func string // KindMetrics: the function
	Sets int    // how many `{ … }` stand before the first '|'
	// ByHand: an operator between steps (`>>`, `>`, `~` and their like) stands there, too.
	ByHand bool
	// Ranked: topk or bottomk after a function with by.
	Ranked bool
	// Hints: a top-level with(…), after which no stage can stand.
	Hints bool
}

// OfSteps reports whether the function measures the steps of a slice of time.
func (c Class) OfSteps() bool { return false }

// Classify reads the shape of a query.
func Classify(string) Class { return Class{} }
