package prom

import (
	"encoding/json"
	"math"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/pulsusdb"
)

// topCases is shared with client/src/explore/cut.test.ts: the browser cuts what it holds as the server would have.
const topCases = "../../../../wire/fixtures/top/cases.json"

// topCase is a few series, label i by their place, each point as strconv writes it or null for none, and the places of those
// that are kept.
type topCase struct {
	By     RankBy      `json:"by"`
	K      int         `json:"k"`
	Series [][]*string `json:"series"`
	Kept   []int       `json:"kept"`
}

func (c topCase) cut(t *testing.T) []int {
	t.Helper()
	var ss []*pulsusdb.Series
	for i, points := range c.Series {
		s := &pulsusdb.Series{Key: uint64(i), Values: make([]float64, len(points)), Present: make([]bool, len(points)), //nolint:gosec // a small number
			Labels: []pulsusdb.Label{{Name: "i", Value: strconv.Itoa(i)}}}
		for j, p := range points {
			if p == nil {
				continue
			}
			v, err := strconv.ParseFloat(*p, 64)
			if err != nil {
				t.Fatal(err)
			}
			s.Values[j], s.Present[j] = v, true
		}
		ss = append(ss, s)
	}
	out, _, err := SelectTop(&seriesStream{ss: ss}, Top{K: c.K, By: c.By})
	if err != nil {
		t.Fatal(err)
	}
	kept := []int{}
	for _, s := range out.(*seriesStream).ss { //nolint:forcetypeassert // it makes no other
		kept = append(kept, int(s.Key)) //nolint:gosec // a small number
	}
	return kept
}

// unit:top-cases (T07-043): the cases in the repository. TOP_CASES=write makes them anew, after a change of what a statistic is.
func TestTopCases(t *testing.T) {
	if os.Getenv("TOP_CASES") == "write" {
		b, err := json.Marshal(madeTopCases(t))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(topCases, append(b, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	b, err := os.ReadFile(topCases)
	if err != nil {
		t.Fatal(err)
	}
	var cases []topCase
	if err := json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) < 300 {
		t.Fatalf("%d cases", len(cases))
	}
	for i, c := range cases {
		if got := c.cut(t); !slices.Equal(got, c.Kept) {
			t.Errorf("case %d: %v, want %v", i, got, c.Kept)
		}
	}
}

func madeTopCases(t *testing.T) []topCase {
	t.Helper()
	r := rand.New(rand.NewPCG(7, 43)) //nolint:gosec // made once, and the same again
	odd := []float64{math.NaN(), math.Inf(1), math.Inf(-1), math.Copysign(0, -1), 0, 1e300, -1e300, 1.7e308, 5e-324, 1e16, 1}
	var out []topCase
	for i := range 400 {
		n, points := 2+r.IntN(9), 1+r.IntN(8)
		c := topCase{By: []RankBy{RankMean, RankMax, RankP95, RankLast}[i%4], K: 1 + r.IntN(n)}
		for range n {
			s := make([]*string, points)
			for j := range s {
				var v float64
				switch k := r.IntN(10); {
				case k == 0:
					continue
				case k < 3:
					v = odd[r.IntN(len(odd))]
				case k < 6:
					v = float64(r.IntN(4)) // ties
				default:
					v = (r.Float64() - 0.5) * 1000
				}
				x := strconv.FormatFloat(v, 'g', -1, 64)
				s[j] = &x
			}
			if !slices.ContainsFunc(s, func(p *string) bool { return p != nil }) {
				x := "1"
				s[0] = &x
			}
			c.Series = append(c.Series, s)
		}
		c.Kept = c.cut(t)
		out = append(out, c)
	}
	return out
}
