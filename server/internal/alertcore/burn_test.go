package alertcore

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"os"
	"testing"
)

// The burn corpora (#684 §5, T16-041): wire/fixtures/alert-burn/cases.json holds hand-made cases
// with their exact scores; random.json is written by TestBurnRandomCorpus -update. The TS twin
// (client/src/alerts/core/burn.test.ts) runs both and must give the same doubles.
const (
	burnCasesFile  = "../../../wire/fixtures/alert-burn/cases.json"
	burnRandomFile = "../../../wire/fixtures/alert-burn/random.json"
	burnSeed       = 684
	burnCases      = 200
	burnTicks      = 300
)

type burnWindowJSON struct {
	LongTicks  int64 `json:"longTicks"`
	ShortTicks int64 `json:"shortTicks"`
	FactorQ    int64 `json:"factorQ"`
}

type burnCaseJSON struct {
	Name    string           `json:"name"`
	About   string           `json:"about,omitempty"`
	BudgetQ int64            `json:"budgetQ"`
	Windows []burnWindowJSON `json:"windows"`
	Values  []rxNumber       `json:"values"`
	Scores  []rxNumber       `json:"scores"`
}

type burnDocJSON struct {
	Version int            `json:"version"`
	About   string         `json:"about"`
	Seed    int            `json:"seed,omitempty"`
	Cases   []burnCaseJSON `json:"cases"`
}

// UnmarshalJSON reads a corpus number: a JSON number, or "NaN", "+Inf" and "-Inf".
func (n *rxNumber) UnmarshalJSON(b []byte) error {
	switch string(b) {
	case `"NaN"`:
		*n = rxNumber(math.NaN())
	case `"+Inf"`:
		*n = rxNumber(math.Inf(1))
	case `"-Inf"`:
		*n = rxNumber(math.Inf(-1))
	default:
		var f float64
		if err := json.Unmarshal(b, &f); err != nil {
			return err
		}
		*n = rxNumber(f)
	}
	return nil
}

func (c burnCaseJSON) condition() Condition {
	out := Condition{Type: CondSloBurn, BudgetQ: c.BudgetQ}
	for _, w := range c.Windows {
		out.Windows = append(out.Windows, BurnWindow(w))
	}
	return out
}

func floats(xs []rxNumber) []float64 {
	out := make([]float64, len(xs))
	for i, x := range xs {
		out[i] = float64(x)
	}
	return out
}

// sameDouble is bit equality, NaN equal to NaN.
func sameDouble(a, b float64) bool {
	return math.Float64bits(a) == math.Float64bits(b) || (math.IsNaN(a) && math.IsNaN(b))
}

func readBurnDoc(t *testing.T, file string) burnDocJSON {
	t.Helper()
	raw, err := os.ReadFile(file) //nolint:gosec // the committed corpus
	if err != nil {
		t.Fatal(err)
	}
	var d burnDocJSON
	if err := json.Unmarshal(raw, &d); err != nil {
		t.Fatal(err)
	}
	return d
}

// checkScores runs BurnScores on a case and compares every tick's score bit for bit.
func checkScores(t *testing.T, c burnCaseJSON) {
	t.Helper()
	values := floats(c.Values)
	out := make([]float64, len(values))
	BurnScores(values, c.condition(), out)
	for i, want := range floats(c.Scores) {
		if !sameDouble(out[i], want) {
			t.Errorf("%s: tick %d score %v, want %v", c.Name, i, out[i], want)
		}
	}
}

// TestBurnCorpus is `burn corpus` (T16-041): every hand-made case's exact scores; a score above 1
// is a hold.
func TestBurnCorpus(t *testing.T) {
	d := readBurnDoc(t, burnCasesFile)
	if len(d.Cases) < 8 {
		t.Fatalf("%d cases, want the eight of the plan", len(d.Cases))
	}
	for _, c := range d.Cases {
		checkScores(t, c)
	}
	// (a): holds exactly at t4–t6.
	ep := d.Cases[0]
	out := make([]float64, len(ep.Values))
	BurnScores(floats(ep.Values), ep.condition(), out)
	for i, s := range out {
		if hold := s > 1; hold != (i >= 4 && i <= 6) {
			t.Errorf("episode: tick %d score %v, hold %v", i, s, hold)
		}
	}
}

// boundaryValues are `prefix` seeded ratios, then five ticks at q 6 000 000 (a burn of exactly 6
// on a 0.1 % budget); bump adds one unit (10⁻⁹) to the last.
func boundaryValues(prefix int, bump bool) []float64 {
	rng := rand.New(rand.NewPCG(684, uint64(prefix))) //nolint:gosec // a seeded test corpus, not a secret
	out := make([]float64, 0, prefix+5)
	for range prefix {
		out = append(out, rng.Float64())
	}
	for i := range 5 {
		v := 0.006
		if bump && i == 4 {
			v = 0.006000001
		}
		out = append(out, v)
	}
	return out
}

// TestBurnBoundary is `burn boundary`: a burn equal to its factor does not hold (score ≤ 1); one
// more unit holds (score > 1); the same after any prefix.
func TestBurnBoundary(t *testing.T) {
	c := Condition{Type: CondSloBurn, BudgetQ: 100_000, Windows: []BurnWindow{{LongTicks: 5, ShortTicks: 2, FactorQ: 6000}}}
	for _, prefix := range []int{0, 997, 9999} {
		for _, bump := range []bool{false, true} {
			v := boundaryValues(prefix, bump)
			out := make([]float64, len(v))
			BurnScores(v, c, out)
			s := out[len(out)-1]
			if bump && !(s > 1) {
				t.Errorf("prefix %d, +1 unit: score %v, want > 1", prefix, s)
			}
			if !bump && !(s <= 1) {
				t.Errorf("prefix %d, tie: score %v, want ≤ 1", prefix, s)
			}
			if !holds(c, Result{Kind: ResultValue, Value: s}) != !bump {
				t.Errorf("prefix %d, bump %v: holds disagrees with the score %v", prefix, bump, s)
			}
		}
	}
}

// genBurnCase is one random case: 1–4 pairs, ratios around the pairs' thresholds with runs, gaps,
// infinities and values outside [0, 1].
func genBurnCase(rng *rand.Rand, i int) burnCaseJSON {
	bq := pick(rng, int64(100_000), 10_000, 1_000_000, 100, 5_000_000)
	c := burnCaseJSON{Name: fmt.Sprintf("random-%03d", i), BudgetQ: bq}
	for range 1 + rng.IntN(4) {
		long := 2 + rng.Int64N(burnTicks-1)
		short := 1 + rng.Int64N(long-1)
		maxFq := min(int64(1_000_000), (100_000_000_000-1)/bq)
		fq := 1 + rng.Int64N(maxFq)
		if rng.IntN(3) == 0 {
			fq = pick(rng, int64(14_400), 6_000, 3_000, 1_000)
		}
		c.Windows = append(c.Windows, burnWindowJSON{LongTicks: long, ShortTicks: short, FactorQ: fq})
	}
	// The ratio a factor of fq burns: fq/1000 × bq × 10⁻⁸.
	scale := float64(c.Windows[0].FactorQ) / 1000 * float64(bq) * 1e-8
	v := 0.0
	for range burnTicks {
		if rng.IntN(6) == 0 {
			switch rng.IntN(10) {
			case 0:
				v = math.NaN()
			case 1:
				v = pick(rng, math.Inf(1), math.Inf(-1))
			case 2:
				v = pick(rng, 1.5, -0.3, 1.0, 0.0)
			default:
				v = math.Round(rng.Float64()*2.5*scale*1e9) / 1e9
			}
		}
		c.Values = append(c.Values, rxNumber(v))
	}
	values := floats(c.Values)
	out := make([]float64, len(values))
	BurnScores(values, c.condition(), out)
	for _, s := range out {
		c.Scores = append(c.Scores, rxNumber(s))
	}
	return c
}

func genBurnRandom() ([]byte, error) {
	rng := rand.New(rand.NewPCG(burnSeed, burnSeed)) //nolint:gosec // a seeded test corpus, not a secret
	d := burnDocJSON{Version: 1, Seed: burnSeed,
		About: "T16-041 random burn corpus (#684 §5, prop:alert-burn-twin): written by the Go core (go test -run TestBurnRandomCorpus -update); the TS twin must give the same scores"}
	for i := range burnCases {
		d.Cases = append(d.Cases, genBurnCase(rng, i))
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetIndent("", " ")
	if err := enc.Encode(d); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// TestBurnRandomCorpus is `burn random corpus` (prop:alert-burn-twin): the committed file equals
// the generator; -update rewrites it.
func TestBurnRandomCorpus(t *testing.T) {
	want, err := genBurnRandom()
	if err != nil {
		t.Fatal(err)
	}
	if *updateRandom {
		if err := os.WriteFile(burnRandomFile, want, 0o644); err != nil { //nolint:gosec // a committed fixture
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(burnRandomFile)
	if err != nil {
		t.Fatalf("no random burn corpus: %v (go test -run TestBurnRandomCorpus -update)", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("wire/fixtures/alert-burn/random.json differs from the generator (go test -run TestBurnRandomCorpus -update)")
	}
	d := readBurnDoc(t, burnRandomFile)
	if len(d.Cases) != burnCases {
		t.Fatalf("%d cases, want %d", len(d.Cases), burnCases)
	}
	for _, c := range d.Cases {
		checkScores(t, c)
	}
}
