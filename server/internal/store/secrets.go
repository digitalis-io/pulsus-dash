package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
)

// The secret store's statements (#571, T11 §4.7, T18-019): every one runs in the caller's
// organisation-bound transaction. internal/secrets is their only caller.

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

var errTODO = errors.New("store: not implemented")

// AuditLocked reports whether AppendAudit ran in this transaction.
func (t *OrgTx) AuditLocked() bool { return false }

func (t *OrgTx) SecretByOwner(ctx context.Context, table string, ownerID uuid.UUID, field string) (SecretRow, bool, error) {
	return SecretRow{}, false, errTODO
}
func (t *OrgTx) SecretByID(ctx context.Context, id uuid.UUID) (SecretRow, bool, error) {
	return SecretRow{}, false, errTODO
}
func (t *OrgTx) SecretsByOwner(ctx context.Context, table string, ownerID uuid.UUID) ([]SecretRow, error) {
	return nil, errTODO
}
func (t *OrgTx) LockSecretSlot(ctx context.Context, key int64) error { return errTODO }
func (t *OrgTx) UpsertSecret(ctx context.Context, r SecretRow) (uuid.UUID, bool, error) {
	return uuid.Nil, false, errTODO
}
func (t *OrgTx) DeleteSecret(ctx context.Context, id uuid.UUID) (bool, error) { return false, errTODO }
func (t *OrgTx) ActiveDataKey(ctx context.Context) (DataKeyRow, bool, error) {
	return DataKeyRow{}, false, errTODO
}
func (t *OrgTx) DataKey(ctx context.Context, id uuid.UUID, forUpdate bool) (DataKeyRow, bool, error) {
	return DataKeyRow{}, false, errTODO
}
func (t *OrgTx) InsertDataKey(ctx context.Context, r DataKeyRow) (bool, error) { return false, errTODO }
func (t *OrgTx) RetireDataKey(ctx context.Context, id uuid.UUID) error         { return errTODO }
