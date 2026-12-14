package notify

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/secrets"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// The push integration's worker steps (#662, T16 §4.9): the organisation's secrets a notifier
// sends with (OrgSecrets: the VAPID key), and the gone state of a GoneTracker's endpoint version.

// msgPushGone fails a notification job whose endpoint version is recorded gone: nothing is sent.
const msgPushGone = "push subscription gone"

// now is the worker's clock (Options.Now, else time.Now).
func (o *Options) now() time.Time {
	if o.Now != nil {
		return o.Now()
	}
	return time.Now()
}

// secretErr maps a secret-store error the way the group key's are (load): a secret that cannot be
// used fails the job (msgSecret); another error retries it (msgSecretStore) unless the run is
// cancelled (the error is returned and the claim released).
func secretErr(ctx context.Context, err error, permanent, retry *string) error {
	switch {
	case errors.Is(err, secrets.ErrNotFound), errors.Is(err, secrets.ErrBinding), errors.Is(err, secrets.ErrDisabled),
		errors.Is(err, secrets.ErrKEKUnavailable), errors.Is(err, errBadGroupKey):
		*permanent = msgSecret
		return errStop
	case ctx.Err() == nil:
		*retry = msgSecretStore
		return errStop
	}
	return err
}

// ensureOrgSecrets creates the organisation secrets of the job's notifier on first use, before
// its body is rendered, each in its own transaction (EnsureOrgSecret): the load's transaction may
// already hold the audit lock of the group key's creation, after which the secret store takes no
// other secret's locks. It reports whether the run goes on.
func (r *job) ensureOrgSecrets(ctx context.Context) bool {
	if r.j.Body != nil {
		return true
	}
	nt, ok := Lookup(r.j.IntegrationKind)
	if !ok {
		return true // readIntegration fails the job
	}
	osec, ok := nt.(OrgSecrets)
	if !ok {
		return true
	}
	var permanent, retry string
	for _, f := range osec.OrgSecrets() {
		if _, err := EnsureOrgSecret(ctx, r.w.o.DB, r.w.o.Secrets, r.org, f); err != nil {
			return r.loaded(ctx, secretErr(ctx, err, &permanent, &retry), permanent, retry, false, false)
		}
	}
	return true
}

// pushVersion reads, in the secrets' snapshot, the endpoint version of a GoneTracker (the
// endpoint secret's ref and rotated_at) and fails a notification job whose version is recorded
// gone (msgPushGone, no attempt row). A test job is always sent.
func (r *job) pushVersion(ctx context.Context, tx *store.OrgTx, gt GoneTracker, refs map[string]uuid.UUID, permanent, retry *string) error {
	ref, ok := refs[gt.EndpointKey()]
	if !ok {
		*permanent = msgSettings
		return errStop
	}
	ver, found, err := tx.SecretVersion(ctx, ref)
	switch {
	case err != nil:
		return secretErr(ctx, err, permanent, retry)
	case !found:
		*permanent = msgSecret
		return errStop
	}
	r.pushRef, r.pushVer = ref, ver
	if r.j.Kind == "test" {
		return nil
	}
	gone, err := tx.PushGone(ctx, r.cp.ID, r.integ.UID, ref, ver)
	if err != nil {
		return secretErr(ctx, err, permanent, retry)
	}
	if gone {
		*permanent = msgPushGone
		return errStop
	}
	return nil
}

// fetchOrgSecrets opens the notifier's organisation secrets in tx, each under its Key, beside the
// integration's (an absent one fails the job: it is created before the render), and sorts the
// keys again with their values.
func (r *job) fetchOrgSecrets(ctx context.Context, tx *store.OrgTx, osec OrgSecrets, permanent, retry *string) error {
	for _, f := range osec.OrgSecrets() {
		owner := secrets.Owner{Table: orgKeyTable, ID: uuid.UUID(r.org), Field: f.Field}
		row, found, err := tx.SecretByOwner(ctx, owner.Table, owner.ID, owner.Field)
		if err != nil {
			return secretErr(ctx, err, permanent, retry)
		}
		if !found {
			*permanent = msgSecret
			return errStop
		}
		p, err := r.w.o.Secrets.GetForUse(ctx, tx, row.ID, owner)
		if err != nil {
			return secretErr(ctx, err, permanent, retry)
		}
		r.keys = append(r.keys, f.Key)
		r.plain = append(r.plain, p)
	}
	idx := make([]int, len(r.keys))
	for i := range idx {
		idx[i] = i
	}
	slices.SortStableFunc(idx, func(a, b int) int {
		switch {
		case r.keys[a] < r.keys[b]:
			return -1
		case r.keys[a] > r.keys[b]:
			return 1
		}
		return 0
	})
	keys, plain := make([]string, len(idx)), make([]secrets.Plain, len(idx))
	for i, j := range idx {
		keys[i], plain[i] = r.keys[j], r.plain[j]
	}
	r.keys, r.plain = keys, plain
	return nil
}

// recordPush records a GoneTracker's attempt outcome in the finalise transaction (whether or not
// the attempt row was still this claim's): a 2xx is ok, a status the notifier calls gone is gone,
// for the endpoint version the attempt used, ordered by its send sequence. Any other outcome
// records nothing.
func (r *job) recordPush(ctx context.Context, tx *store.OrgTx, attempt int64, rc Receipt, o Outcome) error {
	gt, ok := r.nt.(GoneTracker)
	if !ok || r.pushSeq == 0 || r.pushRef == uuid.Nil {
		return nil
	}
	ok2xx := o.Kind == KindOK && rc.Status >= 200 && rc.Status <= 299
	gone := o.Kind != KindOK && gt.Gone(rc.Status)
	if !ok2xx && !gone {
		return nil
	}
	_, err := tx.RecordPushOutcome(ctx, store.PushOutcome{CP: r.cp.ID, Integ: r.integ.UID, Ref: r.pushRef, Version: r.pushVer, Seq: r.pushSeq,
		Job: r.j.ID, Attempt: attempt, Gone: gone, Status: rc.Status})
	return err
}

// takePushSeq takes a GoneTracker's send sequence in the mark transaction, immediately before the
// mark (hookBeforeSeq first): 0 for another notifier.
func (r *job) takePushSeq(ctx context.Context, tx *store.OrgTx) (int64, error) {
	if _, ok := r.nt.(GoneTracker); !ok {
		return 0, nil
	}
	r.w.at(hookBeforeSeq, r.info)
	seq, err := tx.NextPushSendSeq(ctx)
	if err != nil {
		return 0, err
	}
	r.pushSeq = seq
	return seq, nil
}
