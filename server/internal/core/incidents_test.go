package core

import "testing"

// TestParseIncidentID (#695 §3.4): INC-n with n ≥ 1, no leading zero, at most 18 digits.
func TestParseIncidentID(t *testing.T) {
	if n, ok := ParseIncidentID("INC-42"); !ok || n != 42 {
		t.Errorf("INC-42 = %d %v, want 42 true", n, ok)
	}
	for _, s := range []string{"INC-0", "inc-1", "INC-042", "INC-9223372036854775808", "INC-", "INC-1 ", "INC--1"} {
		if n, ok := ParseIncidentID(s); ok {
			t.Errorf("%q = %d true, want false", s, n)
		}
	}
	if got := IncidentID(7); got != "INC-7" {
		t.Errorf("IncidentID(7) = %q, want INC-7", got)
	}
	if n, ok := ParseIncidentID("INC-999999999999999999"); !ok || n != 999999999999999999 {
		t.Errorf("the largest 18-digit number = %d %v, want it parsed", n, ok)
	}
}
