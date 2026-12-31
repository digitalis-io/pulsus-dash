package notify

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/notify/model"
	"github.com/digitalis-io/pulsus-dash/server/internal/redact"
	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// load reads the contact point and its integration, renders and stores the body when the job has
// none, and fetches the integration's secrets. It reports whether the run goes on; otherwise the
// job's outcome is written (or the claim left to expire).
//
// A job with a body reads the contact point, then the secrets with the settings they are used
// with in one REPEATABLE READ snapshot (#574). A job without one, of a kind with secrets, takes
// that snapshot first, then renders from one statement that reads the contact point and the
// library together (#628 §4.1), checked against the snapshot's contact point version before the
// body is stored: a save between them takes the snapshot again once, and a second one releases
// the claim (no attempt counted), so a body never pairs with settings, secrets or a library it
// was not rendered with. A kind without secrets renders from that statement alone.
func (r *job) load(ctx context.Context) bool {
	// The notifier's organisation secrets (#662: the VAPID key), created on first use in their own
	// transactions.
	if !r.ensureOrgSecrets(ctx) {
		return false
	}
	if r.remade() && !r.freshDigest(ctx) {
		return false
	}
	if r.j.Body != nil {
		return r.loadStored(ctx)
	}
	nt, _ := Lookup(r.j.IntegrationKind)
	if _, ok := nt.(SecretFields); !ok {
		// Settings and overrides from the render's one statement; no snapshot to check against.
		if r.loadRender(ctx, nil) != loadOK {
			return false
		}
		return r.repairHostSettings(ctx)
	}
	for pass := 0; ; pass++ {
		if !r.loadSecrets(ctx) {
			return false
		}
		v := r.cp.Version
		switch r.loadRender(ctx, &v) {
		case loadOK:
			return true
		case loadStopped:
			return false
		}
		// A save between the snapshot and the render: nothing was stored or frozen.
		r.releasePlains()
		r.plain, r.keys, r.info.Plains, r.tokPlain, r.tokKeys = nil, nil, nil, nil, nil
		if pass == 1 {
			r.w.logger.Info("alerting_delivery_load_raced", "org", r.org.String(), "job", r.j.ID.String(), "contact_point", r.cp.UID)
			r.releaseClaim(ctx)
			return false
		}
	}
}

// loadOutcome is how a render's load transaction ended.
type loadOutcome int

const (
	loadOK      loadOutcome = iota
	loadStopped             // the run ends; its outcome is written (or the claim left)
	loadRerun               // the contact point moved past the secrets' snapshot: nothing written
)

// errRerun rolls back a render's load whose contact point is not the snapshot's version.
var errRerun = errors.New("notify: contact point changed since the secrets were read")

// loadStored is the load of a job with a body (ADR-0074 §4: sent as stored): the contact point
// and the destination host, then the secrets' snapshot.
func (r *job) loadStored(ctx context.Context) bool {
	w := r.w
	var permanent, retry string
	err := w.o.DB.Tx(ctx, r.org, func(ctx context.Context, tx *store.OrgTx) error {
		if perm, err := r.readIntegration(ctx, tx); perm != "" || err != nil {
			permanent = perm
			return err
		}
		// A ticket's row is under its incident key, which the body holds only in part (#757).
		if tk, ok := r.nt.(Ticketed); ok {
			if err := groupKeyOutcome(ctx, r.setIncidentKey(ctx, tx, tk), &permanent, &retry); err != nil {
				return err
			}
		}
		return r.lookupHost(ctx, tx)
	})
	if !r.loaded(ctx, err, permanent, retry, false, false) {
		return false
	}
	r.body = r.j.Body
	if _, ok := r.nt.(SecretFields); !ok {
		return r.repairHostSettings(ctx)
	}
	return r.loadSecrets(ctx)
}

// loadSecrets is the secrets' snapshot (#574 review r2 #1): the secrets and the settings they are
// used with come from one REPEATABLE READ snapshot, so a save that changes email's relay and
// password together is seen whole or not at all, and a password never meets a relay it was not
// set for. (The secret store's AAD binds only the owner row and field, so there is no per-secret
// data to bind the relay to.) The destination host is read and repaired there too.
func (r *job) loadSecrets(ctx context.Context) bool {
	w := r.w
	var permanent, retry string
	err := w.o.DB.TxWith(ctx, r.org, store.TxOptions{Snapshot: true}, func(ctx context.Context, tx *store.OrgTx) error {
		if perm, err := r.readIntegration(ctx, tx); perm != "" || err != nil {
			permanent = perm
			return err
		}
		if err := r.lookupHost(ctx, tx); err != nil {
			return err
		}
		if !w.at(hookLoadSecrets, r.info) {
			return errStop
		}
		if err := r.fetchSecrets(ctx, tx, &permanent, &retry); err != nil {
			return err
		}
		return r.repairHost(ctx, tx, &permanent, &retry)
	})
	return r.loaded(ctx, err, permanent, retry, false, false)
}

// loadRender reads the contact point and the library in one statement, renders and stores the
// body (with a digest's freeze and the frozen membership) in one transaction. With want, the
// contact point must be at that version (the secrets' snapshot's), else nothing is written
// (loadRerun); without it, the destination host is read here.
func (r *job) loadRender(ctx context.Context, want *int64) loadOutcome {
	w := r.w
	snap := r.cp // the secrets' snapshot's contact point (when want is set)
	var permanent, retry string
	var redaction, unavailable, rerun bool
	var gate freezeGate
	// Which alerts are new to the receiver (#783), before the freeze's transaction and so before any of
	// its locks: a slow lookup delays this message alone.
	marksChanged := r.markNew(ctx)
	err := w.o.DB.Tx(ctx, r.org, func(ctx context.Context, tx *store.OrgTx) error {
		// A digest's freeze starts at the send gate (#703 §4.2): its digest locked, its members of a
		// superseded lineage dropped (one decision row each); none left supersedes the job.
		gate = freezeGate{}
		if r.n.Digest != nil {
			var err error
			if gate, err = r.gateDigest(ctx, tx); err != nil || gate.all {
				return err
			}
		}
		if !w.at(hookLoadTemplates, r.info) {
			return errStop
		}
		cp, lib, err := tx.ContactPointForRender(ctx, r.j.ContactPointID)
		switch {
		case errors.Is(err, core.ErrNotFound):
			permanent = msgDeleted
			return errStop
		case err != nil:
			return err
		}
		if !w.at(hookAfterLoadTemplates, r.info) {
			return errStop
		}
		// The snapshot's row: its version, and its integrations as a writer that does not move the
		// version (none should) could still change them; a send pairs the render with these.
		if want != nil && (cp.Version != *want || !bytes.Equal(cp.Integrations, snap.Integrations)) {
			rerun = true
			return errRerun
		}
		if perm := r.integrationOf(cp); perm != "" {
			permanent = perm
			return errStop
		}
		// The alerts that only the messages this one passes tell (#772), before the render.
		if taken, err := r.takeOver(ctx, tx); err != nil {
			return err
		} else if taken > 0 {
			r.takenOver = true
		}
		if want == nil {
			if err := r.lookupHost(ctx, tx); err != nil {
				return err
			}
		}
		r.lib = nil
		if lr, ok := w.o.Templates.(LibraryResolver); ok && len(cp.Templates) > 0 && len(lib) > 0 {
			ts := make([]model.NamedTemplate, 0, len(lib))
			for _, t := range lib {
				ts = append(ts, model.NamedTemplate{Name: t.Name, Body: t.Body, ID: t.ID, Version: t.Version})
			}
			r.lib = lr.ResolveLibrary(r.org, ts)
		}
		// The group id first: the organisation's group key, created on first use (fail closed
		// like the integration's secrets).
		gid, err := GroupID(ctx, w.o.Secrets, tx, r.n.GroupKey)
		// An IncidentKeyed notifier's dedup key (#754) under the same key: one incident per
		// integration and lineage.
		if ik, ok := r.nt.(IncidentKeyed); ok && err == nil {
			err = r.setIncidentKey(ctx, tx, ik)
		}
		if err := groupKeyOutcome(ctx, err, &permanent, &retry); err != nil {
			return err
		}
		// The organisation's policy, at the version this transaction reads (#604 §4): an
		// unusable policy fails the job; a failed read (the transaction may be aborted) retries
		// it from a new one.
		policy, err := w.redaction.PolicyFor(ctx, r.org, tx)
		switch {
		case errors.Is(err, redact.ErrPolicy):
			redaction = true
			return errStop
		case err != nil:
			unavailable = true
			return errStop
		}
		r.groupIDOf = func(k string) (string, error) { return GroupID(ctx, w.o.Secrets, tx, k) }
		res, kept, outcome := r.render(ctx, policy, gid)
		switch outcome {
		case renderPolicy:
			redaction = true
			return errStop
		case renderMarker:
			permanent = msgTestMarker
			return errStop
		case renderFailed, renderTooLarge, renderRefit:
			permanent = msgRender
			return errStop
		case renderLink, renderLinkRedacted:
			permanent = linkMessage(outcome)
			return errStop
		}
		// The alerts the frozen body carries, for the job's log row (#576 §4.3): a test job, or a payload without alert keys (an older
		// dispatcher), records none. Those of a digest whose body may be made anew (remade) are recorded at its end: the payload keeps them till then.
		fn := &r.n
		if r.n.Digest != nil {
			body := r.n
			body.Alerts, body.Reason = r.digestAll, "digest"
			fn = &body
		}
		fj, logged := frozenJob(fn, kept, r.integ.Kind)
		if logged && r.remade() && !r.short() {
			if r.n.Digest.Says, err = json.Marshal(fj); err != nil {
				return fmt.Errorf("notify: a digest's alerts: %w", err)
			}
		}
		// A freeze that dropped members persists the payload it kept: the retries send and
		// pause-check the same notification. So does one whose new alerts were marked (#783) or that took
		// over alerts (#772): a preview of the job renders the message that was sent.
		var payload []byte
		if gate.dropped > 0 || marksChanged || r.takenOver || r.n.Digest != nil {
			if payload, err = json.Marshal(r.n); err != nil {
				return fmt.Errorf("notify: frozen payload: %w", err)
			}
		}
		n, err := tx.SetDeliveryJobBodyPayload(ctx, r.j.ID, r.j.ClaimToken, res.Body, sha256.Sum256(res.Body), res.Fallback, payload)
		if err != nil {
			return err
		}
		if n == 0 {
			return errStop // taken over
		}
		// A digest's freeze (#633 §4.5): its sending row goes, and the members not sent stay
		// pending as a sealed remainder, in this transaction.
		if r.n.Digest != nil {
			if err := r.splitDigest(ctx, tx); err != nil {
				return err
			}
		}
		// The job's log row, in the transaction that froze the body.
		if logged && r.j.Kind == "notification" && !r.remade() {
			if err := tx.FreezeMembership(ctx, r.j.ID, fj); err != nil {
				return err
			}
		}
		if err := tx.RecoverDeliveryDeferral(ctx, r.j.ID, msgRedactionOK); err != nil {
			return err
		}
		if res.Fallback != "" {
			// Job, kind and code only: never the template or a value.
			w.logger.Warn("alerting_template_fallback", "org", r.org.String(), "job", r.j.ID.String(), "kind", r.integ.Kind,
				"code", res.Fallback)
		}
		r.body = res.Body
		return nil
	})
	if rerun {
		return loadRerun
	}
	if err == nil && gate.all {
		r.releasePlains()
		w.m.superseded.WithLabelValues(supersededMember).Add(float64(gate.dropped))
		r.supersededJob(gate.rows)
		return loadStopped
	}
	if !r.loaded(ctx, err, permanent, retry, redaction, unavailable) {
		return loadStopped
	}
	if gate.dropped > 0 {
		w.m.superseded.WithLabelValues(supersededMember).Add(float64(gate.dropped))
		w.logger.Info("alerting_digest_members_superseded", "org", r.org.String(), "job", r.j.ID.String(), "dropped", gate.dropped)
	}
	return loadOK
}

// setIncidentKey sets the job's dedup key (IncidentKeyed), under the organisation's group key.
func (r *job) setIncidentKey(ctx context.Context, tx *store.OrgTx, ik IncidentKeyed) (err error) {
	r.incidentKey, err = GroupID(ctx, r.w.o.Secrets, tx, incidentInternal(ik.IncidentKeyPrefix(), r.n.GroupKey, r.integ.UID, r.n.Thread))
	return err
}

// groupKeyOutcome is what an error of the organisation's group key does to a load, as one of the
// integration's secrets does: a key that is not usable fails the job, a store that did not answer retries it.
func groupKeyOutcome(ctx context.Context, err error, permanent, retry *string) error {
	switch {
	case errors.Is(err, errBadGroupKey), errors.Is(err, secrets.ErrNotFound), errors.Is(err, secrets.ErrBinding),
		errors.Is(err, secrets.ErrDisabled), errors.Is(err, secrets.ErrKEKUnavailable):
		*permanent = msgSecret
		return errStop
	case err != nil && ctx.Err() == nil:
		*retry = msgSecretStore
		return errStop
	}
	return err
}

// readIntegration reads the contact point and the job's integration in tx: a permanent message
// when the job cannot be sent (deleted, removed, another kind, disabled, unknown kind, invalid
// settings), else r.cp, r.integ and r.nt are set.
func (r *job) readIntegration(ctx context.Context, tx *store.OrgTx) (string, error) {
	cp, err := tx.ContactPointByID(ctx, r.j.ContactPointID)
	if errors.Is(err, core.ErrNotFound) {
		return msgDeleted, errStop
	}
	if err != nil {
		return "", err
	}
	if perm := r.integrationOf(cp); perm != "" {
		return perm, errStop
	}
	return "", nil
}

// integrationOf sets r.cp, r.integ and r.nt from a contact point row (no read): a permanent
// message when the job cannot be sent from it.
func (r *job) integrationOf(cp store.ContactPointRow) string {
	r.cp = cp
	var integs []integration
	if json.Unmarshal(cp.Integrations, &integs) != nil {
		return msgSettings
	}
	i := slices.IndexFunc(integs, func(x integration) bool { return x.UID == r.j.IntegrationUID })
	switch {
	case i < 0:
		return msgRemoved
	case integs[i].Kind != r.j.IntegrationKind:
		// The uid now names another kind (an older writer's in-place edit, or a removed
		// integration's uid reused, #574 §4.2): never rendered or sent by the other notifier.
		return msgKindChanged
	case integs[i].Disabled:
		return msgDisabled
	}
	r.integ = integs[i]
	nt, ok := Lookup(r.integ.Kind)
	if !ok {
		return msgKind
	}
	r.nt = nt
	if nt.Validate(r.integ.Settings) != nil {
		return msgSettings
	}
	return ""
}

// loaded writes the outcome of a load step that ended the run and reports whether it goes on.
func (r *job) loaded(ctx context.Context, err error, permanent, retry string, redaction, unavailable bool) bool {
	w := r.w
	switch {
	case redaction:
		r.failRedaction(ctx)
		return false
	case unavailable:
		r.deferRedaction(ctx)
		return false
	case permanent != "":
		r.releasePlains()
		r.finish(ctx, "failed", permanent, "")
		return false
	case retry != "":
		r.releasePlains()
		r.retry(ctx, Backoff(max(r.j.Attempt, 1), w.rand()), retry)
		return false
	case err != nil:
		r.releasePlains()
		if !errors.Is(err, errStop) && ctx.Err() == nil {
			w.logger.Warn("alerting_delivery_load_failed", "org", r.org.String(), "job", r.j.ID.String(), "error", err.Error())
		}
		switch {
		case errors.Is(err, errStop):
		case r.stuck(ctx):
			r.retry(ctx, stuckPark, msgStuck)
		default:
			r.releaseClaim(ctx)
		}
		return false
	}
	return true
}

// fetchSecrets decrypts every secret field of the integration in tx (T16-022).
func (r *job) fetchSecrets(ctx context.Context, tx *store.OrgTx, permanent, retry *string) error {
	sf, ok := r.nt.(SecretFields)
	if !ok {
		return nil
	}
	refs, err := sf.SecretRefs(r.integ.Settings)
	if err != nil {
		*permanent = msgSettings
		return errStop
	}
	if gt, ok := r.nt.(GoneTracker); ok {
		if err := r.pushVersion(ctx, tx, gt, refs, permanent, retry); err != nil {
			return err
		}
	}
	r.keys = make([]string, 0, len(refs))
	for k := range refs {
		r.keys = append(r.keys, k)
	}
	slices.Sort(r.keys)
	get := func(k string) (secrets.Plain, error) {
		p, err := r.w.o.Secrets.GetForUse(ctx, tx, refs[k], secrets.Owner{Table: "contact_points", ID: r.cp.ID, Field: r.integ.UID + "." + k})
		switch {
		case errors.Is(err, secrets.ErrNotFound), errors.Is(err, secrets.ErrBinding), errors.Is(err, secrets.ErrDisabled),
			errors.Is(err, secrets.ErrKEKUnavailable):
			*permanent = msgSecret
			return p, errStop
		case err != nil && ctx.Err() == nil:
			*retry = msgSecretStore
			return p, errStop
		}
		return p, err
	}
	for _, k := range r.keys {
		p, err := get(k)
		if err != nil {
			return err
		}
		r.plain = append(r.plain, p)
	}
	// The token step's secrets (#602): opened apart from the send's, each a value of its own, so
	// the credential request's UseAll never consumes the send's.
	if ts, ok := r.nt.(TokenSource); ok {
		for _, k := range ts.TokenKeys(r.integ.Settings) {
			if _, ok := refs[k]; !ok {
				*permanent = msgSettings
				return errStop
			}
			p, err := get(k)
			if err != nil {
				return err
			}
			r.tokKeys, r.tokPlain = append(r.tokKeys, k), append(r.tokPlain, p)
		}
	}
	if osec, ok := r.nt.(OrgSecrets); ok {
		if err := r.fetchOrgSecrets(ctx, tx, osec, permanent, retry); err != nil {
			return err
		}
	}
	r.info.Plains = r.plain
	return nil
}
