package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/spec"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// auditClass is what every row is stamped with, however long its organisation keeps the log: an entry can't be moved (T11-009).
const auditClass = 13

// auditTimeFormat is the at field of the audit hash input: UTC with microseconds, as stored.
const auditTimeFormat = "2006-01-02T15:04:05.000000Z"

// PartitionReport is the result of one partition maintenance run: leaves created and dropped, the
// audit horizon in whole months after the current one (−1 when the current month has no valid
// leaf; 0 for the alerting run), and the expired leaves that were kept (Held): of the alerting run
// because another class's organisation still needs rows in them, of the audit log until the clock of
// the database has run steadily for a day. Busy are the alerting run's that could not be locked
// within 5 s (#641, T11-008).
type PartitionReport struct{ Created, Dropped, Horizon, Held, Busy int }

// UserEvent is an entry of the audit log that says what somebody else did to a user's access: a new password (Reset), another role, or whether
// they are active. What it doesn't say is "" or nil.
type UserEvent struct {
	User             uuid.UUID
	By               uuid.UUID // the user who did it, uuid.Nil for a command
	At               time.Time
	Reset            bool
	OldRole, NewRole string
	Active           *bool
}

// UserEvents lists them, the newest first, as far back as the audit log goes.
func (t *OrgTx) UserEvents(ctx context.Context) ([]UserEvent, error) {
	rows, err := t.tx.Query(ctx, `SELECT resource_id::uuid, CASE WHEN actor_kind = 'user' THEN actor_id END, at, action = 'user.password_reset', coalesce(diff->'role'->>0, ''), coalesce(diff->'role'->>1, ''), (diff->>'active')::boolean
		FROM audit_events WHERE org_id = $1 AND action IN ('user.password_reset', 'user.update') AND resource_kind = 'user' ORDER BY at DESC, id DESC`, pgUUID(t.org))
	if err != nil {
		return nil, fmt.Errorf("store: user events: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (UserEvent, error) {
		var e UserEvent
		var by pgtype.UUID
		err := r.Scan(&e.User, &by, &e.At, &e.Reset, &e.OldRole, &e.NewRole, &e.Active)
		e.By = uuid.UUID(by.Bytes)
		return e, err
	})
	if err != nil {
		return nil, fmt.Errorf("store: user events: %w", err)
	}
	return out, nil
}

// LockAudit takes the organisation's audit lock until the transaction ends, as AppendAudit does: an entry that another transaction was about to write is there
// from then on, or never will be.
func (t *OrgTx) LockAudit(ctx context.Context) error {
	t.auditLocked = true
	if err := t.q.AuditLock(ctx, pgUUID(t.org)); err != nil {
		return fmt.Errorf("store: audit lock: %w", err)
	}
	return nil
}

// AppendAudit appends ev to the organisation's hash chain inside the caller's transaction
// (T11-017): it masks the e-mail addresses in the diff (core.MaskAuditDiff), has the database write the diff as it will give it back (storedJSON), takes the organisation's audit lock (AuditLocked reports it from then on),
// reads the chain head, stamps at strictly after the previous event, inserts the row and moves
// the head. A rollback undoes both. It returns the event as stored.
func (t *OrgTx) AppendAudit(ctx context.Context, ev core.AuditEvent) (core.AuditEvent, error) {
	// What needs no lock comes before it: every other change of the organisation waits for that.
	diff, err := core.MaskAuditDiff(ev.ResourceKind, ev.Diff)
	if err != nil {
		return ev, fmt.Errorf("store: %w", err)
	}
	if ev.Diff, err = t.storedJSON(ctx, diff); err != nil {
		return ev, err
	}
	// As inet keeps it, or the hash wouldn't be that of what is stored.
	ev.Actor.Address = ev.Actor.Address.Unmap().WithZone("")
	if err := t.LockAudit(ctx); err != nil {
		return ev, err
	}
	var prev []byte
	var prevAt time.Time
	head, err := t.q.AuditChainHead(ctx, pgUUID(t.org))
	switch {
	case err == nil:
		prev, prevAt = head.LastHash, head.LastAt.Time
	case !errors.Is(err, pgx.ErrNoRows):
		return ev, fmt.Errorf("store: audit chain head: %w", err)
	}
	ev.At = ev.At.UTC().Truncate(time.Microsecond)
	if !prevAt.IsZero() {
		if next := prevAt.UTC().Add(time.Microsecond); ev.At.Before(next) {
			ev.At = next
		}
	}
	hash, err := AuditHash(prev, t.org, ev)
	if err != nil {
		return ev, err
	}
	err = t.q.InsertAudit(ctx, dbgen.InsertAuditParams{
		OrgID: pgUUID(t.org), Rclass: auditClass, At: pgtype.Timestamptz{Time: ev.At, Valid: true}, ID: pgUUID(ev.ID),
		ActorKind: string(ev.Actor.Kind), Action: ev.Action, Hash: hash[:], ActorID: nullUUID(ev.Actor.ID),
		ResourceKind: nullText(ev.ResourceKind), ResourceID: nullText(ev.ResourceID), Diff: ev.Diff,
		RequestID: nullText(ev.RequestID), TokenID: nullUUID(ev.Actor.Token), PrevHash: prev,
		SubjectID: nullUUID(ev.Subject), SubjectVersion: pgtype.Int8{Int64: ev.Version, Valid: ev.Version != 0}, Ip: nullAddr(ev.Actor.Address),
	})
	if err != nil {
		return ev, fmt.Errorf("store: insert audit event: %w", err)
	}
	err = t.q.UpsertAuditChainHead(ctx, dbgen.UpsertAuditChainHeadParams{
		OrgID: pgUUID(t.org), LastAt: pgtype.Timestamptz{Time: ev.At, Valid: true}, LastID: pgUUID(ev.ID), LastHash: hash[:]})
	if err != nil {
		return ev, fmt.Errorf("store: audit chain head: %w", err)
	}
	return ev, nil
}

// storedJSON is a diff as jsonb gives it back: jsonb writes some numbers in another way than they were sent (1e-9 is 0.000000001, -0 is 0), and the
// hash must be that of what can be read again.
func (t *OrgTx) storedJSON(ctx context.Context, diff []byte) ([]byte, error) {
	if diff == nil {
		return nil, nil
	}
	var stored []byte
	if err := t.tx.QueryRow(ctx, "SELECT $1::jsonb::text", diff).Scan(&stored); err != nil {
		return nil, fmt.Errorf("store: audit diff: %w", err)
	}
	return stored, nil
}

// auditForm begins every hash of the new form, which is made of the entry as the database gives it back. One without it is from before migration 59, or of a server of the
// release before, and was made of the numbers as they were sent. The form is part of the hash, so that the next entry's hash, or the head, holds it too: nobody can make an entry look like
// an old one and leave the rest as it is.
var auditForm = [4]byte{0xa5, 0xd1, 0x7f, 0x02}

// AuditNewForm says whether a stored hash is of the new form.
func AuditNewForm(hash []byte) bool { return bytes.HasPrefix(hash, auditForm[:]) }

// AuditHash is the hash of an entry as the database gives it back: auditSum with auditForm in place of its first 4 bytes.
func AuditHash(prev []byte, org core.OrgID, ev core.AuditEvent) ([32]byte, error) {
	sum, err := auditSum(prev, org, ev)
	copy(sum[:], auditForm[:])
	return sum, err
}

// auditSum is sha256(prev ‖ Canonical(event)) over the fields action, actor_id, actor_kind, at,
// diff, id, org_id, request_id, resource_id and resource_kind; at is UTC with microseconds, and an
// absent actor_id, request_id or diff is JSON null (T11-017). token_id, subject_id,
// subject_version and ip are fields only when they are set, so the hashes of before migrations 51 and 57 hold, and those of a server that
// doesn't know them.
func auditSum(prev []byte, org core.OrgID, ev core.AuditEvent) ([32]byte, error) {
	canon, err := auditCanon(org, ev)
	if err != nil {
		return [32]byte{}, err
	}
	h := sha256.New()
	h.Write(prev)
	h.Write(canon)
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out, nil
}

// auditCanon is the canonical event of auditSum.
func auditCanon(org core.OrgID, ev core.AuditEvent) ([]byte, error) {
	var actorID, requestID any
	if ev.Actor.ID != uuid.Nil {
		actorID = ev.Actor.ID.String()
	}
	if ev.RequestID != "" {
		requestID = ev.RequestID
	}
	var diff any
	if ev.Diff != nil {
		diff = json.RawMessage(ev.Diff)
	}
	fields := map[string]any{
		"action": ev.Action, "actor_id": actorID, "actor_kind": string(ev.Actor.Kind),
		"at": ev.At.UTC().Format(auditTimeFormat), "diff": diff, "id": ev.ID.String(), "org_id": org.String(),
		"request_id": requestID, "resource_id": ev.ResourceID, "resource_kind": ev.ResourceKind,
	}
	if ev.Actor.Token != uuid.Nil {
		fields["token_id"] = ev.Actor.Token.String()
	}
	if ev.Subject != uuid.Nil {
		fields["subject_id"] = ev.Subject.String()
	}
	if ev.Version != 0 {
		fields["subject_version"] = ev.Version
	}
	if ev.Actor.Address.IsValid() {
		fields["ip"] = ev.Actor.Address.String()
	}
	canon, err := spec.Canonical(fields)
	if err != nil {
		return nil, fmt.Errorf("store: audit hash: %w", err)
	}
	return canon, nil
}

// nullAddr is the address, NULL for the zero Addr.
func nullAddr(a netip.Addr) *netip.Addr {
	if !a.IsValid() {
		return nil
	}
	return &a
}
