package gateway

import (
	"container/list"
	"crypto/sha256"
	"sync"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// The slices of time of traces/held/range (T07-039): where they lie, and those that are kept.

const (
	mostSlices = 48
	// steppedSlices is from how many slices on they are whole ones of a round length. One or two are the time as asked, cut evenly.
	steppedSlices = 3
	// sliceDone is how long after its end a slice is finished: steps arrive late.
	sliceDone = 5 * time.Minute //nolint:unused // soon
	// Of all finished slices a server keeps this much, those that were asked for last, and none for longer than a day.
	slicesKept   = 32 << 20
	slicesKeptIn = 24 * time.Hour
	sliceValues  = 50
)

// timeSlice is [at, to) ms.
type timeSlice struct{ at, to int64 }

// slicesOf cuts [from, to) into at most most slices. Whole ones of a round length lie at the same places whenever they are asked for: only so
// can they be kept. When a part of one more would be needed at the beginning, that is left out.
func slicesOf(from, to int64, _ int) []timeSlice {
	return []timeSlice{{from, to}} // not yet
}

// heldSlice is who held the requests of a slice.
type heldSlice struct {
	traces  int // worked out
	about   int // of these from a part of their steps
	doubt   int // left out: nobody can tell who held them
	unnamed int // have a value that no query can name
	held    []heldShare
	more    bool // values were left out
}

type heldShare struct {
	value pulsusdb.TraceValue
	ns    int64
}

// keptSlices are finished slices, each of one question: who may see what of which source, the query with its filters as it is sent, and what
// tells the steps apart. The question is kept as a hash, so a text isn't.
type keptSlices struct {
	now   func() time.Time
	most  int // bytes
	mu    sync.Mutex
	bytes int
	order *list.List // the last one asked for is first
	m     map[sliceKey]*list.Element
}

type sliceKey struct {
	question [sha256.Size]byte
	timeSlice
}

func newKeptSlices(now func() time.Time) *keptSlices {
	return &keptSlices{now: now, most: slicesKept, order: list.New(), m: map[sliceKey]*list.Element{}}
}

// get and put don't keep anything yet.
func (k *keptSlices) get(sliceKey) *heldSlice { return nil }

func (k *keptSlices) put(sliceKey, *heldSlice) {}
