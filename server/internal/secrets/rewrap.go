package secrets

import (
	"context"
	"errors"
	"time"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

var errNotImplemented = errors.New("secrets: not implemented")

// ErrKEKConfigured refuses Recover for a KEK that is configured.
var ErrKEKConfigured = errors.New("secrets: the KEK is configured")

// RewrapReport is the outcome of Rewrap, counted per kek_ref.
type RewrapReport struct {
	Rewrapped                      int
	Unreadable, Damaged, Remaining map[string]int
}

type rewrapOptions struct {
	page     int
	afterOrg func()
}

// Rewrap is a stub.
func Rewrap(ctx context.Context, app, maint *store.Db, ring *Keyring, actor core.Actor) (RewrapReport, error) {
	return rewrap(ctx, app, maint, ring, actor, rewrapOptions{})
}

func rewrap(_ context.Context, _, _ *store.Db, _ *Keyring, _ core.Actor, _ rewrapOptions) (RewrapReport, error) {
	return RewrapReport{}, errNotImplemented
}

// CheckRetired is a stub.
func CheckRetired(ctx context.Context, maint *store.Db, kekRef string, grace time.Duration) (first, second int, err error) {
	return checkRetired(ctx, maint, kekRef, grace, nil)
}

func checkRetired(context.Context, *store.Db, string, time.Duration, func(context.Context, time.Duration) error) (int, int, error) {
	return 0, 0, errNotImplemented
}

// Recover is a stub.
func Recover(context.Context, *store.Db, *store.Db, *Keyring, string, core.Actor) (int, error) {
	return 0, errNotImplemented
}
