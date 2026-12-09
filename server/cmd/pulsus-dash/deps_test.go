package main

import (
	"os/exec"
	"strings"
	"testing"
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
