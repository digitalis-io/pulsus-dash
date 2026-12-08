package overlays

import (
	"encoding/binary"
	"fmt"
	"strings"
	"testing"
	"time"
)

// at is a time on the tests' day: at(12, 22) is 12:22 UTC.
func at(h, m int) time.Time { return time.Date(2026, 12, 4, h, m, 0, 0, time.UTC) }

// k is a labels hash from a number.
func k(n uint64) [8]byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], n)
	return b
}

func str(s string) *string { return &s }

// row is a state row of key n from → to at t (from "" is absent before it).
func row(n uint64, t time.Time, from, to string) Row {
	r := Row{At: t, Key: k(n), To: to}
	if from != "" {
		r.From = str(from)
	}
	return r
}

// flagRow is a flag row of key n in state s, its flags moving from fb to fa.
func flagRow(n uint64, t time.Time, s string, fb, fa int16) Row {
	return Row{At: t, Key: k(n), From: str(s), To: s, FlagsBefore: fb, FlagsAfter: fa}
}

// withFlags is r with its flags before and after.
func withFlags(r Row, fb, fa int16) Row {
	r.FlagsBefore, r.FlagsAfter = fb, fa
	return r
}

// newestFirst orders rows newest first (the window read's order); equal times keep their order.
func newestFirst(rs ...Row) []Row {
	out := make([]Row, 0, len(rs))
	for i := len(rs) - 1; i >= 0; i-- {
		out = append(out, rs[i])
	}
	return out
}

// window is the 12:00–13:00 input, now 13:00.
func window(win []Row, boundary []Row, live ...Live) Input {
	return Input{From: at(12, 0), To: at(13, 0), Now: at(13, 0), Window: win, Boundary: boundary, Live: live}
}

func live(n uint64, state string, flags int16, since time.Time) Live {
	return Live{Key: k(n), State: state, Flags: flags, HistorySince: since}
}

func hm(t time.Time) string { return t.UTC().Format("15:04:05") }

// spansText is "state from–to[ clipped]" per span; an open span ends in "…".
func spansText(ss []Span) string {
	var out []string
	for _, s := range ss {
		end := "…"
		if s.To != nil {
			end = hm(*s.To)
		}
		c := ""
		if s.Clipped {
			c = " clipped"
		}
		out = append(out, fmt.Sprintf("%s %s–%s%s", s.State, hm(s.From), end, c))
	}
	return strings.Join(out, "; ")
}

// stepsText is "time=n" per step, n "?" when unproven.
func stepsText(ss []Step) string {
	var out []string
	for _, s := range ss {
		n := "?"
		if s.N != nil {
			n = fmt.Sprint(*s.N)
		}
		out = append(out, hm(s.At)+"="+n)
	}
	return strings.Join(out, " ")
}

// marksText is "⚠ time" or "✓ time" per mark.
func marksText(ms []Mark) string {
	var out []string
	for _, m := range ms {
		g := "⚠"
		if m.Kind == MarkResolved {
			g = "✓"
		}
		out = append(out, g+" "+hm(m.At))
	}
	return strings.Join(out, " ")
}

type want struct {
	spans, steps, marks string
	problem             string
	// truncated: "yes" or "no" is asserted; "" is not checked.
	truncated string
}

func check(t *testing.T, name string, h History, w want) {
	t.Helper()
	if got := spansText(h.Spans); got != w.spans {
		t.Errorf("%s: spans %q, want %q", name, got, w.spans)
	}
	if w.steps != "-" {
		if got := stepsText(h.Steps); got != w.steps {
			t.Errorf("%s: steps %q, want %q", name, got, w.steps)
		}
	}
	if got := marksText(h.Marks); got != w.marks {
		t.Errorf("%s: marks %q, want %q", name, got, w.marks)
	}
	if w.problem != "" && h.Problem != w.problem {
		t.Errorf("%s: problem %q, want %q", name, h.Problem, w.problem)
	}
	if w.truncated != "" && h.Truncated != (w.truncated == "yes") {
		t.Errorf("%s: truncated %v, want %s", name, h.Truncated, w.truncated)
	}
}
