package notify

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// alertID is an alert's identity, as the dispatcher's: its key and the state it is or was active in.
type alertID struct{ key, state string }

func idOf(a *Alert) alertID { return alertID{a.Key, a.Labels["pulsus_state"]} }

// takeEnds adds to the job's notification the alert ends of the messages before it in its lane that were
// not delivered (#772, ADR-0086): once this one is, they are skipped, and no later message would tell those
// ends. It runs in the freeze's transaction, before the render, and reports how many alerts it added.
//
// It walks back from the previous message, and an end counts only if no later message lists the alert.
// It stops at a message that is frozen, which took over what was before it, and at one whose ends cannot be
// taken: delivered; or refused, expired or stuck, since its ends may be the reason, and a copy would then
// fail every page after it. PreviousInLane reads past the messages that only used up their attempts.
func (r *job) takeEnds(ctx context.Context, tx *store.OrgTx) (int, error) {
	if !r.inOrder() || !r.sendsResolved() {
		return 0, nil
	}
	seen := map[alertID]bool{}
	for i := range r.n.Alerts {
		seen[idOf(&r.n.Alerts[i])] = true
	}
	was := len(r.n.Alerts)
	for seq := *r.j.OrderSeq; ; {
		p, ok, err := tx.PreviousInLane(ctx, r.j.OrderKey, seq, msgStuck)
		if err != nil {
			return 0, err
		}
		if !ok || !p.Carries {
			break
		}
		var as []Alert
		if err := json.Unmarshal(p.Alerts, &as); err != nil {
			return 0, fmt.Errorf("notify: alerts of an earlier message: %w", err)
		}
		fires := map[alertID]bool{}
		for i := range as {
			if as[i].Status == "firing" {
				fires[idOf(&as[i])] = true
			}
		}
		for i := range as {
			if id := idOf(&as[i]); as[i].Key != "" && !seen[id] && !fires[id] {
				r.n.Alerts = append(r.n.Alerts, as[i])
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
	for _, a := range r.n.Alerts[was:] {
		keepShared(r.n.CommonLabels, a.Labels)
		keepShared(r.n.CommonAnnotations, a.Annotations)
	}
	return len(r.n.Alerts) - was, nil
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
