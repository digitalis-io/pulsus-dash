// Package tracegen makes up traces for tests, the dev stack and the preview: eight named ones, each
// with its own difficulty, and a world of requests that goes on for ever, one every ten seconds. The
// same name or second always gives the same trace, byte for byte. It serves them as a PulsusDB does
// (Serve). All names, ids and values are invented, and the name of a service or a hall begins with mark.
package tracegen

import (
	"fmt"
	"iter"
	"math/rand/v2"
)

// The kinds and states of a step, as OTLP numbers them.
const (
	kindInternal = 1
	kindServer   = 2
	kindClient   = 3
	kindProducer = 4

	statusError = 2
)

const ms = int64(1e6) // ns

// mark begins the name of each place, so that nobody takes it for a real one, wherever its steps are sent.
const mark = "made-up-"

// Attr is an attribute; Value is a string, an int64, a float64 or a bool.
type Attr struct {
	Key   string
	Value any
}

// Event is something that happened in a step.
type Event struct {
	At    int64 // ns since the epoch
	Name  string
	Attrs []Attr
}

// Link names a step of another trace.
type Link struct{ Trace, Span string }

// Resource is what a step ran in.
type Resource struct{ Attrs []Attr }

// Span is one step. End is 0 while it still runs; Parent is "" for the first one.
type Span struct {
	ID, Parent, Name, Message string
	Kind, Status              int
	Start, End                int64 // ns since the epoch
	Attrs                     []Attr
	Events                    []Event
	Links                     []Link
	Res                       *Resource
}

// Trace is a trace; Spans may be gone through more than once. Large traces are made while they are
// read, so none has to be held whole.
type Trace struct {
	ID    string
	Spans iter.Seq[*Span]
}

// story builds a small trace, a step at a time, in ms from its start. A parent comes before its
// children, so the steps are in the order of the tree.
type story struct {
	start int64
	rng   *rand.Rand
	res   map[string]*Resource
	spans []*Span
}

func newStory(start int64, seed uint64) *story {
	return &story{start: start, rng: rand.New(rand.NewPCG(seed, 0x7ace)), res: map[string]*Resource{}} //nolint:gosec // made-up data
}

// in declares what a place reports about itself.
func (s *story) in(place string, attrs ...Attr) {
	s.res[place] = &Resource{Attrs: attrs}
}

// step adds a step that ran in place from `from` to `to` and returns its number; parent -1 is none.
func (s *story) step(parent int, place, name string, kind int, from, to float64, attrs ...Attr) int {
	n := len(s.spans)
	sp := &Span{ID: fmt.Sprintf("%016x", s.rng.Uint64()|1), Name: name, Kind: kind, Res: s.res[place],
		Start: s.at(from), End: s.at(to), Attrs: attrs}
	if parent >= 0 {
		sp.Parent = s.spans[parent].ID
	}
	s.spans = append(s.spans, sp)
	return n
}

// fail marks step n as failed.
func (s *story) fail(n int, message string, attrs ...Attr) {
	sp := s.spans[n]
	sp.Status, sp.Message, sp.Attrs = statusError, message, append(sp.Attrs, attrs...)
}

// event adds an event to step n.
func (s *story) event(n int, at float64, name string, attrs ...Attr) {
	s.spans[n].Events = append(s.spans[n].Events, Event{At: s.at(at), Name: name, Attrs: attrs})
}

func (s *story) at(t float64) int64 { return s.start + int64(t*1000)*1000 }

func (s *story) trace(id string) Trace {
	return Trace{ID: id, Spans: func(yield func(*Span) bool) {
		for _, sp := range s.spans {
			if !yield(sp) {
				return
			}
		}
	}}
}
