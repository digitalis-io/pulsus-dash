package webhook

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// maxBody is the largest body: alerts are dropped from the end (and counted in truncatedAlerts)
// until it fits.
const maxBody = 4 << 20

// wireAlert and wireBody are the v4-compatible body (wire/schemas/webhook-v4.schema.json): the
// struct fixes the field order and encoding/json sorts the maps.
type wireAlert struct {
	Status       string            `json:"status"`
	Labels       map[string]string `json:"labels"`
	Annotations  map[string]string `json:"annotations"`
	StartsAt     string            `json:"startsAt"`
	EndsAt       string            `json:"endsAt"`
	GeneratorURL string            `json:"generatorURL"`
	Fingerprint  string            `json:"fingerprint"`
	New          bool              `json:"new,omitempty"`
}

type wireBody struct {
	Version            string            `json:"version"`
	GroupKey           string            `json:"groupKey"`
	TruncatedAlerts    int               `json:"truncatedAlerts"`
	Status             string            `json:"status"`
	Receiver           string            `json:"receiver"`
	GroupLabels        map[string]string `json:"groupLabels"`
	CommonLabels       map[string]string `json:"commonLabels"`
	CommonAnnotations  map[string]string `json:"commonAnnotations"`
	ExternalURL        string            `json:"externalURL"`
	Alerts             []wireAlert       `json:"alerts"`
	IdempotencyKey     string            `json:"idempotencyKey"`
	NotificationReason string            `json:"notificationReason"`
	Title              string            `json:"title"`
	Message            string            `json:"message"`
}

// errNoGroupID is a notification rendered without its group id (the worker always sets it).
var errNoGroupID = errors.New("webhook: the notification has no group id")

// zeroTime is the endsAt of a firing alert.
const zeroTime = "0001-01-01T00:00:00Z"

func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

// SelectAlerts orders the alerts firing first, then by startsAt and fingerprint, and keeps the
// first maxAlerts (0: all); truncated counts the rest. Only when that cuts the list do the new alerts
// (New, #783) go first and those of paused rules (HeldRuleID) after the others that fire, so neither a
// known nor a held one is kept in place of a new one (#776). The templates render only these. A meta notification (#577) is never truncated: the
// watchdog already capped it at maxAlerts, and its lane records exactly the alerts it carries.
func (n *Notifier) SelectAlerts(rn *notify.Notification, dc *notify.DeliveryCtx) ([]notify.Alert, int) {
	alerts := append([]notify.Alert(nil), rn.Alerts...)
	if rn.GroupKey == notify.MetaGroupKey {
		return alerts, 0
	}
	sort.SliceStable(alerts, func(i, j int) bool {
		fi, fj := alerts[i].Status == "firing", alerts[j].Status == "firing"
		if fi != fj {
			return fi
		}
		if !alerts[i].StartsAt.Equal(alerts[j].StartsAt) {
			return alerts[i].StartsAt.Before(alerts[j].StartsAt)
		}
		return alerts[i].Fingerprint < alerts[j].Fingerprint
	})
	s, err := parse(dc.Settings)
	if err == nil && s.MaxAlerts > 0 && len(alerts) > s.MaxAlerts {
		rank := func(a *notify.Alert) int {
			switch {
			case a.Status != "firing":
				return 3
			case a.HeldRuleID != nil:
				return 2
			case !a.New:
				return 1
			}
			return 0
		}
		sort.SliceStable(alerts, func(i, j int) bool { return rank(&alerts[i]) < rank(&alerts[j]) })
		return alerts[:s.MaxAlerts], len(alerts) - s.MaxAlerts
	}
	return alerts, 0
}

// The round-8 reservations (§4.1): the worst-case escaped title (250 runes × 4 bytes × 6) and
// message (256 KiB × 6).
const (
	reserveTitle   = 250 * 4 * 6
	reserveMessage = 6 * (256 << 10)
	sizeRounds     = 7
)

// errTooLarge is a body that cannot fit even with no alert.
var errTooLarge = errors.New("webhook: the body does not fit")

// Render builds the body once per job (§3.6): every string the body carries from the
// notification, the contact point or the configuration (label and annotation keys and values,
// receiver, externalURL, notificationReason, and each alert's generatorURL) passes the redaction
// policy first (T16-019); title and message are the template engine's finished outputs, already
// redacted. The fixed-format, service-generated values do not, so a tenant rule cannot break the
// wire format: the constant version, status and each alert's status (the enum firing or
// resolved), fingerprint (16 hex of labels_hash), new, the formatted times, the counts, the
// idempotency key (hex of the job key) and groupKey, which is rn.GroupID: the lowercase hex
// HMAC-SHA256 of the internal group key under the organisation's group key. Any policy error
// fails with redact.ErrPolicy, and nothing is rendered. The alerts are rn.Alerts (SelectAlerts'
// order and maxAlerts, rn.Truncated dropped). A body over 4 MiB drops alerts from the end, each
// round rendering the title and message again over the alerts kept (rn.Rerender); after seven
// rounds the longest prefix that fits with the worst-case title and message is taken. Kept is the
// number of rn.Alerts the body carries (a prefix).
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	if _, err := parse(dc.Settings); err != nil {
		return notify.RenderResult{}, err
	}
	if rn.GroupID == "" {
		return notify.RenderResult{}, errNoGroupID
	}
	var perr error
	value := func(v string) string {
		if perr != nil {
			return ""
		}
		out, err := policy.Apply("", v)
		if err != nil {
			perr = redact.ErrPolicy
		}
		return out
	}
	kv := func(m map[string]string) map[string]string {
		if perr != nil {
			return nil
		}
		out, err := redact.Map(policy, m)
		if err != nil {
			perr = redact.ErrPolicy
		}
		return out
	}
	b := wireBody{Version: "4", GroupKey: rn.GroupID, Status: rn.Status, Receiver: value(dc.Receiver),
		GroupLabels: kv(rn.GroupLabels), CommonLabels: kv(rn.CommonLabels), CommonAnnotations: kv(rn.CommonAnnotations),
		ExternalURL: value(dc.PublicURL), IdempotencyKey: hex.EncodeToString(dc.IdemKey[:]), NotificationReason: value(rn.Reason),
		Title: rn.Title, Message: rn.Body, Alerts: make([]wireAlert, 0, len(rn.Alerts))}
	if rn.GroupFires {
		b.Status = "firing"
	}
	for _, a := range rn.Alerts {
		ends := zeroTime
		if a.EndsAt != nil {
			ends = stamp(*a.EndsAt)
		}
		b.Alerts = append(b.Alerts, wireAlert{Status: a.Status, Labels: kv(a.Labels), Annotations: kv(a.Annotations),
			StartsAt: stamp(a.StartsAt), EndsAt: ends, GeneratorURL: value(a.GeneratorURL), Fingerprint: a.Fingerprint, New: a.New})
	}
	if perr != nil {
		return notify.RenderResult{}, perr
	}
	all := b.Alerts
	truncated := rn.Truncated
	fallback := rn.Fallback
	// rerender sets the title and message for the first k alerts.
	rerender := func(k int) error {
		if rn.Rerender == nil {
			return nil
		}
		title, msg, fb, err := rn.Rerender(rn.Alerts[:k])
		if err != nil {
			return err
		}
		b.Title, b.Message, fallback = title, msg, fb
		return nil
	}
	for round := 1; ; round++ {
		b.TruncatedAlerts = truncated + len(all) - len(b.Alerts)
		out, err := encode(&b)
		if err != nil {
			return notify.RenderResult{}, err
		}
		if len(out) <= maxBody {
			return notify.RenderResult{Body: out, Fallback: fallback, Kept: len(b.Alerts)}, nil
		}
		if len(b.Alerts) == 0 {
			return notify.RenderResult{}, errTooLarge
		}
		if round > sizeRounds {
			break
		}
		// Drop the alerts whose encoded size covers the excess (at least one), then render the
		// title and message again over the alerts kept and re-encode.
		excess := len(out) - maxBody
		drop := 0
		for i := len(b.Alerts) - 1; i >= 0 && excess > 0; i-- {
			ab, err := encodeAlert(&b.Alerts[i])
			if err != nil {
				return notify.RenderResult{}, err
			}
			excess -= len(ab) + 1
			drop++
		}
		b.Alerts = b.Alerts[:len(b.Alerts)-drop]
		if err := rerender(len(b.Alerts)); err != nil {
			return notify.RenderResult{}, err
		}
	}
	// Round 8: the longest prefix that fits with the worst-case title and message.
	env := b
	env.Title, env.Message, env.Alerts = "", "", []wireAlert{}
	env.TruncatedAlerts = truncated + len(all)
	eb, err := encode(&env)
	if err != nil {
		return notify.RenderResult{}, err
	}
	total := len(eb) + reserveTitle + reserveMessage
	k := 0
	for ; k < len(b.Alerts); k++ {
		ab, err := encodeAlert(&b.Alerts[k])
		if err != nil {
			return notify.RenderResult{}, err
		}
		add := len(ab)
		if k > 0 {
			add++
		}
		if total+add > maxBody {
			break
		}
		total += add
	}
	b.Alerts = b.Alerts[:k]
	if err := rerender(k); err != nil {
		return notify.RenderResult{}, err
	}
	b.TruncatedAlerts = truncated + len(all) - k
	out, err := encode(&b)
	if err != nil {
		return notify.RenderResult{}, err
	}
	if len(out) > maxBody {
		return notify.RenderResult{}, errTooLarge
	}
	return notify.RenderResult{Body: out, Fallback: fallback, Kept: len(b.Alerts)}, nil
}

// encodeAlert is one alert as the body encodes it (no HTML escaping), for the size estimates.
func encodeAlert(a *wireAlert) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(a); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// encode marshals without HTML escaping and without the encoder's trailing newline.
func encode(b *wireBody) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(b); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}
