package tracegen

// Every is the distance of two requests of the world, in seconds.
const Every = every

// World is not built yet.
func World(int64) Trace { return Trace{Spans: func(func(*Span) bool) {}} }

// EndingAt is not built yet.
func EndingAt(string, int64) (Trace, bool) { return Trace{}, false }
