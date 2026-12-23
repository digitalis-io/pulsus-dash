package notify

import (
	"fmt"
	"io/fs"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/migrations"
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

// TestOutcomeTriggerTexts (#765 §3.1): the outcome trigger reads the worker's fixed texts, so each
// one it names is the worker's own, to the letter.
func TestOutcomeTriggerTexts(t *testing.T) {
	b, err := fs.ReadFile(migrations.FS, "00043_delivery_counts.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{msgNotSent, msgRulePaused, msgSecretStore, msgRedactionRead, msgStuck, msgDeleted, msgRemoved, msgDisabled, msgKindChanged,
		msgSuperseded, msgNewer} {
		if !strings.Contains(string(b), "'"+s+"'") {
			t.Errorf("the trigger does not name %q", s)
		}
	}
	token := (&secrets.SendError{Class: secrets.ClassOAuth2Token, Detail: (&secrets.TokenEndpoint{Code: 401}).Error()}).Error()
	if !strings.HasPrefix(token, "send failed: token endpoint ") {
		t.Errorf("a failed token request reads %q", token)
	}
	if !strings.Contains(string(b), "LIKE 'send failed: token endpoint %'") || !strings.Contains(string(b), "LIKE 'superseded: %'") {
		t.Error("the trigger does not match the token request's texts or the superseded ones")
	}
}
