package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
)

// Owner-of-origin routing's statements (#703, T16 §4.8.2, ADR-0083). Every method runs in an
// organisation-bound transaction (RLS) and names org_id explicitly.

var errOwnerStub = errors.New("store: owner routing is not built")

// MemberLineage is a digest member's owner lineage: its key, the lineage and whether it is
// superseded (a missing lineage row reads as live).
type MemberLineage struct {
	IdemKey    []byte
	Lineage    uuid.UUID
	Superseded bool
}

// IncidentOriginEntity is the incident's origin entity ("" none, or no such incident).
func (t *OrgTx) IncidentOriginEntity(ctx context.Context, incident uuid.UUID) (string, error) {
	return "", errOwnerStub
}

// SupersedeLineage marks the lineage superseded at at (an owner change), once.
func (t *OrgTx) SupersedeLineage(ctx context.Context, lineage uuid.UUID, at time.Time) error {
	return errOwnerStub
}

// LineageGate reads the lineage FOR SHARE and reports whether it is superseded.
func (t *OrgTx) LineageGate(ctx context.Context, lineage uuid.UUID) (bool, error) {
	return false, errOwnerStub
}

// LockDigestByJob locks the job's digest; ok is false when it has none.
func (t *OrgTx) LockDigestByJob(ctx context.Context, job uuid.UUID) (uuid.UUID, bool, error) {
	return uuid.Nil, false, errOwnerStub
}

// DigestMemberLineages lists the digest's owner members with their lineages.
func (t *OrgTx) DigestMemberLineages(ctx context.Context, digest uuid.UUID) ([]MemberLineage, error) {
	return nil, errOwnerStub
}

// SupersedeJob ends a claimed job expired, superseded, under the claim token.
func (t *OrgTx) SupersedeJob(ctx context.Context, id uuid.UUID, token int64) (int64, error) {
	return 0, errOwnerStub
}

// AddDigestMemberOf is AddDigestMember of an owner-of-origin member of lineage (nil: none).
func (t *OrgTx) AddDigestMemberOf(ctx context.Context, digest uuid.UUID, idemKey, payload []byte, at time.Time, lineage *uuid.UUID) (int64, error) {
	return t.AddDigestMember(ctx, digest, idemKey, payload, at)
}

// SetDeliveryJobBodyPayload is SetDeliveryJobBody that also replaces the payload.
func (t *OrgTx) SetDeliveryJobBodyPayload(ctx context.Context, id uuid.UUID, token int64, body []byte, hash [32]byte, fallback string,
	payload []byte) (int64, error) {
	return t.SetDeliveryJobBody(ctx, id, token, body, hash, fallback)
}
