package pulsusdb

import (
	"errors"
	"fmt"
	"slices"
)

// Grid is the aligned request grid, in ms: Start, Start+Step, …, End.
type Grid struct{ Start, End, Step int64 }

// PromLadder is the PromQL step ladder in ms (#303): T07's NICE ladder from the 15 s scrape
// interval up to 1 d, so a step is never below the scrape interval.
var PromLadder = []int64{15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 720e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3,
	21600e3, 43200e3, 86400e3}

// Ladder is the log routes' step ladder in ms (#62's step rule, kept by #303 for LogGrid).
var Ladder = []int64{1e3, 5e3, 10e3, 15e3, 30e3, 60e3, 300e3, 900e3, 3600e3, 21600e3, 86400e3}

// maxSteps bounds the number of steps of a grid.
const maxSteps = 11000

// ErrRangeTooLong is a range of more than 11000 steps; what the grids return names the step too.
var ErrRangeTooLong = errors.New("the range needs more than 11000 steps")

// tooLong is ErrRangeTooLong at a step of stepMs, in the largest unit that it is whole in.
func tooLong(stepMs int64) error {
	n, unit := stepMs, "ms"
	for _, u := range []struct {
		ms   int64
		name string
	}{{86400e3, "d"}, {3600e3, "h"}, {60e3, "min"}, {1e3, "s"}} {
		if stepMs%u.ms == 0 {
			n, unit = stepMs/u.ms, u.name
			break
		}
	}
	return fmt.Errorf("%w of %d %s", ErrRangeTooLong, n, unit)
}

// PromGrid returns the PromQL grid of a chart widthPx wide over [fromMs, toMs] (#303): about one
// point per CSS pixel. The step is the PromLadder entry nearest to (toMs − fromMs) / widthPx,
// the larger of two neighbours from their midpoint up (2 × span ≥ (lo + hi) × width), so a chart
// gets 0.7 to 1.75 points per pixel; it is at least 15 s and is raised to the next entry while
// the grid would have more than 11 000 steps. Start is fromMs floored to the step and end is
// toMs raised to it (alignment as T07-003). Integer arithmetic only.
func PromGrid(fromMs, toMs int64, widthPx int) (Grid, error) {
	span := max(toMs-fromMs, 0)
	w := int64(max(widthPx, 1))
	i := 0
	for i+1 < len(PromLadder) && 2*span >= (PromLadder[i]+PromLadder[i+1])*w {
		i++
	}
	for ; ; i++ {
		g := align(fromMs, toMs, PromLadder[i])
		if (g.End-g.Start)/g.Step <= maxSteps {
			return g, nil
		}
		if i+1 == len(PromLadder) {
			return Grid{}, tooLong(g.Step)
		}
	}
}

// ErrStepNotOnLadder is returned for a requested step that is not a PromLadder entry (#304 §A.1).
var ErrStepNotOnLadder = errors.New("step_ms must be a step of the ladder")

// PromGridStep is the PromQL grid at a step the client chose (#304 §A.1): stepMs must be a
// PromLadder entry (else ErrStepNotOnLadder); start is fromMs floored to it and end toMs raised to
// it, as PromGrid aligns; more than 11 000 steps is ErrRangeTooLong. The range store asks for
// bucket-aligned runs, so its grids are exactly the points it asked for.
func PromGridStep(fromMs, toMs, stepMs int64) (Grid, error) {
	if !slices.Contains(PromLadder, stepMs) {
		return Grid{}, ErrStepNotOnLadder
	}
	g := align(fromMs, toMs, stepMs)
	if (g.End-g.Start)/g.Step > maxSteps {
		return Grid{}, tooLong(g.Step)
	}
	return g, nil
}

// LogGrid returns the grid of the log routes (#62's rule, unchanged by #303): the step is the
// first Ladder entry with entry × widthPx ≥ toMs − fromMs (else 1 d), start is fromMs floored to
// the step and end is toMs raised to it. Integer arithmetic only.
func LogGrid(fromMs, toMs int64, widthPx int) (Grid, error) {
	return LogGridMin(fromMs, toMs, widthPx, 0)
}

// LogGridMin is LogGrid with a least step (min_step_ms, #888): the first Ladder entry that is wide
// enough and at least minMs, else 1 d. minMs 0 is no minimum.
func LogGridMin(fromMs, toMs int64, widthPx int, minMs int64) (Grid, error) {
	span := max(toMs-fromMs, 0)
	w := int64(max(widthPx, 1))
	step := Ladder[len(Ladder)-1]
	for _, e := range Ladder {
		if e*w >= span && e >= minMs {
			step = e
			break
		}
	}
	g := align(fromMs, toMs, step)
	if (g.End-g.Start)/step > maxSteps {
		return Grid{}, tooLong(g.Step)
	}
	return g, nil
}

// align floors fromMs and raises toMs to step.
func align(fromMs, toMs, step int64) Grid {
	return Grid{Start: floorDiv(fromMs, step) * step, End: -floorDiv(-toMs, step) * step, Step: step}
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if (a%b != 0) && ((a < 0) != (b < 0)) {
		q--
	}
	return q
}

// points is the number of grid points.
func (g Grid) points() int { return int((g.End-g.Start)/g.Step) + 1 }

// ExactGrid is the grid at exactly stepMs, any positive step (#528 §3.6: the rule preview runs on
// the rule's own step grid, not a ladder): start is fromMs floored to the step and end is toMs
// raised to it, as PromGrid aligns; more than 11 000 steps is ErrRangeTooLong. A step below 1 is
// ErrRangeTooLong too (no grid has one).
func ExactGrid(fromMs, toMs, stepMs int64) (Grid, error) {
	if stepMs < 1 {
		return Grid{}, ErrRangeTooLong
	}
	g := align(fromMs, toMs, stepMs)
	if (g.End-g.Start)/g.Step > maxSteps {
		return Grid{}, tooLong(g.Step)
	}
	return g, nil
}

// ErrNoTick is returned for a window that holds no tick of the grid.
var ErrNoTick = errors.New("the window holds no tick of the grid")

// OffsetGrid is the grid of a rule's ticks in [fromMs, toMs] (#578 §3.3): the first tick at or
// after fromMs and the last at or before toMs with t ≡ offsetMs (mod stepMs), the evaluator's
// grid of a rule with that offset (ADR-0073 §6). No such tick is ErrNoTick; a step below 1 is
// ErrRangeTooLong. The caller bounds the number of points.
func OffsetGrid(fromMs, toMs, stepMs, offsetMs int64) (Grid, error) {
	if stepMs < 1 {
		return Grid{}, ErrRangeTooLong
	}
	start := fromMs + mod(offsetMs-fromMs, stepMs)
	end := toMs - mod(toMs-offsetMs, stepMs)
	if start > end {
		return Grid{}, ErrNoTick
	}
	return Grid{Start: start, End: end, Step: stepMs}, nil
}

// mod is a mod b in [0, b) for b > 0.
func mod(a, b int64) int64 {
	return a - floorDiv(a, b)*b
}
