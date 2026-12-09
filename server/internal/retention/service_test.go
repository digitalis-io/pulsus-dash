package retention

import (
	"context"
	"errors"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestSetRetentionInvalid (T11-009): an unknown domain, a class the domain does not offer and a
// staged class are refused before any I/O (the service has no database).
func TestSetRetentionInvalid(t *testing.T) {
	s := New(nil, nil, nil)
	rc := &core.RequestCtx{Actor: core.LocalActor()}
	for _, tc := range []struct {
		d     core.RetentionDomain
		class int64
		want  error
	}{
		{"anomaly", 13, core.ErrRetentionDomain},
		{core.RetentionAlertHistory, 7, core.ErrRetentionClass},
		{core.RetentionEvalHealth, 90, core.ErrRetentionClassUnavailable},
	} {
		if _, changed, err := s.Set(context.Background(), rc, tc.d, tc.class); !errors.Is(err, tc.want) || changed {
			t.Errorf("Set(%s, %d) = %v, changed %v; want %v", tc.d, tc.class, err, changed, tc.want)
		}
	}
}
