package logs

import (
	"encoding/json"
	"os"
	"testing"
)

// unit:log-counts (T16-003, T27-002): the server tells a count of log lines, and one whose missing series are certainly 0, as the client does.
func TestCounts(t *testing.T) {
	raw, err := os.ReadFile("../../../../wire/fixtures/logql/line-counts.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Cases []struct {
			Query       string
			Count, Zero bool
		}
	}
	if err := json.Unmarshal(raw, &fx); err != nil || len(fx.Cases) < 400 {
		t.Fatalf("%d cases, %v", len(fx.Cases), err)
	}
	for _, c := range fx.Cases {
		if count, zero := isLogCount(lexLogQL(c.Query)), ZeroWithoutLines(c.Query); count != c.Count || zero != c.Zero {
			t.Errorf("%q: count %v, zero %v; want %v, %v", c.Query, count, zero, c.Count, c.Zero)
		}
	}
}
