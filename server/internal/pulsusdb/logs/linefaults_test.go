package logs

import (
	"encoding/json"
	"net/netip"
	"os"
	"regexp/syntax"
	"strings"
	"testing"
)

// unit:line-faults (T09-029): what the client calls wrong before it sends a pattern or an address is wrong by the library the
// source follows, but for braces, which only the source refuses; and what it sends of these cases is right.
func TestLineFaults(t *testing.T) {
	raw, err := os.ReadFile("../../../../wire/fixtures/logql/patterns.json")
	if err != nil {
		t.Fatal(err)
	}
	type entry struct {
		P     string `json:"p"`
		Fault string `json:"fault"`
		Go    bool   `json:"go"`
	}
	var cases struct{ Patterns, Addresses []entry }
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Patterns) < 80 || len(cases.Addresses) < 30 {
		t.Fatalf("%d patterns, %d addresses", len(cases.Patterns), len(cases.Addresses))
	}
	for _, c := range cases.Patterns {
		_, err := syntax.Parse(c.P, syntax.Perl)
		if want := c.Fault == "" || c.Go; (err == nil) != want {
			t.Errorf("pattern %q, fault %q: %v", c.P, c.Fault, err)
		}
	}
	for _, c := range cases.Addresses {
		if got := isAddresses(c.P); got != (c.Fault == "") {
			t.Errorf("address %q, fault %q: %v", c.P, c.Fault, got)
		}
	}
}

func isAddresses(s string) bool {
	if strings.Contains(s, "/") {
		_, err := netip.ParsePrefix(s)
		return err == nil
	}
	from, to, isRange := strings.Cut(s, "-")
	a, err := netip.ParseAddr(from)
	if err != nil || !isRange {
		return err == nil
	}
	b, err := netip.ParseAddr(to)
	return err == nil && a.BitLen() == b.BitLen() && a.Compare(b) <= 0
}
