package listgen

import "time"

// What a read costs at the source, by how much it has to go through. "Measured" are single reads of a source of 7,274
// metrics, 433,000 series and 557 labels in December 2026, put in proportion; nothing larger was measured.
const (
	costInMemory   = 50 * time.Millisecond  // how many series there are: measured
	costMetadata   = 150 * time.Millisecond // measured
	costPattern    = 200 * time.Millisecond // names by a pattern, from memory too: measured
	costName       = 300 * time.Nanosecond  // names, of a series that fits: 0.13 s
	costLabelName  = 10 * time.Microsecond  // names of labels, of a series that fits: 2.3 to 5 s
	costValue      = 900 * time.Nanosecond  // values, of a series that has the label: 0.4 s
	costValueFound = 2100 * time.Nanosecond // those that a pattern fits: 0.9 s
	costSeries     = 40 * time.Microsecond  // series with their labels, of each that fits: 25,010 in 0.96 s
	costTop        = 2 * time.Microsecond   // the highest of a metric, of each that fits: assumed

	costLogNumbers  = 560 * time.Millisecond  // labels of logs with their numbers of values: measured
	costLogLabels   = 200 * time.Millisecond  // labels of logs, and the values of one: measured
	costTags        = 30 * time.Millisecond   // attributes of traces: measured
	costTagValues   = 60 * time.Millisecond   // the values of one: measured
	costTagsOfQuery = 4200 * time.Millisecond // under a query: measured

	// ownLimit ends a read at the source: its QUERY_TIMEOUT. A read goes on until then, or until it is done, when the one who asked
	// has left: assumed.
	ownLimit = 2 * time.Minute
)

func of(n int64, each time.Duration) time.Duration { return time.Duration(n) * each }
