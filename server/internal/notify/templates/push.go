package templates

import (
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// ComposePush is a stub.
func ComposePush(limit int, title string, rca RCA, link string) (string, error) { return "", nil }

func pushLinkFor(base string, n *model.Notification, k int, at time.Time, test bool) (string, error) {
	return "", nil
}
