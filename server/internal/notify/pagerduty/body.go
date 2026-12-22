package pagerduty

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/templates"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// The event's limits: the whole stored event (PagerDuty takes at most 512 KB with the routing
// key), the summary and the source (runes), and the alerts whose links it carries.
const (
	MaxEvent      = 500000
	maxSummary    = 1024
	maxSource     = 255
	maxLinkAlerts = 5
)

// The fixed values.
const (
	client        = "Pulsus Dash"
	fallbackTitle = "Alert notification"
	defaultSource = "pulsus-dash"
	cutMark       = "…"
)

// sourceLabels are the common labels the source is taken from, in order.
var sourceLabels = []string{"instance", "host", "service", "job"}

// The event (wire/schemas/pagerduty-events-v2.schema.json) as stored, without routing_key: the
// structs fix the member order; encoding/json sorts custom_details.
type wireLink struct {
	Href string `json:"href"`
	Text string `json:"text"`
}

type wirePayload struct {
	Summary       string         `json:"summary"`
	Source        string         `json:"source"`
	Severity      string         `json:"severity"`
	Timestamp     string         `json:"timestamp,omitempty"`
	CustomDetails map[string]any `json:"custom_details"`
}

type wireTrigger struct {
	EventAction string      `json:"event_action"`
	DedupKey    string      `json:"dedup_key"`
	Payload     wirePayload `json:"payload"`
	Client      string      `json:"client"`
	ClientURL   string      `json:"client_url,omitempty"`
	Links       []wireLink  `json:"links,omitempty"`
}

type wireResolve struct {
	EventAction string `json:"event_action"`
	DedupKey    string `json:"dedup_key"`
}

var (
	// errNoIncidentKey is a notification rendered without its incident key (the worker always
	// sets it, notify.IncidentKeyed).
	errNoIncidentKey = errors.New("pagerduty: the notification has no incident key")
	// errDigest is a digest's composed render: one event has one dedup key, so the composition does
	// not fit and the digest's members are sent one per event under their own group's id (notify's
	// packDigest), as their single sends would be.
	errDigest = errors.New("pagerduty: a digest is sent one member per event")
	// errTooLarge is an event that does not fit even with an empty text.
	errTooLarge = errors.New("pagerduty: the event does not fit")
)

// Render builds the event once per job. A resolved notification is a resolve carrying only the
// dedup key; any other is a trigger. dedup_key is rn.IncidentKey (notify.IncidentKeyed): the
// lowercase hex HMAC-SHA256, under the organisation's group key, of the kind, the group key, the
// integration uid and the lineage's thread. It is the same for every notification of one lineage
// to one integration, and never carries the group's label names or values.
//
// Redaction (T16-019): summary and custom_details.text are the template engine's finished outputs
// (already redacted); every tenant value (the source, the common labels' keys and values, the
// notification reason, the custom details, client_url and the links) passes the policy; the
// fixed values (event_action, dedup_key, severity, timestamp, counts, incident number, client) do
// not. Any policy error fails with redact.ErrPolicy.
//
// An event over MaxEvent cuts the text at a rune boundary with "…" (Cut); one that does not fit
// with an empty text fails.
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	s, err := parse(dc.Settings)
	if err != nil {
		return notify.RenderResult{}, err
	}
	if rn.Digest != nil {
		return notify.RenderResult{}, errDigest
	}
	if rn.IncidentKey == "" {
		return notify.RenderResult{}, errNoIncidentKey
	}
	if rn.Status == "resolved" {
		b, err := encode(wireResolve{EventAction: "resolve", DedupKey: rn.IncidentKey})
		if err != nil {
			return notify.RenderResult{}, err
		}
		return notify.RenderResult{Body: b, Fallback: rn.Fallback, Kept: len(rn.Alerts)}, nil
	}
	var perr error
	// keyed is a tenant value through the policy under its label key (a protected key or a key
	// rule covers it); value one with no key.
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
	value := func(v string) string { return keyed("", v) }
	labels, err := redact.Map(policy, rn.CommonLabels)
	if err != nil {
		return notify.RenderResult{}, redact.ErrPolicy
	}
	if labels == nil {
		labels = map[string]string{}
	}
	firing, resolved := 0, 0
	for _, a := range rn.Alerts {
		if a.Status == "firing" {
			firing++
		} else {
			resolved++
		}
	}
	details := map[string]any{"firing": firing, "resolved": resolved, "labels": labels, "reason": value(rn.Reason)}
	if rn.Incident != nil && rn.Incident.ID != "" {
		details["incident"] = rn.Incident.ID
	}
	if len(s.CustomDetails) > 0 {
		m := make(map[string]string, len(s.CustomDetails))
		for _, d := range s.CustomDetails {
			m[d.Key] = d.Value
		}
		red, err := redact.Map(policy, m)
		if err != nil {
			return notify.RenderResult{}, redact.ErrPolicy
		}
		for k, v := range red {
			if _, taken := details[k]; !taken && k != "text" {
				details[k] = v
			}
		}
	}
	title := rn.Title
	if strings.TrimSpace(title) == "" {
		title = fallbackTitle
	}
	ev := wireTrigger{EventAction: "trigger", DedupKey: rn.IncidentKey, Client: client, ClientURL: value(dc.PublicURL),
		Payload: wirePayload{Summary: truncate(title, maxSummary), Source: truncate(sourceOf(rn, dc, keyed), maxSource),
			Severity: severityOf(s.Severity, dc.Test, rn.Alerts, keyed), Timestamp: timestampOf(rn.Alerts), CustomDetails: details},
		Links: linksOf(rn.Alerts, keyed)}
	if perr != nil {
		return notify.RenderResult{}, perr
	}
	res := notify.RenderResult{Fallback: rn.Fallback, Kept: len(rn.Alerts)}
	details["text"] = rn.Body
	b, err := encode(ev)
	if err != nil {
		return notify.RenderResult{}, err
	}
	if len(b) <= MaxEvent {
		res.Body = b
		return res, nil
	}
	// Too large: the longest rune prefix of the text (plus …) that fits, by binary search over
	// rune counts. Each try encodes once; at most about 20 tries for a 256 KiB text.
	runes := []rune(rn.Body)
	try := func(k int) ([]byte, error) {
		details["text"] = string(runes[:k]) + cutMark
		return encode(ev)
	}
	best := []byte(nil)
	for lo, hi := 0, len(runes)-1; lo <= hi; {
		k := (lo + hi) / 2
		b, err := try(k)
		if err != nil {
			return notify.RenderResult{}, err
		}
		if len(b) <= MaxEvent {
			best, lo = b, k+1
		} else {
			hi = k - 1
		}
	}
	if best == nil {
		return notify.RenderResult{}, errTooLarge
	}
	res.Body, res.Cut = best, true
	return res, nil
}

// encode marshals without HTML escaping and without the encoder's trailing newline.
func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// truncate cuts s to at most n runes; a cut keeps n − 1 runes and "…".
func truncate(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n-1]) + cutMark
}

// sourceOf is the event's source: the first non-blank common label of instance, host, service and
// job, else the contact point's name, else "pulsus-dash"; a label value through the policy under
// its key, the name with none.
func sourceOf(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, keyed func(k, v string) string) string {
	for _, k := range sourceLabels {
		if v := rn.CommonLabels[k]; strings.TrimSpace(v) != "" {
			return keyed(k, v)
		}
	}
	if strings.TrimSpace(dc.Receiver) != "" {
		return keyed("", dc.Receiver)
	}
	return defaultSource
}

// The severities by rank, most severe first.
var severityRank = map[string]int{"sev1": 1, "critical": 1, "sev2": 2, "error": 2, "sev3": 3, "warning": 3, "sev4": 4, "info": 4}

var severityName = [...]string{1: "critical", 2: "error", 3: "warning", 4: "info"}

// severityOf is the event's severity: a fixed setting as it is; auto (or unset) is info for a test
// send, else the most severe severity label (SEV1–SEV4 or critical, error, warning, info, any
// case) of the firing alerts (of all of them only when none is firing), else error.
func severityOf(setting string, test bool, alerts []notify.Alert, keyed func(k, v string) string) string {
	if setting != "" && setting != severityAuto {
		return setting
	}
	if test {
		return "info"
	}
	anyFiring := false
	for _, a := range alerts {
		if a.Status == "firing" {
			anyFiring = true
			break
		}
	}
	best := 0
	for _, a := range alerts {
		if anyFiring && a.Status != "firing" {
			continue
		}
		// The label as the policy shows it: a protected severity maps to nothing (error).
		if r := severityRank[strings.ToLower(keyed("severity", a.Labels["severity"]))]; r > 0 && (best == 0 || r < best) {
			best = r
		}
	}
	if best == 0 {
		return "error"
	}
	return severityName[best]
}

// timestampOf is the earliest start of the firing alerts (of all of them when none is firing), RFC
// 3339 in UTC; "" without alerts.
func timestampOf(alerts []notify.Alert) string {
	anyFiring := false
	for _, a := range alerts {
		if a.Status == "firing" {
			anyFiring = true
			break
		}
	}
	var at time.Time
	for _, a := range alerts {
		if anyFiring && a.Status != "firing" {
			continue
		}
		if at.IsZero() || a.StartsAt.Before(at) {
			at = a.StartsAt
		}
	}
	if at.IsZero() {
		return ""
	}
	return at.UTC().Format(time.RFC3339)
}

// linksOf are the links of the first five alerts with a generator URL: each one's rule (once per
// URL) and its chart (the Alert Lens link), named after its alertname: the URLs through the policy,
// the alertname under its key before the fixed prefix.
func linksOf(alerts []notify.Alert, keyed func(k, v string) string) []wireLink {
	var out []wireLink
	seen := map[string]bool{}
	n := 0
	for _, a := range alerts {
		if n == maxLinkAlerts {
			break
		}
		if a.GeneratorURL == "" {
			continue
		}
		n++
		name := "alert"
		if v := a.Labels["alertname"]; v != "" {
			name = keyed("alertname", v)
		}
		if !seen[a.GeneratorURL] {
			seen[a.GeneratorURL] = true
			out = append(out, wireLink{Href: keyed("", a.GeneratorURL), Text: "Rule: " + name})
		}
		ta := templates.Alert{GeneratorURL: a.GeneratorURL, Fingerprint: a.Fingerprint, StartsAt: a.StartsAt}
		if a.EndsAt != nil {
			ta.EndsAt = *a.EndsAt
		}
		out = append(out, wireLink{Href: keyed("", templates.LensLink(&ta)), Text: "Chart: " + name})
	}
	return out
}
