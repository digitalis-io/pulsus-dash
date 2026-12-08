package overlays

import (
	"testing"
	"time"
)

// TestEvidence (#526 §5, §4.2): the evidence table, the proven start, the split cut, the boundary
// overflow and the floor at or after the window's end.
func TestEvidence(t *testing.T) {
	const fl = int16(2) // silenced
	tick := func(n int, t time.Time) []Row {
		rs := make([]Row, n)
		for i := range rs {
			rs[i] = row(uint64(i+1), t, "normal", "firing")
		}
		return rs
	}
	liveAll := func(n int, state string, since time.Time) []Live {
		ls := make([]Live, n)
		for i := range ls {
			ls[i] = live(uint64(i+1), state, 0, since)
		}
		return ls
	}
	overflow := make([]Row, BoundaryCap+1)
	for i := range overflow {
		overflow[i] = flagRow(9999, at(13, 0).Add(time.Duration(i)*time.Second), "normal", 0, 0)
	}
	floor := func(t time.Time) *time.Time { return &t }

	cases := []struct {
		name string
		in   Input
		w    want
	}{
		{"a evicted firing 11–14", func() Input {
			in := window(nil, []Row{row(1, at(14, 0), "firing", "normal")})
			in.Now = at(15, 0)
			return in
		}(), want{spans: "firing 12:00:00–13:00:00 clipped", steps: "12:00:00=1", marks: "", problem: ProblemExact}},
		{"b silenced after the window, live", window(nil, []Row{flagRow(1, at(13, 15), "firing", 0, fl)},
			live(1, "firing", fl, at(13, 15))),
			want{spans: "firing 12:00:00–13:00:00 clipped", steps: "12:00:00=1", marks: ""}},
		{"b silenced after the window, evicted", window(nil, []Row{flagRow(1, at(13, 15), "firing", 0, fl)}),
			want{spans: "firing 12:00:00–13:00:00 clipped", steps: "12:00:00=1", marks: ""}},
		{"c floor 12:30", func() Input {
			in := window([]Row{row(1, at(12, 40), "firing", "resolved")}, nil, live(1, "resolved", 0, at(12, 40)))
			in.Floor = floor(at(12, 30))
			return in
		}(), want{spans: "unknown 12:00:00–12:30:00; firing 12:30:00–12:40:00 clipped", steps: "12:00:00=? 12:30:00=1 12:40:00=0",
			marks: "✓ 12:40:00", problem: ProblemUnknown, truncated: "no"}},
		{"d1 split tick, boundary complete", window(tick(WindowCap+1, at(12, 30)), nil, liveAll(WindowCap+1, "firing", at(12, 30))...),
			want{spans: "unknown 12:00:00–12:30:00; firing 12:30:00–… clipped", steps: "12:00:00=? 12:30:00=5001", marks: "",
				problem: ProblemUnknown, truncated: "yes"}},
		{"d2 split tick, boundary overflow", window(tick(WindowCap+1, at(12, 30)), overflow, liveAll(WindowCap+1, "firing", at(12, 30))...),
			want{spans: "unknown 12:00:00–12:30:00; firing 12:30:00–13:00:00 clipped", steps: "12:00:00=?", marks: "",
				problem: ProblemUnknown, truncated: "yes"}},
		{"e one onset", window([]Row{row(1, at(12, 40), "normal", "firing")}, nil, live(1, "firing", 0, at(12, 40))),
			want{spans: "firing 12:40:00–…", steps: "12:00:00=0 12:40:00=1", marks: "⚠ 12:40:00", problem: ProblemExact, truncated: "no"}},
		{"f one resolution", window([]Row{row(1, at(12, 31), "firing", "resolved")}, nil, live(1, "resolved", 0, at(12, 31))),
			want{spans: "firing 12:00:00–12:31:00 clipped", steps: "12:00:00=1 12:31:00=0", marks: "✓ 12:31:00"}},
		{"g resolved after a closed end", Input{From: at(12, 0), To: at(12, 59).Add(30 * time.Second), Now: at(13, 0),
			Boundary: []Row{row(1, at(12, 59).Add(45*time.Second), "firing", "resolved")},
			Live:     []Live{live(1, "resolved", 0, at(12, 59).Add(45*time.Second))}},
			want{spans: "firing 12:00:00–12:59:30 clipped", steps: "12:00:00=1", marks: ""}},
		{"h onset at from", window([]Row{row(1, at(12, 0), "normal", "firing")}, nil, live(1, "firing", 0, at(12, 0))),
			want{spans: "firing 12:00:00–…", steps: "12:00:00=1", marks: "⚠ 12:00:00"}},
		{"i resolution at from", window([]Row{row(1, at(12, 0), "firing", "resolved")}, nil, live(1, "resolved", 0, at(12, 0))),
			want{spans: "", steps: "12:00:00=0", marks: "✓ 12:00:00"}},
		{"j onset at to", window(nil, []Row{row(1, at(13, 0), "normal", "firing")}, live(1, "firing", 0, at(13, 0))),
			want{spans: "", steps: "12:00:00=0", marks: ""}},
		{"k overflow, proven firing", func() Input {
			b := make([]Row, BoundaryCap+1)
			for i := range b {
				b[i] = flagRow(1, at(13, 0).Add(time.Duration(i)*time.Second), "firing", 0, 0)
			}
			return window(nil, b, live(1, "firing", 0, at(15, 0)))
		}(), want{spans: "firing 12:00:00–13:00:00 clipped", steps: "12:00:00=?", marks: "", problem: ProblemUnknown, truncated: "yes"}},
		{"k overflow, proven pending", func() Input {
			b := make([]Row, BoundaryCap+1)
			for i := range b {
				b[i] = flagRow(1, at(13, 0).Add(time.Duration(i)*time.Second), "pending", 0, 0)
			}
			return window(nil, b, live(1, "pending", 0, at(15, 0)))
		}(), want{spans: "unknown 12:00:00–13:00:00 clipped", steps: "12:00:00=?", marks: "", problem: ProblemUnknown, truncated: "yes"}},
		{"l floor at to", func() Input {
			in := window(nil, nil, live(1, "firing", 0, at(11, 0)))
			in.Floor = floor(at(13, 0))
			return in
		}(), want{spans: "unknown 12:00:00–13:00:00", steps: "12:00:00=?", marks: "", problem: ProblemUnknown, truncated: "no"}},
		{"m floor after to", func() Input {
			in := window(nil, nil, live(1, "firing", 0, at(11, 0)))
			in.Floor = floor(at(14, 0))
			return in
		}(), want{spans: "unknown 12:00:00–13:00:00", steps: "12:00:00=?", marks: "", problem: ProblemUnknown, truncated: "no"}},
		{"l floor at to, boundary capped", func() Input {
			in := window(nil, overflow, live(1, "firing", 0, at(11, 0)))
			in.Floor = floor(at(13, 0))
			return in
		}(), want{spans: "unknown 12:00:00–13:00:00", steps: "12:00:00=?", marks: "", problem: ProblemUnknown, truncated: "yes"}},
		{"m floor after to, boundary capped", func() Input {
			in := window(nil, overflow, live(1, "firing", 0, at(11, 0)))
			in.Floor = floor(at(14, 0))
			return in
		}(), want{spans: "unknown 12:00:00–13:00:00", steps: "12:00:00=?", marks: "", problem: ProblemUnknown, truncated: "yes"}},
		{"m floor after to, window capped", func() Input {
			in := window(tick(WindowCap+1, at(12, 30)), nil, live(1, "firing", 0, at(11, 0)))
			in.Floor = floor(at(14, 0))
			return in
		}(), want{spans: "unknown 12:00:00–13:00:00", steps: "12:00:00=?", marks: "", problem: ProblemUnknown, truncated: "yes"}},
	}
	for _, c := range cases {
		check(t, c.name, Build(c.in), c.w)
	}
}

// TestEvidenceCut (#526 §4.2 Split cut): the oldest kept time's rows are discarded, the proof
// starts after it and the later groups are kept.
func TestEvidenceCut(t *testing.T) {
	rs := make([]Row, 0, WindowCap+1)
	for i := range WindowCap - 1 {
		rs = append(rs, row(uint64(i+1), at(12, 30), "normal", "firing"))
	}
	rs = append(rs, row(1, at(12, 45), "firing", "resolved"), row(2, at(12, 45), "firing", "resolved"))
	p := Evidence(window(newestFirst(rs...), nil))
	if !p.Cut || !p.Start.Equal(at(12, 30)) || len(p.Groups) != 1 || !p.Groups[0].At.Equal(at(12, 45)) {
		t.Fatalf("cut %v start %v groups %d, want a cut at 12:30 and the 12:45 group", p.Cut, p.Start, len(p.Groups))
	}
}
