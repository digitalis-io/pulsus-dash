package alertcore

import (
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
)

// parityCapture is wire/fixtures/alert-core/parity.json (plan #567 §3.4).
type parityCapture struct {
	Version int    `json:"version"`
	About   string `json:"about"`
	Start   string `json:"start"`
	Cases   []struct {
		Name          string `json:"name"`
		Interval      string `json:"interval"`
		For           string `json:"for"`
		KeepFiringFor string `json:"keepFiringFor"`
		Cond          string `json:"cond"`
		Ref           string `json:"ref"`
	} `json:"cases"`
}

var (
	condPattern = regexp.MustCompile(`^[01]{120}$`)
	refPattern  = regexp.MustCompile(`^[IPF]{120}$`)
)

// parityRule is the capture's rule: value > 0.5, with the case's timing.
func parityRule(t *testing.T, interval, hold, keep string) CoreRule {
	t.Helper()
	op, v := "above", 0.5
	r, err := FromSpec(&rulespec.Rule{
		Kind: "threshold", Condition: rulespec.Condition{Type: "threshold", Op: &op, Value: &v},
		Interval: interval, For: hold, KeepFiringFor: &keep, Severity: "SEV1",
	})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// project is the reference's view of a state: pending P, firing F, any other I.
func project(s State) byte {
	switch s {
	case Pending:
		return 'P'
	case Firing:
		return 'F'
	}
	return 'I'
}

// TestReferenceParity holds for and keep-firing-for to the reference capture
// (prop:alert-core-prometheus-parity, Go side; ALR-006).
func TestReferenceParity(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(corpusDir, "parity.json"))
	if err != nil {
		t.Fatal(err)
	}
	var pc parityCapture
	if err := strictDecode(raw, &pc); err != nil {
		t.Fatal(err)
	}
	start, err := fxTime(pc.Start)
	if err != nil || pc.Version != 1 || len(pc.Cases) != 24*7 {
		t.Fatalf("capture header: version %d, %d cases, start %v", pc.Version, len(pc.Cases), err)
	}
	for _, c := range pc.Cases {
		if !condPattern.MatchString(c.Cond) || !refPattern.MatchString(c.Ref) {
			t.Fatalf("%s: cond or ref malformed", c.Name)
		}
		rule := parityRule(t, c.Interval, c.For, c.KeepFiringFor)
		step := rulespec.DurationSeconds(c.Interval) * 1000
		st := NewInstance()
		got := make([]byte, 0, len(c.Cond))
		for k := range len(c.Cond) {
			v := 0.0
			if c.Cond[k] == '1' {
				v = 1
			}
			st, _ = Step(st, TickInput{T: start + int64(k)*step, Result: Result{Kind: ResultValue, Value: v}}, rule)
			got = append(got, project(st.State))
		}
		if string(got) != c.Ref {
			k := 0
			for k < len(got) && got[k] == c.Ref[k] {
				k++
			}
			t.Errorf("%s: first difference at tick %d\ncond %s\nref  %s\ngot  %s", c.Name, k, c.Cond, c.Ref, got)
		}
	}
}

// propTimings are the capture's seven timings (interval, for, keep-firing-for).
var propTimings = [][3]string{
	{"1m", "0", "0"}, {"1m", "0", "2m"}, {"1m", "1m", "0"}, {"1m", "1m", "2m"},
	{"1m", "5m", "0"}, {"1m", "5m", "2m"}, {"30s", "90s", "45s"},
}

// seriesOf is n condition values: alternating runs of uniform length 1–maxRun, starting false.
func seriesOf(rng *rand.Rand, n, maxRun int) []bool {
	out := make([]bool, 0, n)
	on := false
	for len(out) < n {
		r := 1 + rng.IntN(maxRun)
		for i := 0; i < r && len(out) < n; i++ {
			out = append(out, on)
		}
		on = !on
	}
	return out
}

// TestForKeepProperties checks the for, keep-firing-for and Resolved-hold timings on generated
// series (prop:alert-core-prometheus-parity).
func TestForKeepProperties(t *testing.T) {
	rng := rand.New(rand.NewPCG(567, 2)) //nolint:gosec // seeded, reproducible test series
	const start = int64(1_767_225_600_000)
	for s := range 2000 {
		cond := seriesOf(rng, 120, 8)
		for _, tm := range propTimings {
			rule := parityRule(t, tm[0], tm[1], tm[2])
			step := rulespec.DurationSeconds(tm[0]) * 1000
			if err := checkForKeep(cond, rule, start, step); err != nil {
				t.Fatalf("series %d, timing %v: %v", s, tm, err)
			}
		}
	}
}

func checkForKeep(cond []bool, rule CoreRule, start, step int64) error {
	st := NewInstance()
	var activeSince, resolvedSince, falseSince int64 // times the test tracks from the records
	var trail strings.Builder
	records := 0
	for k, on := range cond {
		t := start + int64(k)*step
		v := 0.0
		if on {
			v = 1
		}
		if on {
			falseSince = 0
		} else if falseSince == 0 {
			falseSince = t
		}
		prev := st
		var recs []Transition
		st, recs = Step(st, TickInput{T: t, Result: Result{Kind: ResultValue, Value: v}}, rule)
		trail.WriteByte(project(st.State))
		fail := func(format string, a ...any) error {
			return fmt.Errorf("tick %d: %s (states %s)", k, fmt.Sprintf(format, a...), trail.String())
		}
		if len(recs) > 1 {
			return fail("%d records without damping", len(recs))
		}
		records += len(recs)
		changed := st.State != prev.State
		stateRecs := 0
		for _, r := range recs {
			if r.From != r.To {
				stateRecs++
				if r.From != prev.State || r.To != st.State || r.T != t {
					return fail("record %s does not match the state change", fmtTransition(r))
				}
			}
		}
		if changed != (stateRecs == 1) {
			return fail("a state change without exactly one state record")
		}
		switch {
		case prev.State == Pending && st.State == Firing:
			if t-activeSince < rule.ForMs {
				return fail("pending→firing after %d ms < for", t-activeSince)
			}
		case st.State == Firing && prev.State != Firing && prev.State != Pending:
			if rule.ForMs != 0 {
				return fail("%s→firing with for > 0", prev.State)
			}
		case prev.State == Firing && st.State == Resolved:
			if on || t-falseSince < rule.KeepFiringMs {
				return fail("firing→resolved after %d ms of false < keep", t-falseSince)
			}
		case prev.State == Resolved && st.State == Normal:
			if t-resolvedSince < ResolvedHoldMs {
				return fail("resolved→normal after %d ms", t-resolvedSince)
			}
		}
		// The converses: the lifecycle never waits longer than its timing.
		switch {
		case st.State == Pending && on && t-activeSince >= rule.ForMs && prev.State == Pending:
			return fail("still pending after for")
		case st.State == Firing && !on && t-falseSince >= rule.KeepFiringMs:
			return fail("still firing after keep")
		case st.State == Resolved && !on && prev.State == Resolved && t-resolvedSince >= ResolvedHoldMs:
			return fail("still resolved after the hold")
		}
		if changed {
			switch st.State {
			case Pending:
				activeSince = t
			case Firing:
				if prev.State != Pending {
					activeSince = t
				}
			case Resolved:
				resolvedSince = t
			}
		}
	}
	if records == 0 {
		return fmt.Errorf("no records for a series with true ticks (states %s)", trail.String())
	}
	return nil
}
