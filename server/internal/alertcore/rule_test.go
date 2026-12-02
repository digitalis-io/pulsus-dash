package alertcore

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	rulespec "github.com/digitalis-io/pulsus-dash/server/internal/alerting/spec"
)

func parseSpecFixture(t *testing.T, name string) rulespec.Rule {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("../../../wire/fixtures/alert-rule-spec", name)) //nolint:gosec // fixture names are constants of the tests
	if err != nil {
		t.Fatal(err)
	}
	r, err := rulespec.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func ptr[T any](v T) *T { return &v }

// TestFromSpec maps a validated spec to the core rule (plan #567 §3.2; ADR-0069 §6).
func TestFromSpec(t *testing.T) {
	r := parseSpecFixture(t, "valid-standalone.json")
	got, err := FromSpec(&r)
	if err != nil {
		t.Fatal(err)
	}
	want := CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondThreshold, Op: OpAbove, Value: 0.02},
		IntervalMs: 60_000, ForMs: 300_000, Severity: SEV2, NoData: PolicyAlert, Error: PolicyAlert}
	if got != want {
		t.Errorf("standalone: %+v, want %+v", got, want)
	}

	r2 := r
	r2.KeepFiringFor, r2.NoData, r2.Error, r2.Damping = ptr("2m"), ptr("keepLast"), ptr("ok"), ptr(true)
	r2.Condition = rulespec.Condition{Type: "change", Ref: ptr("C"), Op: ptr("decrease"), By: ptr(50.0),
		ByMode: ptr("percent"), Over: ptr("1h")}
	got, err = FromSpec(&r2)
	if err != nil {
		t.Fatal(err)
	}
	want = CoreRule{Kind: KindThreshold, Cond: Condition{Type: CondChange, Op: OpDecrease, By: 50, Percent: true, OverMs: 3_600_000},
		IntervalMs: 60_000, ForMs: 300_000, KeepFiringMs: 120_000, Severity: SEV2, NoData: PolicyKeepLast,
		Error: PolicyOK, Damping: true}
	if got != want {
		t.Errorf("change: %+v, want %+v", got, want)
	}

	r3 := r
	r3.Condition = rulespec.Condition{Type: "range", Ref: ptr("C"), Op: ptr("inside"), Low: ptr(1.0), High: ptr(5.0)}
	if got, err = FromSpec(&r3); err != nil || got.Cond != (Condition{Type: CondRange, Op: OpInside, Low: 1, High: 5}) {
		t.Errorf("range: %+v, %v", got.Cond, err)
	}

	abs := r
	abs.Kind, abs.For = "absence", "0"
	abs.Condition = rulespec.Condition{Type: "noData", Ref: ptr("A"), Over: ptr("10m")}
	got, err = FromSpec(&abs)
	if err != nil || got.Kind != KindAbsence || got.Cond != (Condition{Type: CondNoData, OverMs: 600_000}) || got.ForMs != 0 {
		t.Errorf("absence: %+v, %v", got, err)
	}

	unsupported := map[string]rulespec.Rule{}
	k := r
	k.Kind = "anomaly"
	unsupported["kind anomaly"] = k
	k = r
	k.Kind = "composite"
	unsupported["kind composite"] = k
	k = r
	k.Condition = rulespec.Condition{Type: "anomaly", Ref: ptr("C"), MinScore: ptr(0.5)}
	unsupported["condition anomaly"] = k
	k = r
	k.Condition = rulespec.Condition{Type: "sloBurn"}
	unsupported["condition sloBurn"] = k
	for name, u := range unsupported {
		if _, err := FromSpec(&u); !errors.Is(err, ErrUnsupported) {
			t.Errorf("%s: %v, want ErrUnsupported", name, err)
		}
	}

	invalid := map[string]rulespec.Rule{}
	k = r
	k.Condition = rulespec.Condition{Type: "noData", Ref: ptr("A"), Over: ptr("5m")}
	invalid["threshold kind, noData condition"] = k
	k = abs
	k.Condition = rulespec.Condition{Type: "threshold", Ref: ptr("A"), Op: ptr("above"), Value: ptr(1.0)}
	invalid["absence kind, threshold condition"] = k
	k = r
	k.Condition = rulespec.Condition{Type: "threshold", Ref: ptr("C"), Op: ptr("above")}
	invalid["no value"] = k
	k = r
	k.Condition = rulespec.Condition{Type: "threshold", Ref: ptr("C"), Op: ptr("inside"), Value: ptr(1.0)}
	invalid["wrong op"] = k
	k = r
	k.Condition = rulespec.Condition{Type: "range", Ref: ptr("C"), Op: ptr("inside"), Low: ptr(1.0)}
	invalid["no high"] = k
	k = r
	k.Condition = rulespec.Condition{Type: "change", Ref: ptr("C"), Op: ptr("increase"), By: ptr(1.0), ByMode: ptr("absolute")}
	invalid["no over"] = k
	k = r
	k.Condition = rulespec.Condition{Type: "bogus"}
	invalid["unknown condition"] = k
	k = r
	k.For = ""
	invalid["no for"] = k
	for name, u := range invalid {
		if _, err := FromSpec(&u); !errors.Is(err, ErrInvalidRule) {
			t.Errorf("%s: %v, want ErrInvalidRule", name, err)
		}
	}
	if _, err := FromSpec(nil); !errors.Is(err, ErrInvalidRule) {
		t.Errorf("nil: %v, want ErrInvalidRule", err)
	}

	// Links are not evaluation input (ADR-0069 §6, T16-030).
	linked := parseSpecFixture(t, "valid-linked.json")
	if len(linked.Links) == 0 {
		t.Fatal("valid-linked.json has no links")
	}
	withLinks, err := FromSpec(&linked)
	if err != nil {
		t.Fatal(err)
	}
	unlinked := linked
	unlinked.Links = nil
	withoutLinks, err := FromSpec(&unlinked)
	if err != nil {
		t.Fatal(err)
	}
	if withLinks != withoutLinks || withLinks.Kind == "" {
		t.Errorf("links changed the core rule: %+v vs %+v", withLinks, withoutLinks)
	}
}
