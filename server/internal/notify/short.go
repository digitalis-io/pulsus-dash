package notify

import (
	"context"
	"crypto/sha256"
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

// remade reports whether the job is a digest whose body is made anew before a send when newer messages make some of it old (freshDigest): a short form, or one of messages
// after a mute, which waits behind those of new alerts and may say by then what is no longer true (ADR-0098).
func (r *job) remade() bool {
	return r.short() || r.n.Digest != nil && r.n.Digest.Cause == causeAfterMute
}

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
	id := uuidOf("ds1", r.j.ID)
	_, err = tx.EnqueueDeliveryJobs(ctx, []store.NewDeliveryJob{{ID: id, IdemKey: sha256.Sum256(append([]byte("short1"), r.j.IdemKey[:]...)),
		ContactPointID: r.j.ContactPointID, IntegrationUID: r.j.IntegrationUID, IntegrationIdx: r.j.IntegrationIdx, IntegrationKind: r.j.IntegrationKind,
		Kind: r.j.Kind, MaxAttempts: r.j.MaxAttempts, TimeoutMs: r.j.TimeoutMs, ExpiresAt: r.j.ExpiresAt, Fencing: r.j.Fencing, Payload: payload, AfterMute: r.j.AfterMute}})
	return id, err
}

// freshDigest is the guard of such a digest (remade) before each send, so that an old "A fires" is never the last word. What newer messages
// of its groups make old goes, whether they were delivered or still wait (ToldNewer): an alert that fires if there is any such message, since
// that one lists what fires (after a mute only if the newest doesn't have it), and an ended one if one names it. If something goes, the body is made anew from what is left, also on
// a retry: the exception to ADR-0074 §4. Only the rules of what is left can hold it. With nothing left the job is superseded. When the
// messages can't be read, the send is put off for stuckPark.
func (r *job) freshDigest(ctx context.Context) bool {
	lctx, cancel := context.WithTimeout(ctx, newLookupLimit)
	defer cancel()
	var gone map[[2]int]bool
	if err := r.w.o.DB.TxWith(lctx, r.org, store.TxOptions{RollbackLimit: newLookupCleanup}, func(ctx context.Context, tx *store.OrgTx) (err error) {
		if err = tx.SetStatementTimeout(ctx, newLookupStatement); err == nil {
			gone, err = tx.ToldNewer(ctx, r.j.ID)
		}
		return err
	}); err != nil {
		r.w.logger.Warn("alerting_digest_short_failed", "org", r.org.String(), "job", r.j.ID.String(), "error", err.Error())
		r.retry(ctx, stuckPark, "newer messages could not be read")
		return false
	}
	was, d := *r.n.Digest, r.n.Digest
	if r.j.Body != nil && !r.short() {
		was.Members, was.Keys = was.Members[:was.Sent], was.Keys[:was.Sent] // the rest went into a digest of its own (splitDigest)
	}
	d.Members, d.Keys = nil, nil
	for i, m := range was.Members {
		for k := len(m.Alerts) - 1; k >= 0; k-- {
			if gone[[2]int{i, k}] {
				r.remaking = r.remaking || r.j.Body != nil
				m.Alerts, r.j.Body = slices.Delete(m.Alerts, k, k+1), nil
			}
		}
		if len(m.Alerts) == 0 {
			continue
		}
		if m.Status == "firing" && !slices.ContainsFunc(m.Alerts, func(a Alert) bool { return a.Status == "firing" }) {
			m.Status = "resolved"
		}
		d.Members, d.Keys = append(d.Members, m), append(d.Keys, was.Keys[i])
	}
	r.n.PauseCheckRules = memberRules(d.Members)
	if len(d.Members) > 0 {
		return true
	}
	var rows int64
	_ = r.tx(ctx, func(ctx context.Context, tx *store.OrgTx) (err error) {
		if rows, err = tx.SupersedeByNewer(ctx, r.j.ID, r.j.ClaimToken); err != nil || rows == 0 {
			return err
		}
		if err := tx.DeleteDigestByJob(ctx, r.j.ID); err != nil {
			return err
		}
		return tx.InsertDeliveryDecision(ctx, r.newerDecision())
	})
	r.supersededByNewer(rows)
	return false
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

// recordRemade writes to the history what the last stored body of such a digest (remade) said, in the transaction that ends the job: a body that
// was made anew before it was sent must not leave its alerts there.
func (r *job) recordRemade(ctx context.Context, tx *store.OrgTx) error {
	var fj store.FrozenJob
	if json.Unmarshal(r.n.Digest.Says, &fj) != nil {
		return nil // an alert without a key (an older dispatcher's): the history records none
	}
	return tx.FreezeMembership(ctx, r.j.ID, fj)
}

// renderShort renders a short form: a fixed text with a line for each notification, never an own template; a webhook also gets the
// alerts, the ended ones first. It returns the alerts that the body identifies, and notes them in Says.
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
	if fj, ok := frozenJob(&n, named, r.integ.Kind); ok {
		r.n.Digest.Says, _ = json.Marshal(fj)
	}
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
