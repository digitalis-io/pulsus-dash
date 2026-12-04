package gotmpl_test

import (
	"context"
	"os"
	"os/exec"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/gotmpl"
)

// The tz tests run their check in a child process with a hostile environment: an empty
// ZONEINFO, TZ set elsewhere.
const tzChild = "GOTMPL_TZ_CHILD"

func childOutput(t *testing.T, name string, env ...string) string {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^"+name+"$", "-test.v") //nolint:gosec // this test binary, re-executed
	cmd.Env = append(os.Environ(), append([]string{tzChild + "=1"}, env...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child %s: %v\n%s", name, err, out)
	}
	return string(out)
}

func render(t *testing.T, src string) string {
	t.Helper()
	s, err := gotmpl.Parse(map[string]string{"t": src}, nil)
	if err != nil {
		t.Fatal(err)
	}
	out, err := s.Execute(context.Background(), "t", map[string]any{"T": time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)}, gotmpl.Options{})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// TestTZEmbedded: tz reads only the embedded zone database: London in June is 13:00 BST from a
// child with an empty ZONEINFO and TZ=Asia/Tokyo.
func TestTZEmbedded(t *testing.T) {
	if os.Getenv(tzChild) != "" {
		got := render(t, `{{ tz "Europe/London" .T | date "15:04 MST" }}`)
		if got != "13:00 BST" {
			t.Fatalf("London = %q, want 13:00 BST", got)
		}
		return
	}
	childOutput(t, "TestTZEmbedded", "ZONEINFO=", "TZ=Asia/Tokyo")
	s, _ := gotmpl.Parse(map[string]string{"t": `{{ tz "Nowhere/Else" .T }}`}, nil)
	if _, err := s.Execute(context.Background(), "t", map[string]any{"T": time.Now()}, gotmpl.Options{}); err == nil {
		t.Error("an unknown zone did not fail")
	}
}

// TestToDateZoneIndependent: toDate parses in UTC whatever the process's zone, so an abbreviation
// the layout names reads the same everywhere.
func TestToDateZoneIndependent(t *testing.T) {
	const src = `{{ (toDate "2006-01-02 15:04 MST" "2026-03-01 10:00 PST").Unix }}`
	if os.Getenv(tzChild) != "" {
		if got := render(t, src); got != "1772359200" {
			t.Fatalf("unix = %s, want 1772359200", got)
		}
		return
	}
	childOutput(t, "TestToDateZoneIndependent", "TZ=America/Los_Angeles")
	childOutput(t, "TestToDateZoneIndependent", "TZ=UTC")
}
