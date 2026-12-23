package notify

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The send gate of owner-of-origin routing (#703 §4.2, T16 §4.8.2, ADR-0083): owner work whose
// lineage an owner change superseded is refused at its mark (a plain job, run.go) or dropped at
// its digest's freeze (load.go), with no health outcome.

// The send gate's decision reason and the kinds of dash_alerting_delivery_superseded_total (#703).
const (
	reasonSuperseded = "superseded"
	supersededJob    = "job"
	supersededMember = "digest_member"
	// supersededNewer: an ordered job a newer one of its lane superseded (#754).
	supersededNewer = "newer"
)

// gateJitterMax bounds the jitter added to a gated row's pause hold (#703 §3.3): the held row polls
// every 30 s + jitter, so after a resume an older binary's wake missed it is claimed within ≈ 35 s.
const gateJitterMax = 5 * time.Second

// pauseWait is a paused rule's hold: the recheck, plus a jitter of at most gateJitterMax for a
// gated row (#703 §3.3), whose hold polls even after a resume an older binary's wake missed.
func (r *job) pauseWait() time.Duration {
	if !r.j.Gated {
		return r.pauseRecheck()
	}
	return r.pauseRecheck() + time.Duration(r.w.rand()*float64(gateJitterMax))
}

// supersededDecision is the decision row of owner work refused at the send gate (#703): attempt 0,
// expired, reason superseded; base names the group (a digest member's own).
func (r *job) supersededDecision(base store.DeliveryAttempt) store.DeliveryAttempt {
	d := base
	d.Status, d.Reason, d.Error, d.IntegrationKind = "expired", reasonSuperseded, msgSuperseded, r.j.IntegrationKind
	return d
}

// supersededJob finishes the run of a job the send gate refused (rows 1): counted and logged.
func (r *job) supersededJob(rows int64) {
	if rows > 0 {
		r.w.m.superseded.WithLabelValues(supersededJob).Inc()
		r.w.logger.Info("alerting_delivery_superseded", "org", r.org.String(), "job", r.j.ID.String(), "contact_point", r.j.ContactPointID.String(),
			"reason", msgSuperseded)
	}
	r.hookFinalised(rows)
}

// freezeGate is what a digest's send gate did in the freeze's transaction: the members dropped,
// and whether none was left (all: the job was superseded; rows is its finish's row count).
type freezeGate struct {
	dropped int
	all     bool
	rows    int64
}

// gateDigest is a digest's send gate at its freeze (#703 §4.2), first in the transaction that
// stores its body: the sending digest is locked (FOR UPDATE), then its owner members' lineages are
// read (not locked); the members of a superseded lineage are dropped from the job's notification,
// each with a superseded decision row, and the pause rules become the kept members' own. With none
// left the job is superseded and its digest deleted. Each attempt filters the payload as claimed.
func (r *job) gateDigest(ctx context.Context, tx *store.OrgTx) (freezeGate, error) {
	if r.origDigest == nil {
		r.origDigest, r.origRules = r.n.Digest, r.n.PauseCheckRules
	}
	r.n.Digest, r.n.PauseCheckRules, r.memberLineage = r.origDigest, r.origRules, nil
	digest, ok, err := tx.LockDigestByJob(ctx, r.j.ID)
	if err != nil || !ok {
		return freezeGate{}, err
	}
	ms, err := tx.DigestMemberLineages(ctx, digest)
	if err != nil || len(ms) == 0 {
		return freezeGate{}, err
	}
	gone := map[string]bool{}
	r.memberLineage = make(map[string]uuid.UUID, len(ms))
	for _, m := range ms {
		k := hex.EncodeToString(m.IdemKey)
		r.memberLineage[k] = m.Lineage
		if m.Superseded {
			gone[k] = true
		}
	}
	if len(gone) == 0 {
		return freezeGate{}, nil
	}
	d := *r.origDigest
	d.Members, d.Keys = nil, nil
	var g freezeGate
	for i, m := range r.origDigest.Members {
		if i < len(r.origDigest.Keys) && gone[r.origDigest.Keys[i]] {
			g.dropped++
			gk := sha256.Sum256([]byte(m.GroupKey))
			base := r.base
			base.GroupKey, base.RouteID, base.RoutePath = gk[:], m.RouteID, m.RoutePath
			if err := tx.InsertDeliveryDecision(ctx, r.supersededDecision(base)); err != nil {
				return freezeGate{}, err
			}
			continue
		}
		d.Members = append(d.Members, m)
		if i < len(r.origDigest.Keys) {
			d.Keys = append(d.Keys, r.origDigest.Keys[i])
		}
	}
	if len(d.Members) == 0 {
		g.all = true
		if g.rows, err = tx.SupersedeJob(ctx, r.j.ID, r.j.ClaimToken); err != nil {
			return g, err
		}
		if g.rows == 0 {
			return g, errStop // taken over: nothing of this freeze is written
		}
		return g, tx.DeleteDigestByJob(ctx, r.j.ID)
	}
	r.n.Digest, r.n.PauseCheckRules = &d, memberRules(d.Members)
	return g, nil
}

// memberRules are the rules whose pause holds a digest of ms: the members' own, or those of their alerts.
func memberRules(ms []Notification) *[]uuid.UUID {
	rules := []uuid.UUID{}
	for _, m := range ms {
		if m.PauseCheckRules != nil {
			rules = append(rules, *m.PauseCheckRules...)
			continue
		}
		for _, a := range m.Alerts {
			if a.RuleID != uuid.Nil {
				rules = append(rules, a.RuleID)
			}
		}
	}
	slices.SortFunc(rules, func(a, b uuid.UUID) int { return bytes.Compare(a[:], b[:]) })
	rules = slices.Compact(rules)
	return &rules
}
