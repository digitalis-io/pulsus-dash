//go:build itest

package overlays

import "time"

// Itest access to the service's seams; compiled only with -tags itest.

// SetNow replaces the service's clock.
func SetNow(s *Service, now func() time.Time) { s.now = now }
