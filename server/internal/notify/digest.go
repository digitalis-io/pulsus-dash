package notify

import (
	"context"
	"errors"
	"fmt"
	"html"
	"strings"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
)

// A digest job's body (#633 §4.5): each member is rendered alone (its title, text and HTML over
// all of its alerts), then the members that fit untrimmed are composed into one message (C(S)),
// and the rest stay pending as a sealed remainder. Nothing is cut: a member that does not fit even
// alone is sent alone, as its single send would be.

// The composed message's limits: the template engine's per-output limits.
const (
	maxDigestText    = 256 << 10
	maxDigestHTML    = 1 << 20
	maxDigestRenders = 8
	digestTimeLayout = "2006-01-02 15:04:05"
)

// memberOut is one digest member's render: its notification (every alert) and the title, text,
// HTML and fallback code of its own session.
type memberOut struct {
	n                           Notification
	title, text, html, fallback string
}

// slackEscape escapes Slack's three control characters.
func slackEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(s)
}

// composeDigest is C(S) over ms (numbered 1 to p = len(ms)): the title "Digest: p
// notification(s)", the intro by cause, then each member's heading and text; for email the HTML
// of the same, each heading an <h3> before the member's HTML.
func composeDigest(kind string, d *model.Digest, ms []memberOut) (title, text, htm string) {
	p := len(ms)
	nn := "notifications"
	if p == 1 {
		nn = "notification"
	}
	title = fmt.Sprintf("Digest: %d %s", p, nn)
	span := d.From.UTC().Format(digestTimeLayout) + " to " + d.To.UTC().Format(digestTimeLayout) + " UTC."
	intro := fmt.Sprintf("%d %s held by a rate limit, %s", p, nn, span)
	if d.Cause == "schedule" {
		intro = fmt.Sprintf("%d %s collected for this digest, %s", p, nn, span)
	}
	var t, h strings.Builder
	t.WriteString(intro)
	email := kind == "email"
	if email {
		h.WriteString("<p>" + html.EscapeString(intro) + "</p>")
	}
	for i, m := range ms {
		head := fmt.Sprintf("[%d/%d] %s", i+1, p, m.title)
		t.WriteString("\n\n")
		if kind == "slack" {
			t.WriteString("*" + fmt.Sprintf("[%d/%d] %s", i+1, p, slackEscape(m.title)) + "*")
		} else {
			t.WriteString(head)
		}
		t.WriteString("\n" + m.text)
		if email {
			h.WriteString("<h3>" + html.EscapeString(head) + "</h3>" + m.html)
		}
	}
	return title, t.String(), h.String()
}

// packed is a digest's packing: p members sent (the first p), the body and the alerts it carries,
// whether member 1 went alone as its single send, and the notifier renders spent.
type packed struct {
	p       int
	res     RenderResult
	alerts  []Alert
	single  bool
	renders int
}

// digestTop is the composed notification of ms: top's header, the members' alerts in order, firing
// when any member fires.
func digestTop(top Notification, ms []memberOut) Notification {
	n := top
	n.Alerts = nil
	n.Status = "resolved"
	for _, m := range ms {
		n.Alerts = append(n.Alerts, m.n.Alerts...)
		if m.n.Status == "firing" {
			n.Status = "firing"
		}
	}
	if n.Alerts == nil {
		n.Alerts = []Alert{}
	}
	return n
}

// errDigestRefit is a preview's fixed digest prefix that no longer fits (#709).
var errDigestRefit = errors.New("notify: the digest's sent members no longer fit")

// errNotFit is a composition the notifier could not encode whole.
var errNotFit = errors.New("notify: the digest does not fit")

// packDigest chooses how many of ms one send carries (#633 §4.5): when member 1 does not fit even
// alone (its alert selection drops alerts, or its one-member body is trimmed or cut) it is sent
// alone through single; otherwise p is the largest k with every member of 1..k fitting and fit(k):
// the selection of their alerts drops nothing, the composed text and HTML are within the template
// limits, and the notifier encodes the composition whole. The cheap checks bound k first; then at
// most 8 notifier renders confirm it or binary-search below it.
//
// fixed is a preview's recovered prefix (#709; not yet implemented: ignored).
func packDigest(ctx context.Context, nt Notifier, dc *DeliveryCtx, policy redact.Policy, top Notification, ms []memberOut, groupID string,
	single func() (RenderResult, []Alert, error), fixed int) (packed, error) {
	_ = fixed
	if len(ms) == 0 || top.Digest == nil {
		return packed{}, errors.New("notify: a digest without members")
	}
	if err := ctx.Err(); err != nil {
		return packed{}, err
	}
	sel, _ := nt.(AlertSelector)
	drops := func(n Notification) bool {
		if sel == nil {
			return false
		}
		kept, trunc := sel.SelectAlerts(&n, dc)
		return trunc > 0 || len(kept) < len(n.Alerts)
	}
	renders := 0
	render := func(k int) (RenderResult, error) {
		renders++
		title, text, htm := composeDigest(nt.Kind(), top.Digest, ms[:k])
		n := digestTop(top, ms[:k])
		res, err := nt.Render(&RenderedNotification{Notification: n, Title: title, Body: text, HTML: htm, GroupID: groupID}, dc, policy)
		switch {
		case err != nil && outcomeOf(err) != renderFailed:
			return RenderResult{}, err
		case err != nil, res.Kept < len(n.Alerts), res.Cut:
			return RenderResult{}, errNotFit
		}
		return res, nil
	}
	alone := func() (packed, error) {
		res, alerts, err := single()
		if err != nil {
			return packed{}, err
		}
		return packed{p: 1, res: res, alerts: alerts, single: true, renders: renders + 1}, nil
	}
	if drops(ms[0].n) {
		return alone()
	}
	best, err := render(1)
	switch {
	case errors.Is(err, errNotFit):
		return alone()
	case err != nil:
		return packed{}, err
	}
	bestK := 1
	// The cheap bound: no member of 1..k trimmed by the selection, the selection of their alerts
	// dropping nothing, and the composed text and HTML within the limits (each monotone in k).
	hi := 1
	for k := 2; k <= len(ms); k++ {
		if drops(ms[k-1].n) || drops(digestTop(top, ms[:k])) {
			break
		}
		_, text, htm := composeDigest(nt.Kind(), top.Digest, ms[:k])
		if len(text) > maxDigestText || len(htm) > maxDigestHTML {
			break
		}
		hi = k
	}
	done := func() packed {
		return packed{p: bestK, res: best, alerts: digestTop(top, ms[:bestK]).Alerts, renders: renders}
	}
	if hi == 1 {
		return done(), nil
	}
	res, err := render(hi)
	switch {
	case err == nil:
		best, bestK = res, hi
		return done(), nil
	case !errors.Is(err, errNotFit):
		return packed{}, err
	}
	for lo, up := bestK, hi; up-lo > 1 && renders < maxDigestRenders; {
		mid := (lo + up) / 2
		res, err := render(mid)
		switch {
		case err == nil:
			best, bestK, lo = res, mid, mid
		case errors.Is(err, errNotFit):
			up = mid
		default:
			return packed{}, err
		}
	}
	return done(), nil
}

// dedupeAlerts keeps the last of the alerts sharing a key and start: a digest body that carries one
// alert's firing and, from a later member, its resolution records it once, as last sent.
func dedupeAlerts(as []Alert) []Alert {
	type id struct {
		key   string
		start int64
	}
	last := map[id]int{}
	for i, a := range as {
		last[id{a.Key, a.StartsAt.UnixMilli()}] = i
	}
	out := make([]Alert, 0, len(last))
	for i, a := range as {
		if last[id{a.Key, a.StartsAt.UnixMilli()}] == i {
			out = append(out, a)
		}
	}
	return out
}
