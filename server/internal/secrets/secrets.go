// Package secrets is the write-only secret store (#571, T18-019, T18-020, T18-030).
package secrets

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var (
	ErrDisabled       = errors.New("secrets: no KEK is configured")
	ErrNotFound       = errors.New("secrets: secret not found")
	ErrBinding        = errors.New("secrets: secret cannot be decrypted for its owner")
	ErrKEKUnavailable = errors.New("secrets: data key is wrapped by an unconfigured KEK")
	ErrUsed           = errors.New("secrets: value already used")
	ErrLockOrder      = errors.New("secrets: ApplyAll after an audit event in the same transaction")
)

type InputError struct{ Key string }

func (e *InputError) Error() string { return "secrets: invalid input (" + e.Key + ")" }

type OwnerRow struct {
	Table string
	ID    uuid.UUID
}

type Owner struct {
	Table string
	ID    uuid.UUID
	Field string
}

type Status struct {
	Set       bool       `json:"set"`
	Last4     *string    `json:"last4,omitempty"`
	RotatedAt *time.Time `json:"rotated_at,omitempty"`
}

type Store struct {
	db     *store.Db
	ring   *Keyring
	deks   *dekCache
	now    func() time.Time
	rand   io.Reader
	logger *slog.Logger
	onLock func(kind string, key int64)
}

func New(db *store.Db, ring *Keyring, logger *slog.Logger) *Store { return &Store{} }
func (s *Store) Enabled() bool                                    { return false }

func (s *Store) ApplyAll(ctx context.Context, tx *store.OrgTx, actor core.Actor, o OwnerRow, inputs map[string]Input) (map[string]uuid.UUID, error) {
	return nil, nil
}
func (s *Store) Statuses(ctx context.Context, tx *store.OrgTx, table string, ownerID uuid.UUID) (map[string]Status, error) {
	return nil, nil
}
func (s *Store) DeleteOwner(ctx context.Context, tx *store.OrgTx, actor core.Actor, o OwnerRow) (int, error) {
	return 0, nil
}
func (s *Store) GetForUse(ctx context.Context, tx *store.OrgTx, ref uuid.UUID, o Owner) (Plain, error) {
	return Plain{}, nil
}

func last4(v []byte) *string { return nil }

func ownerKey(org core.OrgID, o OwnerRow) int64 { return 0 }
func slotKey(org core.OrgID, o Owner) int64     { return 0 }
