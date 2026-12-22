package notify

import (
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// TestSkipped (#792 §3.4): the worker's own texts tell why a job was superseded; no other text does.
func TestSkipped(t *testing.T) {
	for text, want := range map[string]string{msgNewer: core.SkippedNewer, msgSuperseded: core.SkippedReceiver, msgNotSent: "", "": "", "superseded": ""} {
		if got := Skipped(text); got != want {
			t.Errorf("%q: %q, want %q", text, got, want)
		}
	}
}
