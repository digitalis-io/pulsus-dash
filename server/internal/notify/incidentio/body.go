package incidentio

import (
	"errors"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/form"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

const (
	// MaxEvent is the stored event's largest size in bytes. incident.io publishes no limit: it is ours.
	MaxEvent      = 64000
	maxTitle      = 250
	fallbackTitle = "Alert notification"
)

// wireEvent is the event as stored and sent (wire/schemas/incidentio-alert-event-v2.schema.json):
// the structs fix the member order.
type wireEvent struct {
	Title            string       `json:"title"`
	Status           string       `json:"status"`
	DeduplicationKey string       `json:"deduplication_key"`
	Description      string       `json:"description,omitempty"`
	SourceURL        string       `json:"source_url,omitempty"`
	Metadata         wireMetadata `json:"metadata"`
}

type wireMetadata struct {
	Severity string            `json:"severity"`
	Firing   int               `json:"firing"`
	Resolved int               `json:"resolved"`
	Incident string            `json:"incident,omitempty"`
	Labels   map[string]string `json:"labels"`
}

var (
	// errNoIncidentKey is a notification rendered without its incident key (the worker always
	// sets it, notify.IncidentKeyed).
	errNoIncidentKey = errors.New("incidentio: the notification has no incident key")
	// errDigest is a digest's composed render: one event has one key, so a digest's members are sent
	// one per event (notify's packDigest).
	errDigest = errors.New("incidentio: a digest is sent one member per event")
)

// Render builds the event once per job. A resolved notification has the same shape as a firing one:
// incident.io requires title and status on it.
//
// Redaction (T16-019): title and description are the template engine's finished outputs; the common
// labels, the severity and source_url pass the policy, a label under its own key; the fixed values
// (status, the key, the counts, the incident's number) do not. A source_url that the policy changed is
// left out. Any policy error fails with
// redact.ErrPolicy.
//
// An event over MaxEvent cuts the description at a rune boundary with "…" (Cut); one that does not
// fit without it fails.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	if rn.Digest != nil {
		return notify.RenderResult{}, errDigest
	}
	if rn.IncidentKey == "" {
		return notify.RenderResult{}, errNoIncidentKey
	}
	var perr error
	keyed := func(k, v string) string {
		if perr != nil {
			return ""
		}
		out, err := policy.Apply(k, v)
		if err != nil {
			perr = redact.ErrPolicy
		}
		return out
	}
	labels, err := redact.Map(policy, rn.CommonLabels)
	if err != nil {
		return notify.RenderResult{}, redact.ErrPolicy
	}
	if labels == nil {
		labels = map[string]string{}
	}
	ev := wireEvent{Title: form.Truncate(rn.Title, maxTitle), Status: "firing", DeduplicationKey: rn.IncidentKey,
		Metadata: wireMetadata{Severity: form.WorstSeverity(dc.Test, rn.Alerts, keyed), Labels: labels}}
	// A link that the policy changed opens nothing: it is left out.
	if link := chartOf(rn.Alerts); keyed("", link) == link {
		ev.SourceURL = link
	}
	if perr != nil {
		return notify.RenderResult{}, perr
	}
	if strings.TrimSpace(rn.Title) == "" {
		ev.Title = fallbackTitle
	}
	if rn.Status == "resolved" {
		ev.Status = "resolved"
	}
	for _, a := range rn.Alerts {
		if a.Status == "firing" {
			ev.Metadata.Firing++
		} else {
			ev.Metadata.Resolved++
		}
	}
	if rn.Incident != nil {
		ev.Metadata.Incident = rn.Incident.ID
	}
	body, cut, err := form.CutToFit(rn.Body, MaxEvent, func(text string) ([]byte, error) {
		ev.Description = text
		return form.EncodeJSON(ev)
	})
	if err != nil {
		return notify.RenderResult{}, err
	}
	return notify.RenderResult{Body: body, Fallback: rn.Fallback, Kept: len(rn.Alerts), Cut: cut}, nil
}

// chartOf is the Alert Lens link of the first alert that has a rule link, the one the default title
// names first: it opens the rule at the alert's time range. "" when no alert has one.
func chartOf(alerts []notify.Alert) string {
	for _, a := range alerts {
		if a.GeneratorURL == "" {
			continue
		}
		ta := templates.Alert{GeneratorURL: a.GeneratorURL, Fingerprint: a.Fingerprint, StartsAt: a.StartsAt}
		if a.EndsAt != nil {
			ta.EndsAt = *a.EndsAt
		}
		return templates.LensLink(&ta)
	}
	return ""
}
