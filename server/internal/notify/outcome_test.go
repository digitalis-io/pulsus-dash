package notify

import (
	"fmt"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
)

// TestOutcomeOfPushLink (#630 review r2 #1, r3 #1): a push link that cannot be built or kept is
// its own outcome, recorded like a lost test marker, with the error's own message and test
// reason.
func TestOutcomeOfPushLink(t *testing.T) {
	for _, c := range []struct {
		err     error
		outcome renderOutcome
		msg     string
		reason  string
	}{
		{fmt.Errorf("render: %w", model.ErrPushLink), renderLink, msgPushLink, "settings_invalid"},
		{fmt.Errorf("render: %w", model.ErrPushLinkRedacted), renderLinkRedacted, msgPushLinkRedacted, "redaction_failed"},
	} {
		if got := outcomeOf(c.err); got != c.outcome {
			t.Errorf("outcomeOf(%v) = %d, want %d", c.err, got, c.outcome)
		}
		if got := linkMessage(c.outcome); got != c.msg || got != c.err.(interface{ Unwrap() error }).Unwrap().Error() {
			t.Errorf("message of %v = %q, want %q", c.err, got, c.msg)
		}
		if got := TestReason(c.msg); got != c.reason {
			t.Errorf("TestReason(%q) = %q, want %q", c.msg, got, c.reason)
		}
	}
	if o := outcomeOf(model.ErrTestMarker); o != renderMarker {
		t.Errorf("ErrTestMarker: %d, want renderMarker", o)
	}
}
