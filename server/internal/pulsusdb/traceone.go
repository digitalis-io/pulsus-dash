package pulsusdb

import (
	"context"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// ErrNoTrace: the source has no trace with this id, or no longer. Of a trace of another tenant it says the same.
var ErrNoTrace = errors.New("pulsusdb: no such trace")

// TraceQuery asks for one trace.
type TraceQuery struct {
	ID   string // 16 or 32 hex digits
	AtMs int64  // about when it was; -1 is not known
	// Large is called once, before more than Limits.TraceSmall bytes are kept of the trace. The read waits for it, and its
	// error ends the read and is returned as it is. nil lets every trace grow.
	Large func(ctx context.Context) error
}

// Why the reading of a trace stopped early.
const (
	CutBytes = "bytes" // Limits.DataBody
	CutSpans = "spans" // Limits.TraceSpans
)

// Trace is what was read of a trace. Its strings are kept once each and known by their places.
type Trace struct {
	ID           string // 32 lowercase hex
	Cut          string // "" when it was read to its end
	Completeness Completeness
}

// TraceAttr is an attribute: the places of its key and its value, and the type: 's' text, 'i' whole number, 'd' number,
// 'b' boolean, 'x' anything else, as JSON.
type TraceAttr struct {
	Key, Value uint32
	Type       byte
}

// TraceEvent is an event of a step.
type TraceEvent struct {
	At    int64  // ns since the epoch; 0 when it says nothing
	Name  uint32 // a value
	Attrs []TraceAttr
}

// TraceLink names a step of another trace.
type TraceLink struct {
	High, Low, Step uint64
}

// TraceDetail is what a step has beside its place in the tree. Detail fills it again and again.
type TraceDetail struct {
	Attrs   []TraceAttr
	Events  []TraceEvent
	Links   []TraceLink
	Message uint32 // a value
}

// Len is how many steps were read.
func (t *Trace) Len() int { return 0 }

// Step is step i, in the order they came.
func (t *Trace) Step(i int) *tracefacts.Step { return nil }

// Name is the place of the name of step i in Names.
func (t *Trace) Name(i int) uint32 { return 0 }

// Resource is the place of the resource of step i, -1 when it didn't come.
func (t *Trace) Resource(i int) int32 { return -1 }

// Resources is how many different resources there are.
func (t *Trace) Resources() int { return 0 }

// ResourceAttrs are the attributes of resource r, appended to into.
func (t *Trace) ResourceAttrs(r int32, into []TraceAttr) []TraceAttr { return into }

// Detail reads what step i has beside its place into d, whose lists it uses again.
func (t *Trace) Detail(i int, d *TraceDetail) {}

// NameText, Keys, Key and Value are the strings; valid as long as the trace is.
func (t *Trace) NameText(at uint32) []byte { return nil }
func (t *Trace) Keys() int                 { return 0 }
func (t *Trace) Key(at uint32) []byte      { return nil }
func (t *Trace) Values() int               { return 0 }
func (t *Trace) Value(at uint32) []byte    { return nil }

// Kept is how many bytes the trace counts, with what is needed to work out who held it.
func (t *Trace) Kept() int { return 0 }

// Trace reads one trace to its end, to Limits.DataBody bytes or Limits.TraceSpans steps, whichever comes first; what it
// has then is a Trace with Cut set, not an error (T06-031). It fails with KindTimeout when no byte comes within
// Timeouts.TraceFirst, or when it takes longer than Timeouts.TraceRead.
func (c *Client) Trace(ctx context.Context, rc *core.RequestCtx, q TraceQuery) (*Trace, error) {
	return nil, protocolError()
}
