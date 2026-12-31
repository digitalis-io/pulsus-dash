package notify

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// Notification is the payload of a delivery job (model.Notification).
type Notification = model.Notification

// MetaGroupKey is the meta notifications' group key (model.MetaGroupKey).
const MetaGroupKey = model.MetaGroupKey

// IncidentRef names a notification's incident (#694).
type IncidentRef = model.IncidentRef

// Alert is one alert of a notification (model.Alert).
type Alert = model.Alert

// AlertRef names an alert in one state (model.AlertRef).
type AlertRef = model.AlertRef

// TookRef is an alert that was taken over (model.TookRef).
type TookRef = model.TookRef

// RenderedNotification is a notification with its rendered title and text (#573): the alerts are
// the ones selected for sending, Title and Text the finished outputs of the templates. GroupID,
// set by the worker, is the lowercase hex HMAC-SHA256 of GroupKey under the organisation's group
// key (GroupID): an integration sends it instead of the internal group key, which embeds group
// label names and values. Fallback is the code of the override that fell back to its default,
// Truncated the alerts the integration's selection dropped, and Rerender renders the title and
// text again over fewer alerts (the webhook's size limit).
type RenderedNotification struct {
	Notification
	Title, Body string
	// HTML is the email kind's HTML fragment (#573's RenderOutput.HTML), "" for other kinds.
	HTML string
	// Push is the push output (#630's RenderOutput.Push) of a PushComposer's render, else "".
	Push    string
	GroupID string
	// IncidentKey is an IncidentKeyed notifier's dedup key (#754), set by the worker; "" for every
	// other kind.
	IncidentKey string
	Fallback    string
	Truncated   int
	Rerender    func(kept []Alert) (title, text, fallback string, err error)
}

// RenderResult is a body an integration built, the fallback code of the render it encodes, and
// Kept: how many of the rendered notification's alerts (a prefix of its Alerts) the body carries
// (#576 §4.3).
type RenderResult struct {
	Body     []byte
	Fallback string
	Kept     int
	// Cut reports that the notifier shortened the text to fit (Slack: text past its ten sections
	// left out, #633): a digest member that only fits cut is sent alone.
	Cut bool
}

// Renderer renders a notification's title and text under the organisation's policy (#573;
// templates.Engine). Its errors wrap redact.ErrPolicy, ErrTestMarker or a failed default.
type Renderer interface {
	Render(ctx context.Context, in model.RenderInput, p redact.Policy) (model.RenderOutput, error)
}

// SessionRenderer is a Renderer that builds a notification's redacted data once and renders
// over prefixes of its alerts (templates.Engine): the worker's re-renders use it.
type SessionRenderer interface {
	Session(in model.RenderInput, p redact.Policy) (model.RenderSession, error)
}

// HostOf is an optional Notifier method (#633, T16-015): the integration's destination host,
// lowercase without a port, from its settings and its secret values (webhook and Slack: the url
// secret's host; email: the relay host); "" when it cannot be read.
type HostOf interface {
	HostOf(settings json.RawMessage, secrets map[string][]byte) string
}

// HostSecret is an optional Notifier method (#662): the secret key whose value is the URL of
// the destination host, which HostOf reads under that key. Without it the key is "url" (webhook
// and Slack); the push kind's is its endpoint.
type HostSecret interface {
	HostSecretKey() string
}

// HostKey is the secret key of nt's destination URL (HostSecret, else "url").
func HostKey(nt Notifier) string {
	if h, ok := nt.(HostSecret); ok {
		return h.HostSecretKey()
	}
	return "url"
}

// AlertSelector is an optional Notifier method: the alerts it would send, in its order, after
// its own maxAlerts, and how many that dropped. The templates render these alerts only.
type AlertSelector interface {
	SelectAlerts(n *Notification, dc *DeliveryCtx) (kept []Alert, truncated int)
}

// URLHost is the destination host of a receiver URL (#633, T16-015): its host name, lowercase,
// without port, brackets or a trailing dot; "" when the URL is unparsable or has no host.
func URLHost(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
}
