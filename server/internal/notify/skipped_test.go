package notify

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestSkipped (#792 §3.4): the worker's own reason and text tell why a job was never sent; no other do.
func TestSkipped(t *testing.T) {
	for _, x := range []struct{ reason, text, want string }{
		{reasonSuperseded, msgNewer, core.SkippedNewer}, {reasonSuperseded, msgSuperseded, core.SkippedReceiver}, {reasonSuperseded, "", ""},
		{msgRulePaused, "", core.SkippedPaused}, {msgNotSent, "", ""}, {"", msgNewer, ""},
	} {
		if got := Skipped(x.reason, x.text); got != x.want {
			t.Errorf("%q, %q: %q, want %q", x.reason, x.text, got, x.want)
		}
	}
}
