package notify

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// MemberRender is one digest member as the tests render it: its notification and its title, text
// and HTML.
type MemberRender struct {
	N                 Notification
	Title, Text, HTML string
}

func outs(ms []MemberRender) []memberOut {
	out := make([]memberOut, 0, len(ms))
	for _, m := range ms {
		out = append(out, memberOut{n: m.N, title: m.Title, text: m.Text, html: m.HTML})
	}
	return out
}

// ComposeDigest is C(S) over every member of ms.
func ComposeDigest(kind string, d *model.Digest, ms []MemberRender) (title, text, html string) {
	return composeDigest(kind, d, outs(ms))
}

// identity is a policy that changes nothing.
type identity struct{}

func (identity) Apply(_, v string) (string, error) { return v, nil }

var _ redact.Policy = identity{}

// PackDigest packs ms for nt with settings under the identity policy: the members sent, the body,
// whether member 1 went alone (its single send's body) and the notifier renders spent.
func PackDigest(nt Notifier, settings json.RawMessage, d *model.Digest, ms []MemberRender) (p int, body []byte, single bool, renders int, err error) {
	top := Notification{V: 1, GroupKey: model.DigestGroupKeyPrefix + "cp|hook", Status: "firing", RouteID: "digest", Reason: "digest",
		RoutePath: []string{"digest"}, GroupLabels: map[string]string{}, Digest: d}
	dc := &DeliveryCtx{Ctx: context.Background(), Settings: settings, Receiver: "cp", PublicURL: "https://dash.example.test"}
	one := func() (RenderResult, []Alert, error) {
		m := ms[0]
		sel := m.N
		if s, ok := nt.(AlertSelector); ok {
			sel.Alerts, _ = s.SelectAlerts(&m.N, dc)
		}
		res, err := nt.Render(&RenderedNotification{Notification: sel, Title: m.Title, Body: m.Text, HTML: m.HTML, GroupID: "g",
			Rerender: func(kept []Alert) (string, string, string, error) { return m.Title, m.Text, "", nil }}, dc, identity{})
		return res, sel.Alerts, err
	}
	pk, err := packDigest(context.Background(), nt, dc, identity{}, top, outs(ms), "g", one, 0)
	return pk.p, pk.res.Body, pk.single, pk.renders, err
}

// PackDigestFixed is PackDigest of a preview's recovered prefix (#709): ms are the members sent,
// fixed their number.
func PackDigestFixed(nt Notifier, settings json.RawMessage, d *model.Digest, ms []MemberRender, fixed int) (p int, body []byte, err error) {
	top := Notification{V: 1, GroupKey: model.DigestGroupKeyPrefix + "cp|hook", Status: "firing", RouteID: "digest", Reason: "digest",
		RoutePath: []string{"digest"}, GroupLabels: map[string]string{}, Digest: d}
	dc := &DeliveryCtx{Ctx: context.Background(), Settings: settings, Receiver: "cp", PublicURL: "https://dash.example.test"}
	one := func() (RenderResult, []Alert, error) { return RenderResult{}, nil, errors.New("single") }
	pk, err := packDigest(context.Background(), nt, dc, identity{}, top, outs(ms), "g", one, fixed)
	return pk.p, pk.res.Body, err
}

// ErrDigestRefit is errDigestRefit.
var ErrDigestRefit = errDigestRefit

// LeadFirst is leadFirst.
func LeadFirst(nt Notifier, groupKey string, alerts []Alert) []Alert {
	return leadFirst(nt, groupKey, alerts)
}
