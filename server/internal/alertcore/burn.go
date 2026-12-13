package alertcore

import "math"

// Burn window arithmetic (T16-041, #684 §3.2): integers that both cores compute exactly.
const (
	ratioScale = 1_000_000_000 // a ratio in units of 10⁻⁹
	// scoreFloor is the least score of a tick that holds: just above 1, so a hold never reads as
	// a tie however the display division rounds.
	scoreFloor = 1 + 0x1p-52
)

// BurnScores writes the burn score of every tick of one series into out (len(out) ≥
// len(values)), the TS twin's burnScores (T16-041). A tick whose value is NaN or ±Inf has no data
// and scores NaN; it adds nothing to later windows. Every other value is clamped to [0, 1] and
// read in units of 10⁻⁹. A window of w ticks ending at i holds the finite samples of
// [i − w + 1, i] (clipped at 0), summed exactly from prefix sums, so its burn does not depend on
// where the series starts. A pair burns over its factor when sum × 100 > factorQ × budgetQ × count
// in both its windows; the tick holds when some pair does. The score is the greatest pair's
// min(long burn, short burn) ÷ factor, raised just above 1 when the tick holds and capped at 1
// when it does not, so score > 1 is exactly the hold. Pure; it allocates the prefix sums.
func BurnScores(values []float64, c Condition, out []float64) {
	n := len(values)
	sums := make([]int64, n+1)
	counts := make([]int64, n+1)
	for k, x := range values {
		sums[k+1], counts[k+1] = sums[k], counts[k]
		if finite(x) {
			sums[k+1] += int64(math.Round(min(max(x, 0), 1) * ratioScale))
			counts[k+1]++
		}
	}
	bq := c.BudgetQ
	for i, x := range values {
		if !finite(x) {
			out[i] = math.NaN()
			continue
		}
		hold := false
		best := math.Inf(-1)
		for _, w := range c.Windows {
			sl, cl := window(sums, counts, i, w.LongTicks)
			ss, cs := window(sums, counts, i, w.ShortTicks)
			bound := w.FactorQ * bq
			if cl > 0 && cs > 0 && sl*100 > bound*cl && ss*100 > bound*cs {
				hold = true
			}
			bl := float64(sl) / float64(cl*bq*10)
			bs := float64(ss) / float64(cs*bq*10)
			m := bl
			if bs < m {
				m = bs
			}
			if s := m * 1000 / float64(w.FactorQ); s > best {
				best = s
			}
		}
		switch {
		case hold && best > scoreFloor:
			out[i] = best
		case hold:
			out[i] = scoreFloor
		case best < 1:
			out[i] = best
		default:
			out[i] = 1
		}
	}
}

// window is the exact sum and count of the w ticks ending at i, clipped at the series' start.
func window(sums, counts []int64, i int, w int64) (sum, count int64) {
	j := max(0, int64(i)+1-w)
	return sums[i+1] - sums[j], counts[i+1] - counts[j]
}

func finite(x float64) bool { return !math.IsNaN(x) && !math.IsInf(x, 0) }
