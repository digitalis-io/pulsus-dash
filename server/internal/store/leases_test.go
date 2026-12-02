package store

import (
	"context"
	"errors"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestCheckSession: a lease connection must keep one backend across transactions and connect as
// the main pool's role (ADR-0073 §1).
func TestCheckSession(t *testing.T) {
	type reply struct {
		pid  int32
		role string
	}
	for _, tc := range []struct {
		name    string
		replies []reply
		want    error
	}{
		{"pooled", []reply{{101, "pulsus_app"}, {102, "pulsus_app"}}, core.ErrNeedsSession},
		{"other-role", []reply{{101, "other"}, {101, "other"}}, core.ErrNeedsSession},
		{"session", []reply{{101, "pulsus_app"}, {101, "pulsus_app"}}, nil},
	} {
		i := 0
		probe := func(context.Context) (int32, string, error) {
			r := tc.replies[i]
			i++
			return r.pid, r.role, nil
		}
		pid, err := checkSession(context.Background(), probe, "pulsus_app")
		if !errors.Is(err, tc.want) || (tc.want == nil && err != nil) {
			t.Errorf("%s: err %v, want %v", tc.name, err, tc.want)
		}
		if i != 2 {
			t.Errorf("%s: %d probes, want 2", tc.name, i)
		}
		if tc.want == nil && pid != 101 {
			t.Errorf("%s: pid %d, want 101", tc.name, pid)
		}
	}
	probeErr := errors.New("boom")
	if _, err := checkSession(context.Background(), func(context.Context) (int32, string, error) { return 0, "", probeErr }, "pulsus_app"); !errors.Is(err, probeErr) {
		t.Errorf("probe error: %v", err)
	}
}
