package pulsusdb

import (
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
)

type stepCase struct {
	From    int64 `json:"from"`
	To      int64 `json:"to"`
	WidthPx int   `json:"width_px"`
	// MinStep is the least step (min_step_ms, the log routes); 0 or absent = none.
	MinStep int64  `json:"min_step_ms"`
	Step    int64  `json:"step"`
	Start   int64  `json:"start"`
	End     int64  `json:"end"`
	Error   string `json:"error"`
}

func loadStepCases(t *testing.T, name string, want int) []stepCase {
	t.Helper()
	b, err := os.ReadFile("../../../wire/fixtures/json/" + name) // #nosec G304 -- fixed fixture names of the tests
	if err != nil {
		t.Fatal(err)
	}
	var cases []stepCase
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) != want {
		t.Fatalf("%s: %d cases, want %d", name, len(cases), want)
	}
	return cases
}

// checkStepCases runs grid over cases and reports whether the corpus has a refused range.
func checkStepCases(t *testing.T, cases []stepCase, grid func(int64, int64, int) (Grid, error)) (sawErr bool) {
	t.Helper()
	for _, c := range cases {
		g, err := grid(c.From, c.To, c.WidthPx)
		if c.Error == "range" {
			sawErr = true
			if !errors.Is(err, ErrRangeTooLong) {
				t.Errorf("%d..%d @%d: err %v, want ErrRangeTooLong", c.From, c.To, c.WidthPx, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%d..%d @%d: %v", c.From, c.To, c.WidthPx, err)
			continue
		}
		if g != (Grid{Start: c.Start, End: c.End, Step: c.Step}) {
			t.Errorf("%d..%d @%d: %+v, want step %d start %d end %d", c.From, c.To, c.WidthPx, g, c.Step, c.Start, c.End)
		}
	}
	return sawErr
}

// unit:promql-step (Go half): every case of wire/fixtures/json/promql-step.json (A.3, #303).
func TestPromGridCases(t *testing.T) {
	cases := loadStepCases(t, "promql-step.json", 21)
	if !checkStepCases(t, cases, PromGrid) {
		t.Error("the corpus lacks the 14 610-day case")
	}
	saw := false
	for _, c := range cases {
		if c.To-c.From == 21_600_000 && c.WidthPx == 560 && c.Step == 30_000 {
			saw = true
		}
	}
	if !saw {
		t.Error("the corpus lacks the 6 h at 560 px case (30 s, #303)")
	}
}

// #303: the step is the ladder entry nearest range / width, never below the scrape interval, and
// a grid never has more than 11 000 steps.
func TestPromGridProperties(t *testing.T) {
	if PromLadder[0] != 15_000 || PromLadder[len(PromLadder)-1] != 86_400_000 || !slices.IsSorted(PromLadder) {
		t.Fatalf("PromLadder %v: want 15 s … 1 d, ascending", PromLadder)
	}
	spans := []int64{1, 59_000, 900_000, 3_600_000, 21_600_000, 86_400_000, 604_800_000, 2_592_000_000, 31_536_000_000}
	for _, span := range spans {
		for _, w := range []int{1, 60, 280, 560, 1200, 1600, 3840, 10_000} {
			g, err := PromGrid(0, span, w)
			if errors.Is(err, ErrRangeTooLong) {
				continue
			}
			if err != nil {
				t.Fatalf("%d @%d: %v", span, w, err)
			}
			if g.Step < 15_000 || !slices.Contains(PromLadder, g.Step) {
				t.Errorf("%d @%d: step %d is not a ladder entry of at least 15 s", span, w, g.Step)
			}
			if n := (g.End - g.Start) / g.Step; n > maxSteps {
				t.Errorf("%d @%d: %d steps, over %d", span, w, n, maxSteps)
			}
			// Nearest: no other entry is closer to span / w, unless the step was raised for the
			// 11 000-step limit or the 15 s floor.
			i := slices.Index(PromLadder, g.Step)
			if i > 0 && (g.End-g.Start)/PromLadder[i-1] <= maxSteps && 2*span < (PromLadder[i-1]+g.Step)*int64(w) {
				t.Errorf("%d @%d: step %d, but %d is nearer", span, w, g.Step, PromLadder[i-1])
			}
			if i+1 < len(PromLadder) && 2*span >= (g.Step+PromLadder[i+1])*int64(w) {
				t.Errorf("%d @%d: step %d, but %d is nearer", span, w, g.Step, PromLadder[i+1])
			}
		}
	}
}

// unit:log-step: LogGrid keeps the #62 rule (first entry of 1 s … 1 d at least range / width)
// for the log routes, whose pages, volume and transcripts sit on it (#303 leaves it unchanged).
func TestLogGridCases(t *testing.T) {
	cases := loadStepCases(t, "log-step.json", 21)
	i := slices.IndexFunc(cases, func(c stepCase) bool { return c.MinStep != 0 })
	if i != 14 || !checkStepCases(t, cases[:i], LogGrid) {
		t.Errorf("the first case with a minimum is %d, want 14, after the 14 610-day case", i)
	}
	// With a minimum (#888) the step is the least entry that is wide enough and not below it.
	for _, c := range cases {
		g, err := LogGridMin(c.From, c.To, c.WidthPx, c.MinStep)
		if c.Error == "range" {
			if !errors.Is(err, ErrRangeTooLong) {
				t.Errorf("%d..%d @%d min %d: err %v, want ErrRangeTooLong", c.From, c.To, c.WidthPx, c.MinStep, err)
			}
			continue
		}
		if err != nil || g != (Grid{Start: c.Start, End: c.End, Step: c.Step}) {
			t.Errorf("%d..%d @%d min %d: %+v %v, want step %d start %d end %d", c.From, c.To, c.WidthPx, c.MinStep, g, err, c.Step, c.Start, c.End)
		}
	}
}

// promGridAt parity (Go half, #304 §A.1): every case of wire/fixtures/json/promql-step-at.json.
func TestPromGridStep(t *testing.T) {
	b, err := os.ReadFile("../../../wire/fixtures/json/promql-step-at.json") // #nosec G304 -- a fixed fixture
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		From, To   int64
		StepMs     int64 `json:"step_ms"`
		Start, End int64
		Error      string
	}
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) != 10 {
		t.Fatalf("%d cases, want 10", len(cases))
	}
	for _, c := range cases {
		g, err := PromGridStep(c.From, c.To, c.StepMs)
		switch c.Error {
		case "range":
			if !errors.Is(err, ErrRangeTooLong) {
				t.Errorf("%d..%d @%d: err %v, want ErrRangeTooLong", c.From, c.To, c.StepMs, err)
			}
		case "ladder":
			if !errors.Is(err, ErrStepNotOnLadder) {
				t.Errorf("%d..%d @%d: err %v, want ErrStepNotOnLadder", c.From, c.To, c.StepMs, err)
			}
		default:
			if err != nil || g != (Grid{Start: c.Start, End: c.End, Step: c.StepMs}) {
				t.Errorf("%d..%d @%d: %+v %v", c.From, c.To, c.StepMs, g, err)
			}
		}
	}
}

// unit:exact-grid (#528 §3.6 step 6): any positive step, start floored to it and end raised to
// it; more than 11 000 steps is ErrRangeTooLong.
func TestExactGrid(t *testing.T) {
	cases := []struct {
		from, to, step int64
		start, end     int64
		tooLong        bool
	}{
		{1767225600123, 1767229200456, 45_000, 1767225600000, 1767229245000, false},
		{1767225600000, 1767229200000, 1_500, 1767225600000, 1767229200000, false},
		{1767225600001, 1767225601000, 1, 1767225600001, 1767225601000, false},
		{1000, 3500, 999, 999, 3996, false},
		{0, 604_800_000, 604_800_000, 0, 604_800_000, false},
		{0, 11_000 * 60_000, 60_000, 0, 11_000 * 60_000, false},
		{0, 11_001 * 60_000, 60_000, 0, 0, true},
		{0, 4 * 86_400_000, 30_000, 0, 0, true}, // 11 520 steps
	}
	for _, c := range cases {
		g, err := ExactGrid(c.from, c.to, c.step)
		if c.tooLong {
			if !errors.Is(err, ErrRangeTooLong) {
				t.Errorf("%d..%d @%d: %+v %v, want ErrRangeTooLong", c.from, c.to, c.step, g, err)
			}
			continue
		}
		if err != nil || g != (Grid{Start: c.start, End: c.end, Step: c.step}) {
			t.Errorf("%d..%d @%d: %+v %v, want %d..%d", c.from, c.to, c.step, g, err, c.start, c.end)
		}
	}
}

// TestOffsetGrid (#578 §3.3): the first tick at or after from and the last at or before to on
// the offset grid; no tick is ErrNoTick.
func TestOffsetGrid(t *testing.T) {
	const m = int64(60_000)
	cases := []struct {
		from, to, step, offset int64
		want                   Grid
		err                    error
	}{
		{0, 10 * m, m, 0, Grid{0, 10 * m, m}, nil},
		{1, 10 * m, m, 0, Grid{m, 10 * m, m}, nil},
		{0, 10*m - 1, m, 17_000, Grid{17_000, 9*m + 17_000, m}, nil},
		{18_000, m + 16_999, m, 17_000, Grid{}, ErrNoTick},
		{17_000, 17_000, m, 17_000, Grid{17_000, 17_000, m}, nil},
		{5, 5, m, 0, Grid{}, ErrNoTick},
		{0, m, 0, 0, Grid{}, ErrRangeTooLong},
	}
	for _, c := range cases {
		g, err := OffsetGrid(c.from, c.to, c.step, c.offset)
		if g != c.want || !errors.Is(err, c.err) {
			t.Errorf("OffsetGrid(%d, %d, %d, %d) = %+v, %v; want %+v, %v", c.from, c.to, c.step, c.offset, g, err, c.want, c.err)
		}
	}
}

// TestRangeTooLongNamesStep: the refusal says which step the range is too long for: the one asked for, and
// 1 d where the server chose it.
func TestRangeTooLongNamesStep(t *testing.T) {
	const year = 365 * 86_400_000
	of := func(_ Grid, err error) error { return err }
	for want, err := range map[string]error{
		"the range needs more than 11000 steps of 1 min": of(PromGridStep(0, year, 60_000)),
		"the range needs more than 11000 steps of 15 s":  of(PromGridStep(0, year, 15_000)),
		"the range needs more than 11000 steps of 12 h":  of(PromGridStep(0, 40*year, 43_200_000)),
		"the range needs more than 11000 steps of 1 d":   of(PromGrid(0, 40*year, 1)),
		"the range needs more than 11000 steps of 90 s":  of(ExactGrid(0, 10*year, 90_000)),
		"the range needs more than 11000 steps of 1 s":   of(LogGrid(0, 20_000_000, 100_000)),
	} {
		if !errors.Is(err, ErrRangeTooLong) || err.Error() != want {
			t.Errorf("%v, want %q", err, want)
		}
	}
}
