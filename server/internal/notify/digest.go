package notify

import (
	"context"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// memberOut is one digest member's render (stub).
type memberOut struct {
	n                           Notification
	title, text, html, fallback string
}

// composeDigest is C(S) (stub).
func composeDigest(kind string, d *model.Digest, ms []memberOut) (title, text, html string) {
	return "", "", ""
}

// packed is a packed digest (stub).
type packed struct {
	p       int
	res     RenderResult
	alerts  []Alert
	single  bool
	renders int
}

// packDigest chooses the members of one send (stub).
func packDigest(ctx context.Context, nt Notifier, dc *DeliveryCtx, policy redact.Policy, top Notification, ms []memberOut, groupID string,
	single func() (RenderResult, []Alert, error)) (packed, error) {
	return packed{}, nil
}
