package form_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/egress"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/push"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/slack"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/teams"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/webhook"
)

// TestStoredHTTPURLIsASchemeRefusal (#767, T18-021): with the notifiers built as serve builds them,
// from the egress policy, a stored URL that is acceptable but for its http scheme (saved while
// egress.allow_http was on) is the policy's scheme refusal, counted like its others; mode deny
// comes first, as in Do. Any other bad stored URL is a fault without a refusal.
func TestStoredHTTPURLIsASchemeRefusal(t *testing.T) {
	const ref = `{"ref":"01890000-0000-7000-8000-0000000000a1"}`
	org, _ := core.NewOrgID()
	for _, tc := range []struct {
		n                notify.Notifier
		settings, secret string
	}{
		{webhook.New(webhook.Options{}), `{"url":` + ref + `}`, "url"},
		{slack.New(slack.Options{}), `{"url":` + ref + `}`, "url"},
		{teams.New(teams.Options{}), `{"url":` + ref + `}`, "url"},
		{push.New(push.Options{PublicURL: "https://dash.example.test"}),
			`{"subscription":{"endpoint":` + ref + `,"keys":{"p256dh":` + ref + `,"auth":` + ref + `}}}`, "endpoint"},
	} {
		for _, c := range []struct{ mode, url, want string }{
			{egress.ModeOpen, "http://hook.example.test/path-SENTINEL", "scheme"},
			{egress.ModeDeny, "http://hook.example.test/path-SENTINEL", "mode"},
			{egress.ModeOpen, "http://user:pw@hook.example.test/x", ""},
			{egress.ModeOpen, "ftp://hook.example.test/x", ""},
			{egress.ModeOpen, "https://user:pw@hook.example.test/x", ""},
			{egress.ModeOpen, "http://hook.example.test/" + strings.Repeat("a", 2048), ""},
			{egress.ModeOpen, "", ""},
		} {
			var counted []string
			eg := egress.New(egress.Policy{Mode: c.mode}, egress.Options{Denied: func(r string) { counted = append(counted, r) }})
			dc := &notify.DeliveryCtx{Org: org, Attempt: 1, Timeout: time.Second, Settings: json.RawMessage(tc.settings), Body: []byte("{}"),
				Secrets: map[string][]byte{tc.secret: []byte(c.url)}, Egress: eg, Version: "1", Now: time.Now}
			_, err := tc.n.Send(context.Background(), &notify.RenderedNotification{}, dc)
			var de *egress.DeniedError
			got := ""
			if errors.As(err, &de) {
				got = de.Reason
			}
			if err == nil || got != c.want || strings.Join(counted, ",") != c.want || strings.Contains(err.Error(), "SENTINEL") {
				t.Errorf("%s %s %.40q: %v (counted %v), want refusal %q", tc.n.Kind(), c.mode, c.url, err, counted, c.want)
			}
		}
	}
}
