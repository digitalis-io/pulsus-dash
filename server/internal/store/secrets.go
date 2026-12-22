package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store/dbgen"
)

// The secret store's statements (#571, T11 §4.7, T18-019): every one runs in the caller's
// organisation-bound transaction, and none crosses organisations (the maintenance role's key scan
// and census are in db.go). internal/secrets is their only caller. Lookups return (row, found, err).

// SecretRow is one row of secrets. DekID is uuid.Nil for a non-inline secret.
type SecretRow struct {
	ID                uuid.UUID
	Kind              string
	OwnerTable        string
	OwnerID           uuid.UUID
	Field             string
	Ciphertext, Nonce []byte
	DekID             uuid.UUID
	AAD               string
	Last4             *string
	RotatedAt         time.Time
}

// DataKeyRow is one row of data_keys: a DEK wrapped by the KEK named by KekRef.
type DataKeyRow struct {
	ID        uuid.UUID
	Wrapped   []byte
	KekRef    string
	CreatedAt time.Time
	RetiredAt *time.Time
}

// ErrNotMaint is returned by ScanDataKeys and KEKCensus when the pool's role may not enumerate data
// keys (SQLSTATE 42501): it is not pulsus_maint, or it does not bypass row-level security.
var ErrNotMaint = errors.New("store: the role may not enumerate data keys")

// ErrInRecovery (CheckLive) and ErrOtherDatabase (CheckSameDatabase) refuse a connection whose data
// keys cannot be trusted to be all there are (#603).
var (
	ErrInRecovery    = errors.New("store: the connection reaches a standby")
	ErrOtherDatabase = errors.New("store: the connections reach different databases")
	// ErrHiddenTransactions: the role may not see the other roles' transactions.
	ErrHiddenTransactions = errors.New("store: the role cannot see other roles' transactions")
	// ErrUntrackedSessions: track_activities is off, so open transactions cannot be seen.
	ErrUntrackedSessions = errors.New("store: track_activities is off")
)

const sqlstateInsufficientPrivilege = "42501"

// OrgDataKey names one data key and the KEK that wraps it.
type OrgDataKey struct {
	Org    core.OrgID
	ID     uuid.UUID
	KekRef string
}

func secretRow(r dbgen.SecretByIDRow) SecretRow {
	out := SecretRow{ID: uuid.UUID(r.ID.Bytes), Kind: r.Kind, OwnerTable: r.OwnerTable, OwnerID: uuid.UUID(r.OwnerID.Bytes),
		Field: r.Field, Ciphertext: r.Ciphertext, Nonce: r.Nonce, AAD: r.Aad, RotatedAt: r.RotatedAt.Time}
	if r.DekID.Valid {
		out.DekID = uuid.UUID(r.DekID.Bytes)
	}
	if r.Last4.Valid {
		s := r.Last4.String
		out.Last4 = &s
	}
	return out
}

func dataKeyRow(r dbgen.DataKeyRow) DataKeyRow {
	out := DataKeyRow{ID: uuid.UUID(r.ID.Bytes), Wrapped: r.WrappedDek, KekRef: r.KekRef, CreatedAt: r.CreatedAt.Time}
	if r.RetiredAt.Valid {
		t := r.RetiredAt.Time
		out.RetiredAt = &t
	}
	return out
}

// found maps pgx.ErrNoRows to (false, nil) and wraps other errors.
func found(op string, err error) (bool, error) {
	switch {
	case err == nil:
		return true, nil
	case errors.Is(err, pgx.ErrNoRows):
		return false, nil
	default:
		return false, fmt.Errorf("store: %s: %w", op, err)
	}
}

// AuditLocked reports whether AppendAudit ran in this transaction, so that it holds the
// organisation's audit lock (the secret store refuses to take its locks after it, §4.1).
func (t *OrgTx) AuditLocked() bool { return t.auditLocked }

// SecretByOwner reads the secret in one owner slot. It locks nothing: writers hold the slot lock.
func (t *OrgTx) SecretByOwner(ctx context.Context, table string, ownerID uuid.UUID, field string) (SecretRow, bool, error) {
	r, err := t.q.SecretByOwner(ctx, dbgen.SecretByOwnerParams{OrgID: pgUUID(t.org), OwnerTable: table, OwnerID: pgUUID(ownerID), Field: field})
	ok, err := found("secret by owner", err)
	if !ok {
		return SecretRow{}, false, err
	}
	return secretRow(dbgen.SecretByIDRow(r)), true, nil
}

// SecretByID reads one secret by its ref.
func (t *OrgTx) SecretByID(ctx context.Context, id uuid.UUID) (SecretRow, bool, error) {
	r, err := t.q.SecretByID(ctx, dbgen.SecretByIDParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	ok, err := found("secret by id", err)
	if !ok {
		return SecretRow{}, false, err
	}
	return secretRow(r), true, nil
}

// SecretsByOwner reads every secret of one owner row, ordered by field.
func (t *OrgTx) SecretsByOwner(ctx context.Context, table string, ownerID uuid.UUID) ([]SecretRow, error) {
	rows, err := t.q.SecretsByOwner(ctx, dbgen.SecretsByOwnerParams{OrgID: pgUUID(t.org), OwnerTable: table, OwnerID: pgUUID(ownerID)})
	if err != nil {
		return nil, fmt.Errorf("store: secrets by owner: %w", err)
	}
	out := make([]SecretRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, secretRow(dbgen.SecretByIDRow(r)))
	}
	return out, nil
}

// LockSecretSlot takes the transaction-scoped advisory lock key (pg_advisory_xact_lock).
func (t *OrgTx) LockSecretSlot(ctx context.Context, key int64) error {
	if err := t.q.LockSecretSlot(ctx, key); err != nil {
		return fmt.Errorf("store: secret slot lock: %w", err)
	}
	return nil
}

// UpsertSecret inserts an inline secret under r.ID, or replaces the value of the secret already in
// its slot (keeping that row's id). It returns the row's id and whether it was inserted.
func (t *OrgTx) UpsertSecret(ctx context.Context, r SecretRow) (uuid.UUID, bool, error) {
	var last4 pgtype.Text
	if r.Last4 != nil {
		last4 = pgtype.Text{String: *r.Last4, Valid: true}
	}
	res, err := t.q.UpsertSecret(ctx, dbgen.UpsertSecretParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID), OwnerTable: r.OwnerTable,
		OwnerID: pgUUID(r.OwnerID), Field: r.Field, Ciphertext: r.Ciphertext, Nonce: r.Nonce, DekID: pgUUID(r.DekID),
		Aad: r.AAD, RotatedAt: pgtype.Timestamptz{Time: r.RotatedAt, Valid: true}, Last4: last4})
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("store: upsert secret: %w", err)
	}
	return uuid.UUID(res.ID.Bytes), res.Inserted, nil
}

// InsertSecretIfAbsent inserts an inline secret under r.ID only when its slot is empty; it returns
// the id and true when it inserted, or false when the slot already held a secret (#576).
func (t *OrgTx) InsertSecretIfAbsent(ctx context.Context, r SecretRow) (uuid.UUID, bool, error) {
	ids, err := t.q.InsertSecretIfAbsent(ctx, dbgen.InsertSecretIfAbsentParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID), OwnerTable: r.OwnerTable,
		OwnerID: pgUUID(r.OwnerID), Field: r.Field, Ciphertext: r.Ciphertext, Nonce: r.Nonce, DekID: pgUUID(r.DekID), Aad: r.AAD,
		RotatedAt: pgtype.Timestamptz{Time: r.RotatedAt, Valid: true}})
	if err != nil {
		return uuid.Nil, false, fmt.Errorf("store: insert secret: %w", err)
	}
	if len(ids) == 0 {
		return uuid.Nil, false, nil
	}
	return uuid.UUID(ids[0].Bytes), true, nil
}

// DeleteSecret deletes one secret (a hard delete, T11 §4.0) and reports whether it existed.
func (t *OrgTx) DeleteSecret(ctx context.Context, id uuid.UUID) (bool, error) {
	n, err := t.q.DeleteSecret(ctx, dbgen.DeleteSecretParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	if err != nil {
		return false, fmt.Errorf("store: delete secret: %w", err)
	}
	return n > 0, nil
}

// ActiveDataKey reads the organisation's active (unretired) data key.
func (t *OrgTx) ActiveDataKey(ctx context.Context) (DataKeyRow, bool, error) {
	r, err := t.q.ActiveDataKey(ctx, pgUUID(t.org))
	ok, err := found("active data key", err)
	if !ok {
		return DataKeyRow{}, false, err
	}
	return dataKeyRow(dbgen.DataKeyRow(r)), true, nil
}

// DataKey reads one data key, locking its row when forUpdate (FOR NO KEY UPDATE: a secret write
// that references the key goes on).
func (t *OrgTx) DataKey(ctx context.Context, id uuid.UUID, forUpdate bool) (DataKeyRow, bool, error) {
	var r dbgen.DataKeyRow
	var err error
	if forUpdate {
		var u dbgen.DataKeyForUpdateRow
		u, err = t.q.DataKeyForUpdate(ctx, dbgen.DataKeyForUpdateParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
		r = dbgen.DataKeyRow(u)
	} else {
		r, err = t.q.DataKey(ctx, dbgen.DataKeyParams{OrgID: pgUUID(t.org), ID: pgUUID(id)})
	}
	ok, err := found("data key", err)
	if !ok {
		return DataKeyRow{}, false, err
	}
	return dataKeyRow(r), true, nil
}

// InsertDataKey inserts a data key as the organisation's active one. It returns false, writing
// nothing, when another active key exists (data_keys_active; a concurrent winner's).
func (t *OrgTx) InsertDataKey(ctx context.Context, r DataKeyRow) (bool, error) {
	n, err := t.q.InsertDataKey(ctx, dbgen.InsertDataKeyParams{OrgID: pgUUID(t.org), ID: pgUUID(r.ID), WrappedDek: r.Wrapped,
		KekRef: r.KekRef, CreatedAt: pgtype.Timestamptz{Time: r.CreatedAt, Valid: true}})
	if err != nil {
		return false, fmt.Errorf("store: insert data key: %w", err)
	}
	return n > 0, nil
}

// RetireDataKey marks an active data key retired; an already retired key is left as it is.
func (t *OrgTx) RetireDataKey(ctx context.Context, id uuid.UUID) error {
	if err := t.q.RetireDataKey(ctx, dbgen.RetireDataKeyParams{OrgID: pgUUID(t.org), ID: pgUUID(id)}); err != nil {
		return fmt.Errorf("store: retire data key: %w", err)
	}
	return nil
}

// RewrapDataKey replaces the wrapping of one data key, wrapped by the KEK from, with wrapped, made
// with the KEK to. It returns false, writing nothing, when the key is no longer wrapped by from.
func (t *OrgTx) RewrapDataKey(ctx context.Context, id uuid.UUID, from, to string, wrapped []byte) (bool, error) {
	n, err := t.q.RewrapDataKey(ctx, dbgen.RewrapDataKeyParams{OrgID: pgUUID(t.org), ID: pgUUID(id), WrappedDek: wrapped, ToKek: to, FromKek: from})
	if err != nil {
		return false, fmt.Errorf("store: rewrap data key: %w", err)
	}
	return n > 0, nil
}
