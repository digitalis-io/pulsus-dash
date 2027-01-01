package retention

import (
	"context"
	"errors"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestSetRetentionInvalid (T11-009): an unknown domain and a class the domain does not offer are
// refused before any I/O (the service has no database).
func TestSetRetentionInvalid(t *testing.T) {
	s := New(nil, nil, nil)
	rc := &core.RequestCtx{Actor: core.LocalActor(), Principal: core.LocalPrincipal}
	for _, tc := range []struct {
		d     core.RetentionDomain
		class int64
		want  error
	}{
		{"anomaly", 13, core.ErrRetentionDomain},
		{core.RetentionAlertHistory, 7, core.ErrRetentionClass},
		{core.RetentionEvalHealth, 60, core.ErrRetentionClass},
	} {
		if _, changed, err := s.Set(context.Background(), rc, tc.d, tc.class, false); !errors.Is(err, tc.want) || changed {
			t.Errorf("Set(%s, %d) = %v, changed %v; want %v", tc.d, tc.class, err, changed, tc.want)
		}
	}
}

// TestEvalHealthOffers90 (#667, T11 Table 4.11a): eval_health offers 30 and 90 days, 30 by default.
func TestEvalHealthOffers90(t *testing.T) {
	spec, err := core.RetentionSpec(core.RetentionEvalHealth)
	if err != nil {
		t.Fatal(err)
	}
	for _, class := range []int64{30, 90} {
		if err := spec.CheckClass(class); err != nil {
			t.Errorf("CheckClass(%d) = %v, want nil", class, err)
		}
	}
	if spec.Default != 30 {
		t.Errorf("default %d, want 30", spec.Default)
	}
}
