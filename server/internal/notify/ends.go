package notify

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// alertID is an alert's identity, as the dispatcher's: its key and the state it is or was active in.
type alertID struct{ key, state string }

func idOf(a *Alert) alertID { return alertID{a.Key, a.Labels["pulsus_state"]} }

// refOf names an alert in its state from its start.
func refOf(a *Alert) AlertRef {
	return AlertRef{Key: a.Key, State: a.Labels["pulsus_state"], StartsAt: a.StartsAt.UTC()}
}

// takeOver adds to the job's notification what only the messages before it in its lane tell that were not
// delivered (#772, ADR-0086): once this one is, they are skipped, and no later message would tell it. That
// is the end of an alert, if the contact point sends ends, and an alert that still fires but that an
// inhibition rule mutes (Carried): the dispatcher counts it as told and leaves it out. It runs in the
// freeze's transaction, before the render, and reports how many alerts it added.
//
// It walks back from the previous message. An end counts only if no later message lists the alert. The walk
// stops at a message that is frozen, which took over what was before it, and at one from which nothing can
// be taken: delivered; or refused, expired or stuck, since its alerts may be the reason, and a copy would
// then fail every page after it. PreviousInLane reads past the messages that failed without a refusal, and
// never reads a refused one that has an own part (sendAgain): that stands for it.
//
// What it added is in Took, stored with the payload: if the receiver refuses the message, it is sent again
// without it (sendAgain). That own part takes over nothing.
func (r *job) takeOver(ctx context.Context, tx *store.OrgTx) (int, error) {
	if !r.inOrder() || r.n.Alone {
		return 0, nil
	}
	ends := r.sendsResolved()
	seen := map[alertID]bool{}
	for i := range r.n.Alerts {
		seen[idOf(&r.n.Alerts[i])] = true
	}
	muted := map[AlertRef]bool{}
	for _, c := range r.n.Carried {
		if !seen[alertID{c.Key, c.State}] {
			c.StartsAt = c.StartsAt.UTC()
			muted[c] = true
		}
	}
	var firing, ended []Alert // taken over
	var from []TookRef        // of ended
	for seq := *r.j.OrderSeq; ; {
		p, ok, err := tx.PreviousInLane(ctx, r.j.OrderKey, seq, msgStuck)
		if err != nil {
			return 0, err
		}
		if !ok || !p.Carries {
			break
		}
		var as []Alert
		var passed [][2]string
		if err := json.Unmarshal(p.Alerts, &as); err != nil {
			return 0, fmt.Errorf("notify: alerts of an earlier message: %w", err)
		}
		if err := json.Unmarshal(p.Passed, &passed); err != nil {
			return 0, fmt.Errorf("notify: alerts of failed messages: %w", err)
		}
		for _, id := range passed {
			seen[alertID{id[0], id[1]}] = true
		}
		var took []TookRef // what p took over itself, if it is frozen
		if err := json.Unmarshal(p.Took, &took); err != nil {
			return 0, fmt.Errorf("notify: alerts that an earlier message took over: %w", err)
		}
		fires := map[alertID]bool{}
		for i := range as {
			if as[i].Status == "firing" {
				fires[idOf(&as[i])] = true
			}
		}
		for i := range as {
			a, id := as[i], idOf(&as[i])
			switch ref := refOf(&a); {
			case a.Key == "":
			case a.Status == "firing" && muted[ref]:
				delete(muted, ref)
				if err := r.stillFires(ctx, tx, &a); err != nil {
					return 0, err
				}
				firing = append(firing, a)
			case a.Status != "firing" && ends && !seen[id] && !fires[id]:
				ended = append(ended, a)
				t := TookRef{AlertRef: refOf(&a), Seq: p.Seq, At: p.CreatedAt.UTC()}
				if i := slices.IndexFunc(took, func(x TookRef) bool { x.StartsAt = x.StartsAt.UTC(); return x.AlertRef == t.AlertRef && x.Seq > 0 }); i >= 0 {
					t = took[i]
				}
				from = append(from, t)
			}
		}
		for i := range as {
			seen[idOf(&as[i])] = true
		}
		if p.Frozen {
			break
		}
		seq = p.Seq
	}
	for _, a := range slices.Concat(firing, ended) {
		keepShared(r.n.CommonLabels, a.Labels)
		keepShared(r.n.CommonAnnotations, a.Annotations)
	}
	for _, a := range firing { // it still fires by this message
		r.n.Took = append(r.n.Took, TookRef{AlertRef: refOf(&a), Seq: *r.j.OrderSeq, At: r.j.CreatedAt.UTC()})
	}
	r.n.Took = append(r.n.Took, from...)
	if len(firing) > 0 {
		// Before the ended ones, as the dispatcher lists them: a long message is cut from its end.
		at := slices.IndexFunc(r.n.Alerts, func(a Alert) bool { return a.Status != "firing" })
		if at < 0 {
			at = len(r.n.Alerts)
		}
		r.n.Alerts, r.n.Status = slices.Insert(r.n.Alerts, at, firing...), "firing"
	}
	r.n.Alerts = append(r.n.Alerts, ended...)
	return len(firing) + len(ended), nil
}

// stillFires prepares a firing alert that is taken over: it is held if its rule is paused now, as the
// dispatcher lists the alert of a paused rule, and then not new; otherwise it keeps its mark (#783).
func (r *job) stillFires(ctx context.Context, tx *store.OrgTx, a *Alert) error {
	key, err := hex.DecodeString(a.Key)
	if err != nil || len(key) != alertKeyLen {
		return fmt.Errorf("notify: an earlier message's alert key %q", a.Key)
	}
	rule := uuid.UUID(key[:16])
	paused, err := tx.RulePausedForMark(ctx, rule)
	if err != nil {
		return err
	}
	a.RuleID, a.HeldRuleID = rule, nil
	if paused {
		a.RuleID, a.HeldRuleID, a.New = uuid.UUID{}, &rule, false
	}
	return nil
}

// keepShared drops from common each pair that of does not have.
func keepShared(common, of map[string]string) {
	maps.DeleteFunc(common, func(k, v string) bool {
		w, ok := of[k]
		return !ok || w != v
	})
}

// sendsResolved is the contact point's sendResolved (on unless it is false, T16-014).
func (r *job) sendsResolved() bool {
	var d struct {
		SendResolved *bool `json:"sendResolved"`
	}
	return json.Unmarshal(r.cp.Delivery, &d) == nil && (d.SendResolved == nil || *d.SendResolved)
}

// ownPart is n as it was decided, without the alerts it took over (#790): the others, their status, and the labels
// and annotations they share. It is marked Alone, so it takes over nothing itself.
func ownPart(n Notification) Notification {
	took := make(map[AlertRef]bool, len(n.Took))
	for _, t := range n.Took {
		t.StartsAt = t.StartsAt.UTC()
		took[t.AlertRef] = true
	}
	all := n.Alerts
	n.Alerts, n.Status, n.Took, n.Alone = make([]Alert, 0, len(all)), "resolved", nil, true
	for i := range all {
		if took[refOf(&all[i])] {
			continue
		}
		n.Alerts = append(n.Alerts, all[i])
		if all[i].Status == "firing" {
			n.Status = "firing"
		}
	}
	shareAgain(&n)
	return n
}

// shareAgain sets the common labels and annotations of n to those that its alerts share.
func shareAgain(n *Notification) {
	n.CommonLabels, n.CommonAnnotations = map[string]string{}, map[string]string{}
	if len(n.Alerts) > 0 {
		maps.Copy(n.CommonLabels, n.Alerts[0].Labels)
		maps.Copy(n.CommonAnnotations, n.Alerts[0].Annotations)
	}
	for i := range n.Alerts {
		keepShared(n.CommonLabels, n.Alerts[i].Labels)
		keepShared(n.CommonAnnotations, n.Alerts[i].Annotations)
	}
}

// sendAgain queues the own part of the job's message, which the receiver has refused, in the transaction that
// ends the job (#790, ADR-0086 §7): a new job, so with a key of its own, at the same place in the lane. The
// earlier messages, which this one passed, are due now and go first, unless they wait for something other
// than the receiver. Its created_at is just after the refused job's, so the history has it before the later
// messages; stuck counts its age from there. It is AfterMute if the refused one is; if that isn't, the earlier ones aren't any more either, since it passed them. It returns the
// new job's id, or a zero one when the own part exists already.
// A digest is sent again in its short form (#806).
func (r *job) sendAgain(ctx context.Context, tx *store.OrgTx, o Outcome) (uuid.UUID, error) {
	if r.n.Digest != nil {
		return r.sendShort(ctx, tx, o)
	}
	payload, err := json.Marshal(ownPart(r.n))
	if err != nil {
		return uuid.UUID{}, fmt.Errorf("notify: a refused message's own part: %w", err)
	}
	own := r.next("alone1", "oa1", payload)
	n, err := tx.EnqueueInLane(ctx, []store.LaneJob{{NewDeliveryJob: own, Seq: *r.j.OrderSeq, CreatedAt: r.j.CreatedAt.Add(time.Microsecond)}})
	if err != nil || n == 0 {
		return uuid.UUID{}, err
	}
	_, err = tx.WakeEarlierInLane(ctx, r.j.OrderKey, *r.j.OrderSeq, !r.j.AfterMute, msgSendToken, []string{msgRulePaused, msgSendToken, msgStuck})
	return own.ID, err
}
