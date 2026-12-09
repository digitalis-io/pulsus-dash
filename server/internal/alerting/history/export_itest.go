//go:build itest

package history

import "time"

// Itest access to the service's seams; compiled only with -tags itest.

// SetNow replaces the service's clock.
func SetNow(s *Service, now func() time.Time) { s.now = now }

// SetAfterPolicy installs a hook run between the policy read and the page query.
func SetAfterPolicy(s *Service, fn func()) { s.afterPolicy = fn }

// SetAfterAckWrite installs a hook run after an ack's instance write, the row still locked.
func SetAfterAckWrite(s *Service, fn func()) { s.afterAckWrite = fn }
