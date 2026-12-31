package tracegen

import (
	"fmt"
	"iter"
	"math/rand/v2"
	"strconv"
	"strings"
)

// every is the distance of two requests of the world, in seconds.
const every = 10

const worldID = "7ace000000000001"

// at makes the request of the world that begins at second sec (a multiple of `every`): six in ten pay,
// the others read. From minute 20 to 40 of each hour a third of the payments in one region are slow.
func at(sec int64) Trace {
	seed := uint64(sec)                 //nolint:gosec // sec >= 0
	r := rand.New(rand.NewPCG(seed, 1)) //nolint:gosec // made-up data
	s := newStory(sec*1e9+r.Int64N(5e9), seed)
	region := []string{"eu-west", "eu-north", "us-east"}[r.IntN(3)]
	switch n := r.IntN(100); {
	case n < 60:
		minute := sec / 60 % 60
		checkout(s, minute >= 20 && minute < 40 && region == "eu-west", region)
	case n < 85:
		browse(s, "GET /cart", "cart", region, r.IntN(50) == 0)
	default:
		browse(s, "GET /prices", "pricing", region, false)
	}
	return s.trace(fmt.Sprintf("%s%016x", worldID, sec))
}

// between are the world's requests that begin in [from, to) ns, the most recent first.
func between(from, to int64) iter.Seq[Trace] {
	return func(yield func(Trace) bool) {
		for sec := to / 1e9 / every * every; sec >= max(0, from/1e9-every); sec -= every {
			t := at(sec)
			for sp := range t.Spans { // the first step has the time of the request
				if sp.Start >= from && sp.Start < to && !yield(t) {
					return
				}
				break
			}
		}
	}
}

// ByID finds a named trace or one of the world.
func ByID(id string) (Trace, bool) {
	for _, n := range Names {
		if ID(n) == id {
			return Named(n)
		}
	}
	hex, ok := strings.CutPrefix(id, worldID)
	sec, err := strconv.ParseInt(hex, 16, 64)
	if !ok || len(hex) != 16 || err != nil || sec <= 0 || sec > 9e9 || sec%every != 0 {
		return Trace{}, false
	}
	return at(sec), true
}
