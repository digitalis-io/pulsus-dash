package backlog

import (
	"os"
	"strings"
	"testing"
)

// TestNoLocalClock (#580 code review r2 #2): the backlog ages come from Postgres; the refresher
// never reads this process's clock, so a replica whose clock is skewed reports the same ages as
// every other for the same rows.
func TestNoLocalClock(t *testing.T) {
	b, err := os.ReadFile("backlog.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"time.Now", "time.Since", "time.Until"} {
		if strings.Contains(string(b), f) {
			t.Errorf("backlog.go calls %s: the ages must be computed by Postgres", f)
		}
	}
}
