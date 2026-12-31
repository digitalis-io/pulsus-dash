package notify

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"maps"
	"slices"
	"strings"
	"unicode"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// A digest that its receiver refused for its content or size is sent once more in a short form (#806, T16-015).

// shortAlerts is the most alerts of a webhook's short form, whose body then stays under 64 KiB; shortWhere the bytes of a line for
// the values of the group's labels.
const shortAlerts, shortWhere = 140, 40

// short reports whether the job is a short form.
func (r *job) short() bool { return r.n.Digest != nil && r.n.Digest.Short != "" }

// sendShort queues the short form of the refused digest's body, in the transaction that ends the job
// (finalise): of one with two or more notifications in its body, as its freeze recorded (Sent). Owner-of-origin work (gated) is
// left out: the members' lineages are gone with the digest.
func (r *job) sendShort(ctx context.Context, tx *store.OrgTx, o Outcome) (uuid.UUID, error) {
	n, d := r.n, *r.n.Digest
	n.Digest, d.Members, d.Keys, d.Short = &d, d.Members[:d.Sent], d.Keys[:d.Sent], strings.TrimPrefix(o.Error, "send failed: ")
	payload, err := json.Marshal(n)
	if err != nil {
		return uuid.UUID{}, fmt.Errorf("notify: a digest's short form: %w", err)
	}
	short := r.next("short1", "ds1", payload)
	_, err = tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{short})
	return short.ID, err
}

// plainText is the value of key as a short form shows it: redacted, then whatever is no letter, digit or one of a few signs, which
// may be what the receiver refused, is a "?"; at most most bytes. A policy that fails sets bad.
func plainText(p redact.Policy, key, value string, most int, bad *error) string {
	v, err := p.Apply(key, value)
	*bad = errors.Join(*bad, err)
	v = strings.Map(func(c rune) rune {
		if c > 0xFFFF || !unicode.In(c, unicode.L, unicode.M, unicode.N) && !strings.ContainsRune(" -_./:()%", c) {
			return '?'
		}
		return c
	}, v)
	return strings.ToValidUTF8(v[:min(len(v), most)], "")
}

// plainShort is a as a short form has it: its name and severity, no other labels and no annotations.
func (r *job) plainShort(p redact.Policy, a Alert, bad *error) Alert {
	l := map[string]string{model.AlertNameLabel: plainText(p, model.AlertNameLabel, a.Labels[model.AlertNameLabel], 60, bad),
		"severity": plainText(p, "severity", a.Labels["severity"], 16, bad)}
	if r.integ.Kind != "webhook" {
		l["pulsus_state"], a.GeneratorURL = a.Labels["pulsus_state"], "" // a card's colour, no buttons
	}
	a.Labels, a.Annotations = l, nil
	return a
}

// renderShort renders a short form: a fixed text with a line for each notification, never an own template; a webhook also gets the
// alerts, the ended ones first. It returns the alerts that the body identifies.
func (r *job) renderShort(ctx context.Context, p redact.Policy, groupID string) (RenderResult, []Alert, renderOutcome) {
	link, bad := p.Apply("", r.w.o.PublicURL)
	if link != "" {
		link = " Details: " + link + "/alerting"
	}
	text := "The receiver refused the full digest (" + r.n.Digest.Short + "), so this is a short one." + link + "\n"
	var all, named []Alert // named: a line says all of a notification with one alert
	for i, m := range r.n.Digest.Members {
		where := ""
		for _, k := range slices.Sorted(maps.Keys(m.GroupLabels)) {
			if k != model.AlertNameLabel && k != "severity" {
				where += " " + plainText(p, k, m.GroupLabels[k], shortWhere, &bad)
			}
		}
		lead := r.plainShort(p, m.Alerts[max(model.LeadAlert(m.Alerts), 0)], &bad).Labels
		ended := len(slices.DeleteFunc(slices.Clone(m.Alerts), func(a Alert) bool { return a.Status == "firing" }))
		text += fmt.Sprintf("\n[%d] %d firing, %d ended: %s %s%s", i+1, len(m.Alerts)-ended, ended, lead[model.AlertNameLabel], lead["severity"],
			strings.ToValidUTF8(where[:min(len(where), shortWhere)], ""))
		if all = append(all, m.Alerts...); len(m.Alerts) == 1 {
			named = append(named, m.Alerts...)
		}
	}
	all = dedupeAlerts(all)
	slices.SortStableFunc(all, func(a, b Alert) int { return strings.Compare(b.Status, a.Status) }) // resolved, firing
	dc, n, listed := r.ctx(0), r.n, all
	dc.Ctx, n.Alerts, n.Status, r.digestP = ctx, all, all[len(all)-1].Status, len(r.n.Digest.Members)
	if s, ok := r.nt.(AlertSelector); ok && r.integ.Kind == "webhook" {
		kept, _ := s.SelectAlerts(&n, dc) // its maxAlerts
		listed = all[:min(len(kept), shortAlerts)]
		named = listed
	}
	r.digestAll = all
	n.Alerts = slices.Clone(listed)
	for i, a := range n.Alerts {
		n.Alerts[i] = r.plainShort(p, a, &bad)
	}
	if bad != nil {
		return RenderResult{}, nil, renderPolicy
	}
	title, _, _ := composeDigest(r.integ.Kind, r.n.Digest, make([]memberOut, len(r.n.Digest.Members)))
	res, err := r.nt.Render(&RenderedNotification{Notification: n, Title: title + " (short)", Body: text,
		HTML: "<pre>" + html.EscapeString(text) + "</pre>", GroupID: groupID, Truncated: len(all) - len(n.Alerts)}, dc, p)
	return res, named, outcomeOf(err)
}
