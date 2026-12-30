package dispatch

import "time"

// lookTime is when a group with a mute until end is looked at next.
func lookTime(_, now time.Time) time.Time { return now }
