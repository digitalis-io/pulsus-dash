package overlays

import (
	"testing"
	"time"
)

// TestEpisodes (#526 §5): proven onsets and resolutions only.
func TestEpisodes(t *testing.T) {
	over := func(n uint64, s string) []Row {
		b := make([]Row, BoundaryCap+1)
		for i := range b {
			b[i] = flagRow(n, at(13, 0).Add(time.Duration(i)*time.Second), s, 0, 0)
		}
		return b
	}
	sole := func(to string) Input {
		return window([]Row{row(1, at(12, 30), "firing", to)}, nil, live(1, to, 0, at(12, 30)))
	}
	cases := []struct {
		name string
		in   Input
		w    want
	}{
		{"a firing across both edges", window(nil, nil, live(1, "firing", 0, at(11, 0))),
			want{spans: "firing 12:00:00–… clipped", steps: "12:00:00=1", marks: ""}},
		{"b silence then unsilence", window(newestFirst(flagRow(1, at(12, 10), "firing", 0, 2), flagRow(1, at(12, 20), "firing", 2, 0)), nil,
			live(1, "firing", 0, at(12, 20))),
			want{spans: "firing 12:00:00–12:10:00 clipped; silenced 12:10:00–12:20:00; firing 12:20:00–…", steps: "12:00:00=1", marks: ""}},
		{"c resolved while silenced", window([]Row{withFlags(row(1, at(12, 30), "firing", "resolved"), 2, 2)}, nil,
			live(1, "resolved", 2, at(12, 30))),
			want{spans: "silenced 12:00:00–12:30:00 clipped", steps: "12:00:00=1 12:30:00=0", marks: "✓ 12:30:00"}},
		{"d A throughout, B inside", window(newestFirst(row(2, at(12, 10), "normal", "firing"), row(2, at(12, 20), "firing", "resolved")), nil,
			live(1, "firing", 0, at(11, 0)), live(2, "resolved", 0, at(12, 20))),
			want{spans: "firing 12:00:00–… clipped", steps: "12:00:00=1 12:10:00=2 12:20:00=1", marks: ""}},
		{"e A resolves as B fires", window(newestFirst(row(1, at(12, 30), "firing", "resolved"), row(2, at(12, 30), "normal", "firing")), nil,
			live(1, "resolved", 0, at(12, 30)), live(2, "firing", 0, at(12, 30))),
			want{spans: "firing 12:00:00–… clipped", steps: "12:00:00=1", marks: ""}},
		{"f 3 then 1", window(newestFirst(row(1, at(12, 10), "normal", "firing"), row(2, at(12, 10), "normal", "firing"),
			row(3, at(12, 10), "normal", "firing"), row(2, at(12, 20), "firing", "resolved"), row(3, at(12, 20), "firing", "resolved")), nil),
			want{spans: "firing 12:10:00–…", steps: "12:00:00=0 12:10:00=3 12:20:00=1", marks: "⚠ 12:10:00"}},
		{"g normal gap", window(newestFirst(row(1, at(12, 10), "normal", "firing"), row(1, at(12, 20), "firing", "resolved"),
			row(1, at(12, 40), "resolved", "firing")), nil),
			want{spans: "firing 12:10:00–12:20:00; firing 12:40:00–…", steps: "12:00:00=0 12:10:00=1 12:20:00=0 12:40:00=1",
				marks: "⚠ 12:10:00 ✓ 12:20:00 ⚠ 12:40:00"}},
		{"h to resolved", sole("resolved"), want{spans: "firing 12:00:00–12:30:00 clipped", steps: "-", marks: "✓ 12:30:00"}},
		{"h to error", sole("error"), want{spans: "firing 12:00:00–12:30:00 clipped; error 12:30:00–…", steps: "-", marks: ""}},
		{"h to nodata", sole("nodata"), want{spans: "firing 12:00:00–12:30:00 clipped; nodata 12:30:00–…", steps: "-", marks: ""}},
		{"h to paused", sole("paused"), want{spans: "firing 12:00:00–12:30:00 clipped", steps: "-", marks: ""}},
		{"i proven pending, unconstrained", window(nil, over(9, "normal"), live(1, "pending", 0, at(11, 0))),
			want{spans: "unknown 12:00:00–13:00:00 clipped", steps: "12:00:00=?", marks: ""}},
		{"j proven firing, unconstrained", window(nil, over(9, "normal"), live(1, "firing", 0, at(11, 0))),
			want{spans: "firing 12:00:00–13:00:00 clipped", steps: "12:00:00=?", marks: ""}},
	}
	for _, c := range cases {
		check(t, c.name, Build(c.in), c.w)
	}
}

// TestLaneSpans (ALR-093 acceptance): five instances, one firing 12:22–12:31, three from 12:40.
func TestLaneSpans(t *testing.T) {
	in := window(newestFirst(row(1, at(12, 22), "normal", "firing"), row(1, at(12, 31), "firing", "resolved"),
		row(2, at(12, 40), "normal", "firing"), row(3, at(12, 40), "normal", "firing"), row(4, at(12, 40), "normal", "firing")), nil,
		live(1, "resolved", 0, at(12, 31)), live(2, "firing", 0, at(12, 40)), live(3, "firing", 0, at(12, 40)),
		live(4, "firing", 0, at(12, 40)), live(5, "normal", 0, at(10, 0)))
	h := Build(in)
	check(t, "acceptance", h, want{spans: "firing 12:22:00–12:31:00; firing 12:40:00–…",
		steps: "12:00:00=0 12:22:00=1 12:31:00=0 12:40:00=3", marks: "⚠ 12:22:00 ✓ 12:31:00 ⚠ 12:40:00", problem: ProblemExact})
	if len(h.ProblemKeys) != 4 || h.ProblemKeys[0] != "0000000000000001" {
		t.Errorf("problem keys %v, want the four keys that fired", h.ProblemKeys)
	}
	// 101 distinct firing keys: every one is a problem key (no cap).
	var rs []Row
	for i := range 101 {
		rs = append(rs, row(uint64(i+1), at(12, 10), "normal", "firing"))
	}
	if h := Build(window(newestFirst(rs...), nil)); len(h.ProblemKeys) != 101 || h.Problem != ProblemExact {
		t.Errorf("%d problem keys (%s), want 101 exact", len(h.ProblemKeys), h.Problem)
	}
}

// TestCap (§4.2 Cap): 300 spans keep the newest 199 and an unknown prefix; marks keep the newest
// 200; steps past 1 000 keep the newest and read unproven before them.
func TestCap(t *testing.T) {
	flips := func(n int) Input {
		var rs []Row
		for i := range n {
			t0 := at(12, 0).Add(time.Duration(i) * 5 * time.Second)
			rs = append(rs, row(1, t0, "normal", "firing"), row(1, t0.Add(2*time.Second), "firing", "resolved"))
		}
		return window(newestFirst(rs...), nil)
	}
	h := Build(flips(300))
	if len(h.Spans) != MaxSpans || !h.Truncated || h.Problem != ProblemUnknown {
		t.Fatalf("%d spans, truncated %v, problem %s; want %d, true, unknown", len(h.Spans), h.Truncated, h.Problem, MaxSpans)
	}
	first, second := h.Spans[0], h.Spans[1]
	if first.State != LaneUnknown || !first.From.Equal(at(12, 0)) || first.To == nil || !first.To.Equal(second.From) {
		t.Errorf("first span %+v, want unknown from 12:00 to the oldest kept span", first)
	}
	if last := h.Spans[len(h.Spans)-1]; !last.From.Equal(at(12, 0).Add(299 * 5 * time.Second)) {
		t.Errorf("last span from %v, want the newest", last.From)
	}
	if len(h.Marks) != MaxMarks || !h.Marks[len(h.Marks)-1].At.Equal(at(12, 0).Add(299*5*time.Second+2*time.Second)) {
		t.Errorf("%d marks, want the newest %d", len(h.Marks), MaxMarks)
	}
	h = Build(flips(600))
	if len(h.Steps) != MaxSteps || h.Steps[0].N != nil || !h.Steps[0].At.Equal(at(12, 0)) || !h.Truncated {
		t.Errorf("%d steps, first %+v; want %d with an unproven first step at 12:00", len(h.Steps), h.Steps[0], MaxSteps)
	}
}
