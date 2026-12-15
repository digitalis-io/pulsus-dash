package main

import (
	"context"
	"os/exec"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/alerting/leader"
)

// unit TestFixtureNotInBinary (#530 §8 risk 1): the binary never links the test-only authoriser,
// so its fixture principals cannot bypass authorisation in production; the production one is
// linked.
func TestFixtureNotInBinary(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", ".").Output()
	if err != nil {
		t.Fatalf("go list -deps: %v", err)
	}
	deps := strings.Fields(string(out))
	const fixture = "github.com/digitalis-io/pulsus-dash/server/internal/authz/authztest"
	const local = "github.com/digitalis-io/pulsus-dash/server/internal/authz"
	var hasLocal bool
	for _, d := range deps {
		if d == fixture {
			t.Errorf("%s is linked into the binary", fixture)
		}
		hasLocal = hasLocal || d == local
	}
	if !hasLocal {
		t.Errorf("%s is not linked into the binary", local)
	}
}

// unit TestLeaderWorkOrder (#678 §4.1, #706): the leader's pass runs the evaluator, the grouper,
// the dispatcher, the heartbeat and stage 1's sweep in this order, skipping the nil ones.
func TestLeaderWorkOrder(t *testing.T) {
	var got []string
	step := func(name string) leader.WorkFunc {
		return func(context.Context, *leader.Writer) error {
			got = append(got, name)
			return nil
		}
	}
	if err := leaderWork(step("ev"), step("grp"), step("disp"), step("hb"), step("rca"))(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if strings.Join(got, ",") != "ev,grp,disp,hb,rca" {
		t.Errorf("order %v, want ev, grp, disp, hb, rca", got)
	}
	got = nil
	if err := leaderWork(step("ev"), step("grp"), nil, nil, step("rca"))(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if strings.Join(got, ",") != "ev,grp,rca" {
		t.Errorf("without delivery %v, want ev, grp, rca", got)
	}
}
