package slack

import (
	"bytes"
	"fmt"
	"strings"
	"testing"

	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
)

// TestSlackReason (T18-030): the body of a non-2xx answer is matched exactly against the Slack
// error tokens, only when the whole body (at most 64 bytes) was read; anything else is other. No
// receiver text survives in any format of the send error.
func TestSlackReason(t *testing.T) {
	for _, tok := range []string{"invalid_payload", "invalid_blocks", "invalid_attachments", "no_text", "too_many_attachments",
		"invalid_token", "action_prohibited", "posting_to_general_channel_denied", "channel_not_found", "channel_is_archived",
		"no_service", "no_team", "team_disabled", "user_not_found", "rollup_error"} {
		if got := reasonOf([]byte(tok), int64(len(tok)), false); string(got) != tok {
			t.Errorf("%s: %q", tok, got)
		}
	}
	padded := " channel_not_found\n"
	if got := reasonOf([]byte(padded), int64(len(padded)), false); got != "channel_not_found" {
		t.Errorf("padded: %q, want channel_not_found", got)
	}
	more := "channel_not_found" + strings.Repeat("x", 100)
	cases := []struct {
		name      string
		peek      []byte
		length    int64
		truncated bool
	}{
		{"more than the peek", []byte(more[:64]), int64(len(more)), false},
		{"truncated", []byte("channel_not_found"), 17, true},
		{"unknown text", []byte("xoxb-SENTINEL"), 13, false},
	}
	for _, tc := range cases {
		if got := reasonOf(tc.peek, tc.length, tc.truncated); got != "other" {
			t.Errorf("%s: %q, want other", tc.name, got)
		}
	}
	// Whatever a receiver sends, only the kept token can leave UseAll.
	for _, r := range []secrets.ReceiverReason{reasonOf([]byte("xoxb-SENTINEL"), 13, false), "xoxb-SENTINEL"} {
		err := secrets.UseAll(nil, func([][]byte) error { return &secrets.HTTPStatus{Code: 400, Reason: r} })
		var out bytes.Buffer
		for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x"} {
			_, _ = fmt.Fprintf(&out, verb+"\n", err)
		}
		if strings.Contains(out.String(), "SENTINEL") || bytes.Contains(out.Bytes(), []byte(fmt.Sprintf("%x", "SENTINEL"))) {
			t.Errorf("the receiver's text is printed: %s", out.String())
		}
	}
}
