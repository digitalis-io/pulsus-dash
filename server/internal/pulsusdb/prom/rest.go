package prom

import (
	"math"

	"github.com/digitalis-io/pulsus-dash/server/internal/keyhash"
	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// Rest is what an answer says of the series that it doesn't give (T07-044).
type Rest string

// The kinds of Rest: nothing; the sum of those left out at each step, as one more series; the highest, the average and the
// lowest of all of them at each step, in place of any.
const (
	RestNone  Rest = ""
	RestSum   Rest = "sum"
	RestRange Rest = "range"
)

// ValidRest reports whether r is one that a request can ask for.
func ValidRest(r Rest) bool { return r == RestSum || r == RestRange }

// RangeLabel names the three series of a RestRange, in the order that they are given.
const RangeLabel = "range"

// Sides are the values of RangeLabel, in their order.
var Sides = [3]string{"highest", "average", "lowest"}

// steps adds series up at each step. A step without a value isn't there; a NaN counts for nothing beside a number.
type steps struct {
	ts             []int64
	sum, high, low []float64
	n              []int
	// there: a series had a sample, whatever it was.
	there []bool
}

func (a *steps) add(s *pulsusdb.Series) {
	if a.ts == nil {
		k := len(s.Timestamps)
		a.ts, a.sum, a.high, a.low = s.Timestamps, make([]float64, k), make([]float64, k), make([]float64, k)
		a.n, a.there = make([]int, k), make([]bool, k)
	}
	for i, v := range s.Values {
		if !s.Present[i] {
			continue
		}
		a.there[i] = true
		if math.IsNaN(v) {
			continue
		}
		if a.n[i] == 0 {
			a.high[i], a.low[i] = v, v
		} else {
			a.high[i], a.low[i] = max(a.high[i], v), min(a.low[i], v)
		}
		a.sum[i] += v
		a.n[i]++
	}
}

func (a *steps) series(ls []pulsusdb.Label, at func(i int) float64) *pulsusdb.Series {
	s := &pulsusdb.Series{Key: keyhash.Labels(ls), Labels: ls, Timestamps: a.ts, Values: make([]float64, len(a.ts)), Present: a.there}
	for i := range s.Values {
		if s.Values[i] = math.NaN(); a.n[i] > 0 {
			s.Values[i] = at(i)
		}
	}
	return s
}

// total is the sum at each step; nil when nothing was added.
func (a *steps) total() *pulsusdb.Series {
	if a.ts == nil {
		return nil
	}
	return a.series(nil, func(i int) float64 { return a.sum[i] })
}

// sides are the three series of a RestRange; none when nothing was added.
func (a *steps) sides() []*pulsusdb.Series {
	if a.ts == nil {
		return nil
	}
	side := func(k int, at func(i int) float64) *pulsusdb.Series {
		return a.series([]pulsusdb.Label{{Name: RangeLabel, Value: Sides[k]}}, at)
	}
	return []*pulsusdb.Series{
		side(0, func(i int) float64 { return a.high[i] }),
		// Of two sides of an overflow or of both infinities there is no average.
		side(1, func(i int) float64 { return a.sum[i] / float64(a.n[i]) }),
		side(2, func(i int) float64 { return a.low[i] }),
	}
}

// SelectRange reads s to its end and gives the highest, the average and the lowest of all its series at each step, with s's
// completeness; n is the series with a sample in the range. It holds none of them.
func SelectRange(s Stream) (out Stream, n int, err error) {
	var all steps
	n, err = each(s, func(ser *pulsusdb.Series) { all.add(ser) })
	if err != nil {
		return nil, n, err
	}
	return &seriesStream{ss: all.sides(), comp: s.Completeness()}, n, nil
}

// SidesOf picks the three series and the count out of the answer to RangeAtSource, whatever their order; n is the most series that
// a step had.
func SidesOf(s Stream) (out Stream, n int, err error) {
	var sides [3]*pulsusdb.Series
	if _, err = each(s, func(ser *pulsusdb.Series) {
		for _, l := range ser.Labels {
			if l.Name != RangeLabel {
				continue
			}
			for k, name := range Sides {
				if l.Value == name {
					sides[k] = ser
				}
			}
			if l.Value == sideCount {
				for i, v := range ser.Values {
					if ser.Present[i] && v > float64(n) {
						n = int(v)
					}
				}
			}
		}
	}); err != nil {
		return nil, n, err
	}
	var ss []*pulsusdb.Series
	for _, x := range sides {
		if x != nil {
			ss = append(ss, x)
		}
	}
	return &seriesStream{ss: ss, comp: s.Completeness()}, n, nil
}

const sideCount = "count"

// RangeAtSource is p with the source working out the highest, the average and the lowest of all its series at each step, and how
// many there are; false when that text would be too long to send. A moment without a number doesn't count: the comparison leaves
// it out.
func (p Planned) RangeAtSource() (Planned, bool) {
	own := "((" + p.Query + "\n) <= +Inf)"
	suffix := "\n) <= +Inf), \"" + RangeLabel + "\", \"" + Sides[0] + "\", \"\", \"\")"
	for _, x := range [3][2]string{{"avg", Sides[1]}, {"min", Sides[2]}, {"count", sideCount}} {
		suffix += " or label_replace(" + x[0] + own + ", \"" + RangeLabel + "\", \"" + x[1] + "\", \"\", \"\")"
	}
	return p.around("label_replace(max((", suffix)
}
