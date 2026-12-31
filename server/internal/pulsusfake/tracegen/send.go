package tracegen

import "fmt"

// Every is the distance of two requests of the world, in seconds.
const Every = every

// World is the request of the world that begins in the Every seconds from sec on, which is a multiple of Every. It is
// over within 10 s of sec.
func World(sec int64) Trace { return at(sec) }

// EndingAt is a named trace whose last step ends at the time end (ns since the epoch), to be sent to a source beside
// those that were sent before: its id is one of its own for each end. `plain` has no name with a mark and `over` is
// made to break limits, so neither is given.
func EndingAt(name string, end int64) (Trace, bool) {
	if name == "plain" || name == "over" {
		return Trace{}, false
	}
	t, ok := tell(name, ID(name), 0)
	if !ok {
		return Trace{}, false
	}
	var last int64
	for sp := range t.Spans {
		last = max(last, sp.Start, sp.End)
	}
	number := 0
	for i, n := range Names {
		if n == name {
			number = i + 1
		}
	}
	return tell(name, fmt.Sprintf("7ace%04x%024x", number, end), end-last)
}
