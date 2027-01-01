package alertcore

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// updateRandom rewrites the random corpus from the generator (go test -run TestRandomCorpus -update).
var updateRandom = flag.Bool("update", false, "rewrite wire/fixtures/alert-core-random/cases.json")

// The random corpus (#578 §5): randomCases cases of randomTicks ticks from seed randomSeed, with the
// transitions Go's Step writes. The TS twin runs every case and must write the same records.
const (
	randomFile  = "../../../wire/fixtures/alert-core-random/cases.json"
	randomSeed  = 578
	randomCases = 200
	randomTicks = 120
	randomStart = int64(1_767_225_600_000) // 2026-01-01T00:00:00Z
)

// rxNumber writes a float as the corpus does: NaN and the infinities as strings.
type rxNumber float64

func (n rxNumber) MarshalJSON() ([]byte, error) {
	f := float64(n)
	switch {
	case math.IsNaN(f):
		return []byte(`"NaN"`), nil
	case math.IsInf(f, 1):
		return []byte(`"+Inf"`), nil
	case math.IsInf(f, -1):
		return []byte(`"-Inf"`), nil
	}
	return json.Marshal(f)
}

type rxCondition struct {
	Type   string    `json:"type"`
	Op     *string   `json:"op,omitempty"`
	Value  *rxNumber `json:"value,omitempty"`
	Low    *rxNumber `json:"low,omitempty"`
	High   *rxNumber `json:"high,omitempty"`
	By     *rxNumber `json:"by,omitempty"`
	ByMode *string   `json:"byMode,omitempty"`
	Over   *string   `json:"over,omitempty"`
}

type rxRule struct {
	Kind          string      `json:"kind"`
	Condition     rxCondition `json:"condition"`
	Interval      string      `json:"interval"`
	For           string      `json:"for"`
	KeepFiringFor *string     `json:"keepFiringFor,omitempty"`
	Severity      string      `json:"severity"`
	NoData        *string     `json:"noData,omitempty"`
	Error         *string     `json:"error,omitempty"`
	Damping       *bool       `json:"damping,omitempty"`
}

type rxResult struct {
	Kind  string    `json:"kind"`
	Value *rxNumber `json:"value,omitempty"`
	Past  *rxNumber `json:"past,omitempty"`
}

type rxTick struct {
	T           string   `json:"t"`
	Result      rxResult `json:"result"`
	Silenced    bool     `json:"silenced,omitempty"`
	Maintenance bool     `json:"maintenance,omitempty"`
	Health      Health   `json:"health"`
}

type rxTransition struct {
	T       string `json:"t"`
	From    State  `json:"from"`
	To      State  `json:"to"`
	Flags   Flags  `json:"flags"`
	Data    string `json:"data"`
	History bool   `json:"history"`
	Outbox  bool   `json:"outbox"`
	Unseen  State  `json:"unseen,omitempty"`
}

type rxCase struct {
	Version int            `json:"version"`
	Name    string         `json:"name"`
	About   string         `json:"about"`
	Rule    rxRule         `json:"rule"`
	Counts  bool           `json:"counts,omitempty"`
	Initial *struct{}      `json:"initial"`
	Ticks   []rxTick       `json:"ticks"`
	Expect  []rxTransition `json:"expect"`
}

func rxTime(ms int64) string { return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05Z") }

func pick[T any](rng *rand.Rand, xs ...T) T { return xs[rng.IntN(len(xs))] }

func numPtr(f float64) *rxNumber { n := rxNumber(f); return &n }

// genRule is one rule over every kind, condition, policy and timing the core evaluates.
func genRule(rng *rand.Rand) rxRule {
	r := rxRule{Interval: pick(rng, "30s", "1m", "1m", "2m"), For: pick(rng, "0", "0", "1m", "2m", "5m"),
		Severity: pick(rng, "SEV1", "SEV2", "SEV3", "SEV4")}
	if rng.IntN(5) == 0 {
		r.Kind = "absence"
		r.Condition = rxCondition{Type: "noData", Over: ptr(pick(rng, "1m", "3m", "5m", "10m"))}
	} else {
		r.Kind = "threshold"
		switch rng.IntN(3) {
		case 0:
			r.Condition = rxCondition{Type: "threshold", Op: ptr(pick(rng, "above", "below")), Value: numPtr(float64(rng.IntN(11)))}
		case 1:
			lo := float64(rng.IntN(6))
			r.Condition = rxCondition{Type: "range", Op: ptr(pick(rng, "inside", "outside")), Low: numPtr(lo),
				High: numPtr(lo + float64(rng.IntN(6)))}
		default:
			mode := pick(rng, "absolute", "percent")
			by := float64(rng.IntN(11) - 5)
			if mode == "percent" {
				by = float64(rng.IntN(16)*10 - 50)
			}
			r.Condition = rxCondition{Type: "change", Op: ptr(pick(rng, "increase", "decrease")), By: numPtr(by), ByMode: &mode,
				Over: ptr(pick(rng, "1m", "2m", "5m", "1h"))}
		}
	}
	if rng.IntN(2) == 0 {
		r.KeepFiringFor = ptr(pick(rng, "0", "1m", "3m"))
	}
	if rng.IntN(4) != 0 {
		r.NoData = ptr(pick(rng, "alert", "alert", "ignore"))
	}
	if rng.IntN(4) != 0 {
		r.Error = ptr(pick(rng, "alert", "ignore", "keepLast", "ok"))
	}
	if rng.IntN(3) != 0 {
		r.Damping = ptr(rng.IntN(2) == 0)
	}
	return r
}

// randomValue is a sample: runs of integers 0–10, now and then NaN or an infinity.
func randomValue(rng *rand.Rand, prev float64) float64 {
	switch n := rng.IntN(100); {
	case n < 3:
		return math.NaN()
	case n < 4:
		return math.Inf(pick(rng, 1, -1))
	case n < 60 && !math.IsNaN(prev) && !math.IsInf(prev, 0):
		return prev
	}
	return float64(rng.IntN(11))
}

// randomCorpus generates the corpus, running Go's Step for the expected records and health.
func randomCorpus(t *testing.T) []byte {
	t.Helper()
	rng := rand.New(rand.NewPCG(randomSeed, 0)) //nolint:gosec // seeded, reproducible test corpus
	var b bytes.Buffer
	b.WriteString("{\n\"version\": 1,\n\"about\": \"Random cases written by server/internal/alertcore TestRandomCorpus (-update); seed 578, 200 cases of 120 ticks\",\n\"seed\": 578,\n\"cases\": [\n")
	for i := range randomCases {
		c := rxCase{Version: 1, Name: fmt.Sprintf("random-%03d", i), About: fmt.Sprintf("random case %d of seed %d", i, randomSeed),
			Rule: genRule(rng), Ticks: []rxTick{}, Expect: []rxTransition{}}
		raw, err := json.Marshal(c.Rule)
		if err != nil {
			t.Fatal(err)
		}
		rule := mustRule(t, raw)
		c.Counts = i%3 == 0 && rule.Kind == KindThreshold
		rule.Counts = c.Counts
		step := rule.IntervalMs
		tms := randomStart + int64(rng.IntN(60))*1000
		prev := float64(rng.IntN(11))
		st := NewInstance()
		missing := 0 // the ticks without data to come
		for range randomTicks {
			if rng.IntN(10) == 0 {
				tms += step * int64(1+rng.IntN(3)) // a gap of skipped ticks
			}
			tk := rxTick{T: rxTime(tms)}
			in := TickInput{T: tms}
			if missing == 0 && rng.IntN(40) == 0 {
				missing = pick(rng, 2, 3, 4, 8, 20, 70)
			}
			switch n := rng.IntN(100); {
			case missing > 0:
				missing--
				tk.Result, in.Result = rxResult{Kind: "noSeries"}, Result{Kind: ResultNoSeries}
			case n < 78:
				prev = randomValue(rng, prev)
				tk.Result = rxResult{Kind: "value", Value: numPtr(prev)}
				in.Result = Result{Kind: ResultValue, Value: prev}
				if rule.Cond.Type == CondChange && rng.IntN(10) != 0 {
					p := float64(rng.IntN(11))
					switch rng.IntN(20) {
					case 0:
						p = math.NaN()
					case 1:
						p = 0
					}
					tk.Result.Past = numPtr(p)
					in.Result.Past = &p
				}
			case n < 90:
				tk.Result, in.Result = rxResult{Kind: "noSeries"}, Result{Kind: ResultNoSeries}
			case n < 97:
				tk.Result, in.Result = rxResult{Kind: "error"}, Result{Kind: ResultError}
			default:
				tk.Result, in.Result = rxResult{Kind: "paused"}, Result{Kind: ResultPaused}
			}
			tk.Silenced, tk.Maintenance = rng.IntN(20) == 0, rng.IntN(20) == 0
			in.Silenced, in.Maintenance = tk.Silenced, tk.Maintenance
			var recs []Transition
			st, recs = Step(st, in, rule)
			tk.Health = InstanceHealth(st, rule)
			c.Ticks = append(c.Ticks, tk)
			for _, r := range recs {
				c.Expect = append(c.Expect, rxTransition{T: rxTime(r.T), From: r.From, To: r.To, Flags: r.Flags, Data: string(r.Data),
					History: r.History, Outbox: r.Outbox, Unseen: r.Unseen})
			}
			tms += step
		}
		line, err := json.Marshal(c)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(line)
		if i < randomCases-1 {
			b.WriteString(",")
		}
		b.WriteString("\n")
	}
	b.WriteString("]\n}\n")
	return b.Bytes()
}

// mustRule maps a generated rule as decodeCase does.
func mustRule(t *testing.T, raw []byte) CoreRule {
	t.Helper()
	c, err := decodeCase("x.json", []byte(`{"version":1,"name":"x","about":"x","rule":`+string(raw)+
		`,"initial":null,"ticks":[{"t":"2026-01-01T00:00:00Z","result":{"kind":"noSeries"}}],"expect":[]}`))
	if err != nil {
		t.Fatalf("generated rule %s: %v", raw, err)
	}
	return c.rule
}

// randomCorpusFile is wire/fixtures/alert-core-random/cases.json: the header and each case's raw
// bytes.
type randomCorpusFile struct {
	Version int               `json:"version"`
	About   string            `json:"about"`
	Seed    int               `json:"seed"`
	Cases   []json.RawMessage `json:"cases"`
}

// TestRandomCorpus is the random corpus (#578 §5, T16-001): Go regenerates it byte for byte from
// seed 578, and every case decodes and runs to its expect and health.
func TestRandomCorpus(t *testing.T) {
	gen := randomCorpus(t)
	if *updateRandom {
		if err := os.MkdirAll(filepath.Dir(randomFile), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(randomFile, gen, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(randomFile)
	if err != nil {
		t.Fatalf("the random corpus: %v (go test ./internal/alertcore -run TestRandomCorpus -update)", err)
	}
	if !bytes.Equal(raw, gen) {
		t.Fatal("cases.json differs from the generator's output (go test ./internal/alertcore -run TestRandomCorpus -update)")
	}
	var f randomCorpusFile
	if err := strictDecode(raw, &f); err != nil {
		t.Fatal(err)
	}
	if f.Version != 1 || f.Seed != randomSeed || len(f.Cases) != randomCases {
		t.Fatalf("header: version %d, seed %d, %d cases", f.Version, f.Seed, len(f.Cases))
	}
	for _, rc := range f.Cases {
		var n struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(rc, &n)
		c, err := decodeCase(n.Name+".json", rc)
		if err != nil {
			t.Fatalf("%s: %v", n.Name, err)
		}
		if len(c.ticks) != randomTicks {
			t.Errorf("%s: %d ticks", n.Name, len(c.ticks))
		}
		got, bad := runCase(c)
		if !slices.Equal(got, c.expect) {
			t.Errorf("%s: transitions:%s\nwant:%s", n.Name, fmtTransitions(got), fmtTransitions(c.expect))
		}
		for _, b := range bad {
			t.Errorf("%s: %s", n.Name, b)
		}
	}
}
