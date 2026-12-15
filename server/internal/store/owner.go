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

// Owner-of-origin routing's statements (#703, T16 §4.8.2, ADR-0083). Every method runs in an
// organisation-bound transaction (RLS) and names org_id explicitly.

// MemberLineage is a digest member's owner lineage: its key, the lineage, and whether the lineage
// is superseded (a missing lineage row reads as live).
type MemberLineage struct {
	IdemKey    []byte
	Lineage    uuid.UUID
	Superseded bool
}

// IncidentOriginEntity is the incident's origin entity ("" none, or no such incident).
func (t *OrgTx) IncidentOriginEntity(ctx context.Context, incident uuid.UUID) (string, error) {
	e, err := t.q.IncidentOriginEntity(ctx, dbgen.IncidentOriginEntityParams{OrgID: pgUUID(t.org), ID: pgUUID(incident)})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return "", nil
	case err != nil:
		return "", fmt.Errorf("store: incident origin entity: %w", err)
	}
	return e, nil
}

// SupersedeLineage marks the lineage superseded at at (an owner change, in the deadline's fenced
// transaction), once.
func (t *OrgTx) SupersedeLineage(ctx context.Context, lineage uuid.UUID, at time.Time) error {
	if err := t.q.SupersedeLineage(ctx, dbgen.SupersedeLineageParams{At: ts0(at), OrgID: pgUUID(t.org), ID: pgUUID(lineage)}); err != nil {
		return fmt.Errorf("store: supersede lineage: %w", err)
	}
	return nil
}

// LineageGate reads the lineage FOR SHARE until COMMIT and reports whether it is superseded; a
// missing lineage reads as live. An owner change waits for the transaction, or the read sees it.
func (t *OrgTx) LineageGate(ctx context.Context, lineage uuid.UUID) (bool, error) {
	rows, err := t.q.LineageGate(ctx, dbgen.LineageGateParams{OrgID: pgUUID(t.org), ID: pgUUID(lineage)})
	if err != nil {
		return false, fmt.Errorf("store: lineage gate: %w", err)
	}
	return len(rows) > 0 && rows[0], nil
}

// LockDigestByJob locks the job's digest (FOR UPDATE) and returns its id; ok is false when the job
// has none.
func (t *OrgTx) LockDigestByJob(ctx context.Context, job uuid.UUID) (uuid.UUID, bool, error) {
	id, err := t.q.LockDigestByJob(ctx, dbgen.LockDigestByJobParams{OrgID: pgUUID(t.org), JobID: pgUUID(job)})
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return uuid.Nil, false, nil
	case err != nil:
		return uuid.Nil, false, fmt.Errorf("store: lock digest by job: %w", err)
	}
	return uuid.UUID(id.Bytes), true, nil
}

// DigestMemberLineages lists the digest's owner members in seq order with their lineages and
// whether each is superseded; no lineage is locked.
func (t *OrgTx) DigestMemberLineages(ctx context.Context, digest uuid.UUID) ([]MemberLineage, error) {
	rows, err := t.q.DigestMemberLineages(ctx, dbgen.DigestMemberLineagesParams{OrgID: pgUUID(t.org), DigestID: pgUUID(digest)})
	if err != nil {
		return nil, fmt.Errorf("store: digest member lineages: %w", err)
	}
	out := make([]MemberLineage, 0, len(rows))
	for _, r := range rows {
		out = append(out, MemberLineage{IdemKey: r.IdemKey, Lineage: uuid.UUID(r.LineageID.Bytes), Superseded: r.Superseded})
	}
	return out, nil
}

// SupersedeJob ends a claimed job refused at the send gate (#703): expired, last_error
// "superseded: receiver changed" (no health outcome), under the claim token; 0 rows means the
// claim is no longer token's.
func (t *OrgTx) SupersedeJob(ctx context.Context, id uuid.UUID, token int64) (int64, error) {
	n, err := t.q.SupersedeJob(ctx, dbgen.SupersedeJobParams{OrgID: pgUUID(t.org), ID: pgUUID(id), Token: token})
	if err != nil {
		return 0, fmt.Errorf("store: supersede job: %w", err)
	}
	return n, nil
}
