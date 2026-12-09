package alertcore

import "testing"

// TestEffectiveAck (#640 §4.2): an ack is effective only with the bit set, in the instance's
// current episode, while it is firing, nodata or error.
func TestEffectiveAck(t *testing.T) {
	ep := func(n int64) *int64 { return &n }
	cases := []struct {
		state string
		bits  int16
		ep    *int64
		want  bool
	}{
		{"firing", 1, ep(3), true},
		{"nodata", 1 | 8, ep(3), true},
		{"error", 1, ep(3), true},
		{"firing", 1, ep(2), false},
		{"firing", 1, nil, false},
		{"firing", 0, ep(3), false},
		{"error", 2, ep(3), false},
		{"normal", 1, ep(3), false},
		{"pending", 1, ep(3), false},
		{"resolved", 1, ep(3), false},
		{"paused", 1, ep(3), false},
		{"nodata", 1, ep(4), false},
	}
	for _, c := range cases {
		if got := EffectiveAck(c.state, c.bits, c.ep, 3); got != c.want {
			t.Errorf("EffectiveAck(%s, %b, %v, 3) = %v, want %v", c.state, c.bits, c.ep, got, c.want)
		}
	}
}

// TestFlagsFromDB: stored bits 1 to 4 are silenced, maintenance, flapping and stale; bit 0 is not
// a core flag.
func TestFlagsFromDB(t *testing.T) {
	cases := []struct {
		bits int16
		want Flags
	}{
		{0, 0}, {1, 0}, {2, FlagSilenced}, {4, FlagMaintenance}, {8, FlagFlapping}, {16, FlagStale},
		{1 | 2 | 8, FlagSilenced | FlagFlapping}, {31, FlagSilenced | FlagMaintenance | FlagFlapping | FlagStale},
	}
	for _, c := range cases {
		if got := FlagsFromDB(c.bits); got != c.want {
			t.Errorf("FlagsFromDB(%b) = %b, want %b", c.bits, got, c.want)
		}
	}
}
