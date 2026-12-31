package notify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The worker's side of the rate limits (#633, T16-015): the send log in the mark transaction
// (§4.4), the destination host and its repair (§4.6), and a digest job's render, pack and split
// (§4.5).

// limited reports whether the job's attempts take send tokens: notification jobs only, never a
// test send, a pipeline meta notification or a heartbeat send (#645: its schedule is its own).
func (r *job) limited() bool {
	return r.j.Kind == "notification" && r.n.GroupKey != MetaGroupKey && r.n.GroupKey != model.HeartbeatGroupKey
}

// rateLimit is the contact point's integration limit (nil: none).
func (r *job) rateLimit() *core.ContactPointRateLimit {
	var d struct {
		RateLimit *core.ContactPointRateLimit `json:"rateLimit"`
	}
	if json.Unmarshal(r.cp.Delivery, &d) != nil {
		return nil
	}
	return d.RateLimit
}

// causeAfterMute is the cause of a digest of messages that only tell alerts after a mute (model.Digest.Cause, ADR-0098).
const causeAfterMute = "after_mute"

// newFirstWait is how long a message after a mute lets a new one have the only token before it asks again.
const newFirstWait = time.Second

// sendToken runs the send log in the mark transaction (§4.4): while the limits are active (the
// activation row read FOR SHARE to COMMIT) one token of every log of the integration at the
// Postgres clock, or the wait until the next one (nothing taken). A repaired host is recorded
// first, at the contact point's version the run read.
func (r *job) sendToken(ctx context.Context, tx *store.OrgTx) (time.Duration, error) {
	w := r.w
	if r.hostRepair && r.host != "" {
		if err := tx.PutIntegrationHost(ctx, r.cp.ID, r.integ.UID, r.host, r.cp.Version); err != nil {
			return 0, err
		}
	}
	active, err := tx.LimitsActive(ctx)
	if err != nil {
		return 0, err
	}
	w.at(hookLimits, r.info)
	if !active {
		return 0, nil
	}
	now, err := tx.ClockNow(ctx)
	if err != nil {
		return 0, err
	}
	lim := Limits("s", r.cp.ID, r.integ.UID, r.rateLimit(), r.host, w.o.HostLimits)
	if len(lim) == 0 {
		return 0, nil
	}
	if r.j.AfterMute {
		// Half of a limit stays for new alerts, but one message can't be halved: a new one that waits for the token of the same log goes first.
		rl, host := r.rateLimit(), ""
		own := rl != nil && rl.Count == 1
		if r.host != "" && w.o.HostLimits[r.host].Count == 1 {
			host = r.host
		}
		if own || host != "" {
			if first, err := tx.NewWaitsForToken(ctx, r.cp.ID, r.integ.UID, own, host, MsgSendToken); err != nil || first {
				return newFirstWait, err
			}
		}
		lim = AfterMuteLimits(lim)
	}
	w.at(hookBuckets, r.info)
	ok, due, err := TakeAll(ctx, tx, lim, now, r.j.ClaimToken, false)
	if err != nil || ok {
		return 0, err
	}
	return max(due.Sub(now), time.Millisecond), nil
}

// holdToken finishes the run of a job held for a send token: no attempt was marked; it is due
// again at the token's return (never after its expires_at). With rows 0 it was at or past its
// expires_at on the database clock (or another worker holds it): it ends expired, unsent.
func (r *job) holdToken(ctx context.Context, rows int64) {
	if rows == 0 {
		r.expire(ctx, msgNotSent)
		return
	}
	r.w.m.sendHeld.WithLabelValues(r.integ.Kind).Inc()
	r.w.logger.Info("alerting_delivery_send_held", "org", r.org.String(), "job", r.j.ID.String(), "contact_point", r.cp.UID,
		"integration", r.integ.UID)
	r.hookFinalised(rows)
}

// lookupHost reads the integration's recorded destination host when host limits are configured
// (§4.6); without a current row the host is repaired from the settings and secrets.
func (r *job) lookupHost(ctx context.Context, tx *store.OrgTx) error {
	if len(r.w.o.HostLimits) == 0 || !r.limited() {
		return nil
	}
	h, ok, err := tx.IntegrationHost(ctx, r.cp.ID, r.integ.UID)
	if err != nil {
		return err
	}
	r.host, r.hostRepair = h, !ok
	return nil
}

// repairHost derives the destination host in the secrets' snapshot (§4.6): email from its
// settings; a URL integration through a second use of its URL secret (HostKey: url, or the push
// endpoint). A host that cannot be read
// fails the job (invalid integration settings); an unusable secret fails it as any send would.
func (r *job) repairHost(ctx context.Context, tx *store.OrgTx, permanent, retry *string) error {
	if !r.hostRepair {
		return nil
	}
	hf, ok := r.nt.(HostOf)
	if !ok {
		*permanent = msgSettings
		return errStop
	}
	var refs map[string]uuid.UUID
	if sf, ok := r.nt.(SecretFields); ok {
		var err error
		if refs, err = sf.SecretRefs(r.integ.Settings); err != nil {
			*permanent = msgSettings
			return errStop
		}
	}
	key := HostKey(r.nt)
	ref, hasURL := refs[key]
	if !hasURL {
		r.host = hf.HostOf(r.integ.Settings, nil)
	} else {
		p, err := r.w.o.Secrets.GetForUse(ctx, tx, ref, secrets.Owner{Table: "contact_points", ID: r.cp.ID, Field: r.integ.UID + "." + key})
		switch {
		case errors.Is(err, secrets.ErrNotFound), errors.Is(err, secrets.ErrBinding), errors.Is(err, secrets.ErrDisabled),
			errors.Is(err, secrets.ErrKEKUnavailable):
			*permanent = msgSecret
			return errStop
		case err != nil && ctx.Err() == nil:
			*retry = msgSecretStore
			return errStop
		case err != nil:
			return err
		}
		if err := secrets.UseAll([]secrets.Plain{p}, func(bs [][]byte) error {
			r.host = hf.HostOf(r.integ.Settings, map[string][]byte{key: bs[0]})
			return nil
		}); err != nil {
			*permanent = msgSecret
			return errStop
		}
	}
	if r.host == "" {
		*permanent = msgSettings
		return errStop
	}
	r.w.logger.Info("alerting_host_repaired", "org", r.org.String(), "contact_point", r.cp.UID, "integration", r.integ.UID)
	return nil
}

// repairHostSettings repairs the host of an integration without secrets from its settings alone;
// it reports whether the run goes on (a host that cannot be read fails the job).
func (r *job) repairHostSettings(ctx context.Context) bool {
	if !r.hostRepair {
		return true
	}
	if hf, ok := r.nt.(HostOf); ok {
		r.host = hf.HostOf(r.integ.Settings, nil)
	}
	if r.host == "" {
		r.finish(ctx, "failed", msgSettings, "")
		return false
	}
	return true
}

// overrides are the contact point's template overrides; false when they do not decode.
func (r *job) overrides() (model.TemplateOverrides, bool) {
	var tpl model.TemplateOverrides
	if len(r.cp.Templates) > 0 {
		if err := json.Unmarshal(r.cp.Templates, &tpl); err != nil {
			return tpl, false
		}
	}
	return tpl, true
}

// errSingle carries the outcome of a member sent alone through packDigest.
type errSingle struct{ o renderOutcome }

func (e *errSingle) Error() string { return fmt.Sprintf("notify: digest member render: %d", e.o) }

// renderDigest renders a digest job's body (§4.5): each member's title, text and HTML from one
// session over all of its alerts (the job's memoised policy, the contact point's overrides), then
// the pack: the members that fit composed, or member 1 alone as its single send would be. It
// records how many members the body carries and their alerts.
func (r *job) renderDigest(ctx context.Context, policy redact.Policy, groupID string) (RenderResult, []Alert, renderOutcome) {
	if policy == nil {
		return RenderResult{}, nil, renderPolicy
	}
	d := r.n.Digest
	if d.Short != "" {
		return r.renderShort(ctx, policy, groupID)
	}
	if len(d.Members) == 0 || len(d.Keys) != len(d.Members) {
		return RenderResult{}, nil, renderFailed
	}
	policy = &memoPolicy{p: policy, m: map[[2]string]string{}}
	tpl, ok := r.overrides()
	if !ok {
		return RenderResult{}, nil, renderFailed
	}
	ms := make([]memberOut, 0, len(d.Members))
	for i := range d.Members {
		m := d.Members[i]
		if m.Digest != nil {
			return RenderResult{}, nil, renderFailed // never nested
		}
		m.Alerts = leadFirst(r.nt, m.GroupKey, m.Alerts)
		in := model.RenderInput{Kind: r.integ.Kind, N: &m, Receiver: r.cp.Name, ExternalURL: r.w.o.PublicURL, Overrides: tpl, Library: r.lib,
			Diag: r.diag}
		var out model.RenderOutput
		var err error
		if sr, ok := r.w.o.Templates.(SessionRenderer); ok {
			var s model.RenderSession
			if s, err = sr.Session(in, policy); err == nil {
				out, err = s.Render(ctx, len(m.Alerts))
			}
		} else {
			out, err = r.w.o.Templates.Render(ctx, in, policy)
		}
		if o := outcomeOf(err); o != renderOK {
			return RenderResult{}, nil, o
		}
		ms = append(ms, memberOut{n: m, title: out.Title, text: out.Text, html: out.HTML, fallback: out.Fallback})
	}
	single := func() (RenderResult, []Alert, error) {
		// Member 1 alone is its own notification: its group's id, as its single send would carry
		// (#662: a push's tag groups one alert group's pushes).
		gid := groupID
		if r.groupIDOf != nil {
			var err error
			if gid, err = r.groupIDOf(d.Members[0].GroupKey); err != nil {
				return RenderResult{}, nil, &errSingle{renderFailed}
			}
		}
		res, sel, o := r.renderSelected(ctx, policy, gid, d.Members[0])
		if o != renderOK {
			return RenderResult{}, nil, &errSingle{o}
		}
		return res, sel[:min(max(res.Kept, 0), len(sel))], nil
	}
	dc := r.ctx(0)
	dc.Ctx = ctx
	pk, err := packDigest(ctx, r.nt, dc, policy, r.n, ms, groupID, single, r.digestFixed)
	if err != nil {
		var es *errSingle
		if errors.As(err, &es) {
			return RenderResult{}, nil, es.o
		}
		return RenderResult{}, nil, outcomeOf(err)
	}
	if len(pk.res.Body) > maxBody {
		r.oversize = pk.res.Body
		return RenderResult{}, nil, renderTooLarge
	}
	r.digestP, r.n.Digest.Sent = pk.p, pk.p
	r.digestAll = digestTop(r.n, ms[:pk.p]).Alerts
	if !pk.single && pk.res.Fallback == "" {
		for _, m := range ms[:pk.p] {
			if m.fallback != "" {
				pk.res.Fallback = m.fallback
				break
			}
		}
	}
	return pk.res, pk.alerts, renderOK
}

// uuidOf is the UUID of the first 16 bytes of SHA-256(prefix ‖ id).
func uuidOf(prefix string, id uuid.UUID) uuid.UUID {
	h := sha256.Sum256(append([]byte(prefix), id[:]...))
	var u uuid.UUID
	copy(u[:], h[:16])
	return u
}

// splitDigest is a digest's freeze (§4.5), in the transaction that stores its body: its sending
// row (and members) goes; when the body carries fewer than all members, the rest become a sealed,
// open remainder due now, with their original keys and one digest_split row each. The remainder's
// ids derive from the job's, so a replayed freeze writes nothing new. A body that is made anew (remade) has fewer alerts, so all of its members fit but for an own text
// that was changed meanwhile: the rest then gets ids of its own.
func (r *job) splitDigest(ctx context.Context, tx *store.OrgTx) error {
	if err := tx.DeleteDigestByJob(ctx, r.j.ID); err != nil {
		return err
	}
	d := r.n.Digest
	if r.digestP >= len(d.Members) {
		return nil
	}
	now, again := time.Now().UTC(), ""
	if r.remaking {
		again = d.Keys[r.digestP]
	}
	rem := store.Digest{ID: uuidOf("dr1"+again, r.j.ID), JobID: uuidOf("dj1"+again, r.j.ID), ContactPointID: r.j.ContactPointID, IntegrationUID: r.j.IntegrationUID,
		IntegrationIdx: r.j.IntegrationIdx, IntegrationKind: r.j.IntegrationKind, Cause: d.Cause, Host: d.Host, State: "open", Sealed: true,
		OpenedAt: now, DueAt: now}
	if err := tx.CreateDigest(ctx, rem, r.j.ClaimToken); err != nil {
		return err
	}
	for i := r.digestP; i < len(d.Members); i++ {
		key, err := hex.DecodeString(d.Keys[i])
		if err != nil || len(key) != 32 {
			return fmt.Errorf("notify: digest member key %d: %w", i, errors.Join(err, errors.New("not 32 bytes of hex")))
		}
		payload, err := json.Marshal(d.Members[i])
		if err != nil {
			return fmt.Errorf("notify: digest member %d: %w", i, err)
		}
		var lin *uuid.UUID // an owner member keeps its lineage in the remainder (#703)
		if l, ok := r.memberLineage[d.Keys[i]]; ok {
			lin = &l
		}
		seq, err := tx.AddDigestMemberOf(ctx, rem.ID, key, payload, now, lin)
		if err != nil {
			return err
		}
		if seq == 0 {
			continue
		}
		m := d.Members[i]
		gk := sha256.Sum256([]byte(m.GroupKey))
		if err := tx.InsertDeliveryDecision(ctx, store.DeliveryAttempt{JobID: rem.JobID, Status: "coalesced", Reason: "digest_split",
			ContactPointID: r.j.ContactPointID, IntegrationIdx: r.j.IntegrationIdx, IntegrationKind: r.j.IntegrationKind, GroupKey: gk[:],
			RouteID: m.RouteID, RoutePath: m.RoutePath, Fencing: r.j.ClaimToken}); err != nil {
			return err
		}
	}
	r.w.logger.Info("alerting_digest_split", "org", r.org.String(), "job", r.j.ID.String(), "sent", r.digestP, "remainder", len(d.Members)-r.digestP)
	return nil
}
