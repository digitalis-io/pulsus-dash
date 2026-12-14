package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The push integration's subscription state (#662, T16 §4.9): the last outcome per integration
// and endpoint version. A version is the endpoint secret's ref and rotated_at, compared by
// equality only: the store has no version counter, and no clock orders two versions.

// PushOutcome is one push attempt's outcome to record: the integration (contact point and uid),
// the endpoint version the attempt used (Ref, Version), its send sequence, job and attempt, and
// whether the receiver reported the subscription gone, with its status.
type PushOutcome struct {
	CP      uuid.UUID
	Integ   string
	Ref     uuid.UUID
	Version time.Time
	Seq     int64
	Job     uuid.UUID
	Attempt int64
	Gone    bool
	Status  int
}

// NextPushSendSeq takes the next push send sequence (nextval, never rolled back): the worker takes
// it in an attempt's mark transaction, immediately before the mark, so of two attempts the one
// that marks later has the larger value whichever transaction began first.
func (t *OrgTx) NextPushSendSeq(ctx context.Context) (int64, error) {
	n, err := t.q.NextPushSendSeq(ctx)
	if err != nil {
		return 0, fmt.Errorf("store: push send sequence: %w", err)
	}
	return n, nil
}

// SecretVersion is the rotated_at of the secret ref, and whether it exists.
func (t *OrgTx) SecretVersion(ctx context.Context, ref uuid.UUID) (time.Time, bool, error) {
	at, err := t.q.SecretVersion(ctx, dbgen.SecretVersionParams{OrgID: pgUUID(t.org), ID: pgUUID(ref)})
	if errors.Is(err, pgx.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, fmt.Errorf("store: secret version: %w", err)
	}
	return at.Time, true, nil
}

// PushGone reports whether the integration's state is gone for the endpoint version (ref, ver).
func (t *OrgTx) PushGone(ctx context.Context, cp uuid.UUID, integ string, ref uuid.UUID, ver time.Time) (bool, error) {
	gone, err := t.q.PushGone(ctx, dbgen.PushGoneParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(cp), IntegrationUid: integ,
		EndpointRef: pgUUID(ref), EndpointRotatedAt: stamp(ver)})
	if err != nil {
		return false, fmt.Errorf("store: push gone: %w", err)
	}
	return gone, nil
}

// RecordPushOutcome writes o in one statement and reports whether it wrote: only while o's
// version is still the endpoint's current one (FOR SHARE on the secret row waits for a
// replacement in flight, then re-checks), over a stored row of any other version, or of the same
// version with a smaller send sequence. A stale answer writes nothing.
func (t *OrgTx) RecordPushOutcome(ctx context.Context, o PushOutcome) (bool, error) {
	state := "ok"
	if o.Gone {
		state = "gone"
	}
	if o.Status < 200 || o.Status > 599 {
		return false, fmt.Errorf("store: push outcome status %d", o.Status)
	}
	n, err := t.q.RecordPushOutcome(ctx, dbgen.RecordPushOutcomeParams{OrgID: pgUUID(t.org), ContactPointID: pgUUID(o.CP), IntegrationUid: o.Integ,
		EndpointRef: pgUUID(o.Ref), EndpointRotatedAt: stamp(o.Version), SendSeq: o.Seq, JobID: pgUUID(o.Job),
		Attempt: o.Attempt, State: state, Status: int16(o.Status)}) // #nosec G115 -- checked within 200-599 above
	if err != nil {
		return false, fmt.Errorf("store: record push outcome: %w", err)
	}
	return n > 0, nil
}
