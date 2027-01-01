package pulsusdb

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/tracefacts"
)

// ErrNoTrace: the source has no trace with this id, or no longer. Of a trace of another tenant it says the same.
var ErrNoTrace = errors.New("pulsusdb: no such trace")

// errNoByte ends a read whose first byte doesn't come in time.
var errNoByte = errors.New("pulsusdb: no byte in time")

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

// What is kept of a step and its attributes; what is more is left out and counted (T04-020).
const (
	MaxTraceAttrs  = 128 // of a step, an event or a resource
	MaxTraceEvents = 256
	MaxTraceLinks  = 128
	maxTraceName   = 1024 // bytes, as the longest key
	// traceString is how much is read of a longer string: more than is kept of any, so that a secret in it is found whole.
	traceString = 16 << 10
	// traceTexts is how many bytes the names of all steps may take, and how many the keys of all attributes: held, and written
	// with their escapes, since all of them are in the first line.
	traceTexts = 4_000_000
	// stepCost is a step without its name and attributes: 56 bytes, and as many for its places in the tree, how long it held, and
	// the way down to it (tracefacts).
	stepCost = 112
)

// Trace is what was read of a trace. Its strings are kept once each and known by their places.
type Trace struct {
	ID           string // 32 lowercase hex
	Cut          string // "" when it was read to its end
	Completeness Completeness
	Unusable     int // steps without a usable id or beginning, which were left out

	rows      []*[rowsPiece]traceRow
	n         int
	blocks    []int32 // the resource of each block of the source, -1 when it didn't come
	names     dictionary
	keys      dictionary
	values    dictionary
	resources dictionary // their attributes as they are kept
	details   arena
	kept      int
}

const rowsPiece = 512

// traceRow is a step as it is held.
type traceRow struct {
	tracefacts.Step
	name   uint32
	block  int32
	detail uint64 // 0: it has nothing else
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
func (t *Trace) Len() int { return t.n }

func (t *Trace) row(i int) *traceRow { return &t.rows[i/rowsPiece][i%rowsPiece] }

// Step is step i, in the order they came.
func (t *Trace) Step(i int) *tracefacts.Step { return &t.row(i).Step }

// Name is the place of the name of step i.
func (t *Trace) Name(i int) uint32 { return t.row(i).name }

// Resource is the place of the resource of step i, -1 when it didn't come.
func (t *Trace) Resource(i int) int32 { return t.blocks[t.row(i).block] }

// Resources is how many different resources there are.
func (t *Trace) Resources() int { return len(t.resources.refs) }

// ResourceAttrs are the attributes of resource r, appended to into.
func (t *Trace) ResourceAttrs(r int32, into []TraceAttr) []TraceAttr {
	k := kept(t.resources.at(uint32(r))) //nolint:gosec // a place
	return k.attrs(into)
}

// Detail reads what step i has beside its place into d, whose lists it uses again.
func (t *Trace) Detail(i int, d *TraceDetail) {
	events := d.Events[:cap(d.Events)]
	*d = TraceDetail{Attrs: d.Attrs[:0], Links: d.Links[:0]}
	ref := t.row(i).detail
	if ref == 0 {
		d.Events = events[:0]
		return
	}
	k := kept(t.details.get(ref))
	d.Attrs = k.attrs(d.Attrs)
	n := int(k.number()) //nolint:gosec // at most MaxTraceEvents
	for len(events) < n {
		events = append(events, TraceEvent{})
	}
	d.Events = events[:n]
	for j := range d.Events {
		e := &d.Events[j]
		e.At, e.Name = int64(k.number()), uint32(k.number()) //nolint:gosec // as it was written
		e.Attrs = k.attrs(e.Attrs[:0])
	}
	for range k.number() {
		d.Links = append(d.Links, TraceLink{k.number(), k.number(), k.number()})
	}
	d.Message = uint32(k.number()) //nolint:gosec // a place
}

// Names is how many different names there are; the first one is "".
func (t *Trace) Names() int { return len(t.names.refs) }

// NameText is a name. The strings are valid as long as the trace is.
func (t *Trace) NameText(at uint32) []byte { return t.names.at(at) }

// Keys is how many keys there are.
func (t *Trace) Keys() int { return len(t.keys.refs) }

// Key is a key of an attribute.
func (t *Trace) Key(at uint32) []byte { return t.keys.at(at) }

// Values is how many values there are; the first one is "".
func (t *Trace) Values() int { return len(t.values.refs) }

// Value is a value of an attribute, the name of an event, or a message.
func (t *Trace) Value(at uint32) []byte { return t.values.at(at) }

// Kept is how many bytes the trace counts, with what is needed to work out who held it.
func (t *Trace) Kept() int { return t.kept }

// Trace reads one trace to its end, to Limits.DataBody bytes or Limits.TraceSpans steps, whichever comes first; what it
// has then is a Trace with Cut set, not an error (T06-031). It fails with KindTimeout when no byte comes within
// Timeouts.TraceFirst, or when it takes longer than Timeouts.TraceRead. The tenant's place is free when it returns.
func (c *Client) Trace(ctx context.Context, rc *core.RequestCtx, q TraceQuery) (*Trace, error) {
	id, ok := traceID(q.ID)
	if !ok || len(q.ID) != 16 && len(q.ID) != 32 {
		return nil, protocolError()
	}
	form := url.Values{}
	if q.AtMs >= 0 { // a source may look there first; far enough around it, as nobody knows how exact it is
		const day = 24 * time.Hour / time.Millisecond
		form.Set("start", nsParam(max(0, q.AtMs-int64(day))*1e6))
		form.Set("end", nsParam(min(maxGridMs, q.AtMs+int64(day))*1e6))
	}
	ctx, cancel := context.WithTimeout(ctx, c.o.Timeouts.TraceRead)
	defer cancel()
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	first := time.AfterFunc(c.o.Timeouts.TraceFirst, func() { stop(errNoByte) })
	defer first.Stop()
	r := newTraceReader(ctx, id, q, c.o.Limits)
	cl := call{route: "traces_one", method: http.MethodGet, path: "/api/traces/v1/trace/" + strings.ToLower(q.ID), form: form,
		limit: c.o.Limits.DataBody, capped: true, retry: true,
		one: &oneRead{began: func() { first.Stop() }, capped: func() { r.t.Cut = CutBytes }}}
	comp, err := c.traceObject(ctx, rc, cl, 0, func(d *upstreamDecoder, _ *compBuilder, key string) error {
		if key == "resourceSpans" {
			return eachElement(d, func() error { return r.block(d) }, tokObjStart)
		}
		return skipValue(d)
	}, r.say)
	var pe *Error
	switch {
	case r.refused != nil:
		return nil, r.refused
	case errors.As(err, &pe) && pe.noTrace, err == nil && r.t.n == 0 && r.t.Cut == "" && r.unusable == 0:
		return nil, ErrNoTrace
	case err != nil:
		return nil, err
	case r.t.n == 0 && r.t.Cut == "":
		return nil, &Error{Kind: KindTooBroad, Message: fmt.Sprintf("the trace can't be shown: none of its steps, %d in all, has a usable id and a beginning", r.unusable)}
	case r.t.n == 0:
		return nil, &Error{Kind: KindTooBroad, Message: "not one step of the trace could be read whole"}
	}
	r.t.Completeness, r.t.Unusable = comp, r.unusable
	return r.t, nil
}

// say says in b what of the trace is missing.
func (r *traceReader) say(b *compBuilder) {
	tell := func(n int, one, many string) {
		if n > 0 {
			text := fmt.Sprintf("%d %s", n, many)
			if n == 1 {
				text = "1 " + one
			}
			b.c.Warnings = append(b.c.Warnings, text)
		}
	}
	warn := func(n int, one, many string) { // something isn't there
		b.c.Truncated = b.c.Truncated || n > 0
		tell(n, one, many)
	}
	switch t := r.t; t.Cut {
	case CutBytes:
		warn(t.n, "step was read before the limit of 256 MB; there are more", "steps were read before the limit of 256 MB; there are more")
	case CutSpans:
		warn(t.n, "step was read, the most there may be; there are more", "steps were read, the most there may be; there are more")
	}
	homeless := 0
	for i := range r.t.n {
		if r.t.Resource(i) < 0 {
			homeless++
		}
	}
	if r.t.Cut != "" { // else the source has none
		warn(homeless, "step has no resource: reading stopped before it came", "steps have no resource: reading stopped before it came")
	}
	warn(r.bare, "step has no attributes: there was no more room", "steps have no attributes: there was no more room")
	warn(r.lostPlaces, "resource has no attributes: there was no more room", "resources have no attributes: there was no more room")
	warn(r.nameless, "step has no name: there was no more room", "steps have no name: there was no more room")
	warn(r.unkeyed, "attribute was left out: the trace has too many different keys", "attributes were left out: the trace has too many different keys")
	warn(r.over, "attribute, event or link was left out: over the limit for a step, or it named nothing", "attributes, events and links were left out: over the limits for a step, or they named nothing")
	warn(r.shortened, "long name or value was cut", "long names and values were cut")
	warn(r.others, "step of another trace was left out", "steps of another trace were left out")
	warn(r.unusable, "step without a usable id or beginning was left out", "steps without a usable id or beginning were left out")
	tell(r.early, "step ends before it begins, and is shown without a length", "steps end before they begin, and are shown without a length")
	tell(r.endless, "step has an end that can't be read, and is taken as still running", "steps have an end that can't be read, and are taken as still running")
}
