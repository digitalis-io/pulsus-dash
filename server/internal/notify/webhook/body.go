package webhook

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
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
}

// errNoGroupID is a notification rendered without its group id (the worker always sets it).
var errNoGroupID = errors.New("webhook: the notification has no group id")

// zeroTime is the endsAt of a firing alert.
const zeroTime = "0001-01-01T00:00:00Z"

func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

// redactor applies the policy to every value; the first failure is kept and fails the render.
type redactor struct {
	p   redact.Policy
	err bool
}

func (r *redactor) value(key, v string) string {
	if r.err {
		return ""
	}
	out, err := r.p.Apply(key, v)
	if err != nil {
		r.err = true
		return ""
	}
	return out
}

// kv redacts a label or annotation map: each key passes the policy (as a value with no key name)
// and each value passes it under its original key name. Keys are taken in sorted original order;
// a redacted key equal to one already kept gets the first free suffix "#2", "#3", …, so two
// keys that mask alike are both kept and a resend renders the same bytes.
func (r *redactor) kv(m map[string]string) map[string]string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make(map[string]string, len(m))
	for _, k := range keys {
		nk := r.value("", k)
		if _, taken := out[nk]; taken {
			for i := 2; ; i++ {
				if _, taken := out[nk+"#"+strconv.Itoa(i)]; !taken {
					nk += "#" + strconv.Itoa(i)
					break
				}
			}
		}
		out[nk] = r.value(k, m[k])
	}
	return out
}

// Render builds the body once per job (§3.6): every string the body carries from the
// notification, the contact point or the configuration (label and annotation keys and values,
// receiver, externalURL, notificationReason, and each alert's generatorURL) passes the redaction
// policy first (T16-019). The fixed-format, service-generated values do not, so a tenant rule
// cannot break the wire format: the constant version, status and each alert's status (the enum
// firing or resolved), fingerprint (16 hex of labels_hash), the formatted times, the counts, the
// idempotency key (hex of the job key) and groupKey, which is rn.GroupID: the lowercase hex
// HMAC-SHA256 of the internal group key under the organisation's group key (stable per group,
// not guessable from low-entropy label values; the internal key embeds group label names and
// values, which a policy over the whole string could not mask per key). Any policy error fails
// with redact.ErrPolicy, and nothing is rendered. Alerts are ordered firing first, then by
// startsAt and fingerprint; maxAlerts keeps the first N and the 4 MiB limit drops from the end,
// both counted in truncatedAlerts.
// SelectAlerts keeps every alert (stub: the selection arrives in a later commit).
func (n *Notifier) SelectAlerts(rn *notify.Notification, _ *notify.DeliveryCtx) ([]notify.Alert, int) {
	return rn.Alerts, 0
}

// Render builds the body (stub wrapper over the #572 body).
func (n *Notifier) Render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) (notify.RenderResult, error) {
	b, err := n.render(rn, dc, policy)
	return notify.RenderResult{Body: b}, err
}

func (n *Notifier) render(rn *notify.RenderedNotification, dc *notify.DeliveryCtx, policy redact.Policy) ([]byte, error) {
	s, err := parse(dc.Settings)
	if err != nil {
		return nil, err
	}
	alerts := append([]notify.Alert(nil), rn.Alerts...)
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
	truncated := 0
	if s.MaxAlerts > 0 && len(alerts) > s.MaxAlerts {
		truncated = len(alerts) - s.MaxAlerts
		alerts = alerts[:s.MaxAlerts]
	}
	r := &redactor{p: policy}
	if rn.GroupID == "" {
		return nil, errNoGroupID
	}
	b := wireBody{Version: "4", GroupKey: rn.GroupID, Status: rn.Status, Receiver: r.value("", dc.Receiver),
		GroupLabels: r.kv(rn.GroupLabels), CommonLabels: r.kv(rn.CommonLabels), CommonAnnotations: r.kv(rn.CommonAnnotations),
		ExternalURL: r.value("", dc.PublicURL), IdempotencyKey: hex.EncodeToString(dc.IdemKey[:]), NotificationReason: r.value("", rn.Reason),
		Alerts: make([]wireAlert, 0, len(alerts))}
	for _, a := range alerts {
		ends := zeroTime
		if a.EndsAt != nil {
			ends = stamp(*a.EndsAt)
		}
		b.Alerts = append(b.Alerts, wireAlert{Status: a.Status, Labels: r.kv(a.Labels), Annotations: r.kv(a.Annotations),
			StartsAt: stamp(a.StartsAt), EndsAt: ends, GeneratorURL: r.value("", a.GeneratorURL), Fingerprint: a.Fingerprint})
	}
	if r.err {
		return nil, redact.ErrPolicy
	}
	for {
		b.TruncatedAlerts = truncated
		out, err := encode(&b)
		if err != nil {
			return nil, err
		}
		if len(out) <= maxBody || len(b.Alerts) == 0 {
			return out, nil
		}
		// Drop the alerts whose encoded size covers the excess (at least one), then re-encode.
		excess := len(out) - maxBody
		drop := 0
		for i := len(b.Alerts) - 1; i >= 0 && excess > 0; i-- {
			ab, err := json.Marshal(b.Alerts[i])
			if err != nil {
				return nil, err
			}
			excess -= len(ab) + 1
			drop++
		}
		b.Alerts = b.Alerts[:len(b.Alerts)-drop]
		truncated += drop
	}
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
