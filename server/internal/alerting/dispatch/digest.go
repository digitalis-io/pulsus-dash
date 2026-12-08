package dispatch

import (
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// buildDigest is a digest job's payload (stub).
func buildDigest(dg store.Digest, ms []store.DigestMember) (notify.Notification, error) {
	return notify.Notification{}, nil
}
