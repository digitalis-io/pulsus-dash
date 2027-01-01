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
	sliceDone = 5 * time.Minute
	// Of all finished slices a server keeps this much, those that were asked for last, and none for longer than a day.
	slicesKept   = 32 << 20
	slicesKeptIn = 24 * time.Hour
	sliceValues  = 50
	triedBytes   = 300 // about what it takes to know that a slice was tried in vain
)

// sliceSteps are the round lengths, in s; beyond them, days.
var sliceSteps = []int64{1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800, 14400, 21600, 43200, 86400}

// timeSlice is [at, to) ms.
type timeSlice struct{ at, to int64 }

// slicesOf cuts [from, to) into at most most slices. Whole ones of a round length lie at the same places whenever they are asked for: only so
// can they be kept. When a part of one more would be needed at the beginning, that is left out.
func slicesOf(from, to int64, most int) []timeSlice {
	if most < steppedSlices {
		return slicesEven(from, to, most)
	}
	var out []timeSlice
	step := int64(0)
	for i := 0; ; i++ {
		if i < len(sliceSteps) {
			step = sliceSteps[i] * 1000
		} else {
			step *= 2
		}
		if (to+step-1)/step-from/step <= int64(most)+1 {
			break
		}
	}
	for at := max(from/step, (to+step-1)/step-int64(most)) * step; at < to; at += step {
		out = append(out, timeSlice{at, min(at+step, maxLogTimeMs)})
	}
	return out
}

// heldSlice is who held the requests of a slice.
type heldSlice struct {
	traces  int // worked out
	about   int // of these from a part of their steps
	doubt   int // left out: nobody can tell who held them
	unnamed int // have a value that no query can name
	held    []heldShare
	more    bool // values were left out

	unusable int // steps that were left out
	instant  int // traces that were left out: the first step has no length
	// The source stopped a read early, or didn't find a trace again: asked anew the slice may be another one, so it isn't kept.
	stopped bool
	unfound int
}

func (s *heldSlice) whole() bool { return !s.stopped && s.unfound == 0 }

type heldShare struct {
	value pulsusdb.TraceValue
	ns    int64
}

// bytes is about what a kept slice takes.
func (s *heldSlice) bytes() int {
	n := 400
	for _, h := range s.held {
		n += 48 + len(h.value.Value)
	}
	return n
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

type keptSlice struct {
	key  sliceKey
	at   time.Time // when it was read
	size int
	s    *heldSlice
	note sliceNote // when s is nil
}

func newKeptSlices(now func() time.Time) *keptSlices {
	return &keptSlices{now: now, most: slicesKept, order: list.New(), m: map[sliceKey]*list.Element{}}
}

// get answers a slice, or what is known of it.
func (k *keptSlices) get(key sliceKey) (*heldSlice, sliceNote) {
	k.mu.Lock()
	defer k.mu.Unlock()
	e := k.m[key]
	if e == nil {
		return nil, sliceNote{}
	}
	x := e.Value.(*keptSlice)
	if k.now().Sub(x.at) >= slicesKeptIn {
		k.drop(e)
		return nil, sliceNote{}
	}
	k.order.MoveToFront(e)
	return x.s, x.note
}

func (k *keptSlices) put(key sliceKey, s *heldSlice) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.set(&keptSlice{key: key, size: s.bytes(), s: s})
}

// note keeps what is known of a slice, if that isn't there: another run may have read it meanwhile.
func (k *keptSlices) note(key sliceKey, n sliceNote) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if e := k.m[key]; e != nil && e.Value.(*keptSlice).s != nil {
		return
	}
	k.set(&keptSlice{key: key, size: triedBytes, note: n})
}

// forget drops what was noted of a slice.
func (k *keptSlices) forget(key sliceKey) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if e := k.m[key]; e != nil && e.Value.(*keptSlice).s == nil {
		k.drop(e)
	}
}

func (k *keptSlices) set(x *keptSlice) {
	if e := k.m[x.key]; e != nil {
		k.drop(e)
	}
	x.at = k.now()
	k.m[x.key] = k.order.PushFront(x)
	k.bytes += x.size
	for k.bytes > k.most {
		k.drop(k.order.Back())
	}
}

func (k *keptSlices) drop(e *list.Element) {
	x := k.order.Remove(e).(*keptSlice)
	delete(k.m, x.key)
	k.bytes -= x.size
}

// sliceNote is what is known of a slice that isn't kept.
type sliceNote struct {
	tries  int  // in vain
	alone  bool // it failed or took too long, so it is read alone
	failed bool // and it was the source that failed
}
