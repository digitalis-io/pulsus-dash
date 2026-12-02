// Command alert-core-ref captures the reference rule states of wire/fixtures/alert-core/parity.json
// (prop:alert-core-prometheus-parity, plan #567 §3.4). It drives the upstream PromQL rules
// library, at the version pinned in server/go.mod, over seeded condition series and prints the
// state after every tick. It is its own module: the server never imports it, and no CI gate
// builds it. Regenerate the fixture with `make alert-core-ref` when the pinned version changes,
// and review the diff.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"strings"
	"time"

	"github.com/prometheus/prometheus/model/labels"
	"github.com/prometheus/prometheus/promql"
	"github.com/prometheus/prometheus/promql/parser"
	"github.com/prometheus/prometheus/rules"
)

const (
	seed    = 567
	nSeries = 24
	nTicks  = 120
	maxRun  = 8
)

var start = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

// timing is one rule timing of the capture: interval, for and keep-firing-for.
type timing struct{ interval, hold, keep string }

var timings = []timing{
	{"1m", "0", "0"}, {"1m", "0", "2m"},
	{"1m", "1m", "0"}, {"1m", "1m", "2m"},
	{"1m", "5m", "0"}, {"1m", "5m", "2m"},
	{"30s", "90s", "45s"},
}

type capture struct {
	Version int       `json:"version"`
	About   string    `json:"about"`
	Start   string    `json:"start"`
	Cases   []refCase `json:"cases"`
}

type refCase struct {
	Name          string `json:"name"`
	Interval      string `json:"interval"`
	For           string `json:"for"`
	KeepFiringFor string `json:"keepFiringFor"`
	Cond          string `json:"cond"`
	Ref           string `json:"ref"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "alert-core-ref:", err)
		os.Exit(1)
	}
}

func run() error {
	rng := rand.New(rand.NewPCG(seed, seed))
	out := capture{
		Version: 1,
		About:   "Per-tick reference rule states, captured once by tools/alert-core-ref; seed 567",
		Start:   start.Format(time.RFC3339),
	}
	for s := range nSeries {
		cond := series(rng)
		for _, tm := range timings {
			ref, err := reference(cond, tm)
			if err != nil {
				return fmt.Errorf("series %d %+v: %w", s, tm, err)
			}
			out.Cases = append(out.Cases, refCase{
				Name:     fmt.Sprintf("s%02d-i%s-for%s-keep%s", s, tm.interval, tm.hold, tm.keep),
				Interval: tm.interval, For: tm.hold, KeepFiringFor: tm.keep,
				Cond: cond, Ref: ref,
			})
		}
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(out)
}

// series is nTicks condition values: alternating runs of uniform length 1–8, starting with 0.
func series(rng *rand.Rand) string {
	var b strings.Builder
	bit := byte('0')
	for b.Len() < nTicks {
		n := 1 + rng.IntN(maxRun)
		for i := 0; i < n && b.Len() < nTicks; i++ {
			b.WriteByte(bit)
		}
		bit ^= '0' ^ '1'
	}
	return b.String()
}

func duration(d string) (time.Duration, error) {
	if d == "0" {
		return 0, nil
	}
	return time.ParseDuration(d)
}

// reference runs one alerting rule over cond and returns its state after each tick: I inactive
// (or no alert), P pending, F firing.
func reference(cond string, tm timing) (string, error) {
	interval, err := duration(tm.interval)
	if err != nil {
		return "", err
	}
	hold, err := duration(tm.hold)
	if err != nil {
		return "", err
	}
	keep, err := duration(tm.keep)
	if err != nil {
		return "", err
	}
	expr, err := parser.NewParser(parser.Options{}).ParseExpr("vector(1)")
	if err != nil {
		return "", err
	}
	rule := rules.NewAlertingRule("parity", expr, hold, keep, labels.EmptyLabels(), labels.EmptyLabels(),
		labels.EmptyLabels(), "", true, slog.New(slog.DiscardHandler))
	ctx := context.Background()
	var ref strings.Builder
	for k := range len(cond) {
		ts := start.Add(time.Duration(k) * interval)
		on := cond[k] == '1'
		query := func(_ context.Context, _ string, t time.Time) (promql.Vector, error) {
			if !on {
				return nil, nil
			}
			return promql.Vector{{Metric: labels.EmptyLabels(), T: t.UnixMilli(), F: 1}}, nil
		}
		if _, err := rule.Eval(ctx, 0, ts, query, nil, 0); err != nil {
			return "", fmt.Errorf("tick %d: %w", k, err)
		}
		state := byte('I')
		rule.ForEachActiveAlert(func(a *rules.Alert) {
			switch a.State {
			case rules.StatePending:
				state = 'P'
			case rules.StateFiring:
				state = 'F'
			}
		})
		ref.WriteByte(state)
	}
	return ref.String(), nil
}
