//go:build itest

package history

import "time"

// Itest access to the service's seams; compiled only with -tags itest.

// SetNow replaces the service's clock.
func SetNow(s *Service, now func() time.Time) { s.now = now }

// SetAfterPolicy installs a hook run between the policy read and the page query.
func SetAfterPolicy(s *Service, fn func()) { s.afterPolicy = fn }
