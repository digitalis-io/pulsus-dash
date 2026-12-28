package auth

import (
	"context"
	"errors"
	"net/netip"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
	"github.com/digitalis-io/pulsus-dash/server/internal/store"
)

// What somebody has to give their own password for, though they are signed in (#60, ADR-0089 and 0093): a session that was stolen
// mustn't lead to access that outlasts it.

// ErrPasswordRequired: the change needs the caller's own password beside it. Nothing was written.
var ErrPasswordRequired = errors.New("auth: this needs your own password")

// OwnPassword is the password that a signed-in caller gives beside a change.
type OwnPassword struct {
	Session   *Session
	Password  string
	Address   netip.Addr
	Device    Device
	RequestID string
}

// proof is a password that was found right: its version, which the change compares again when it writes.
type proof struct {
	email   string
	version int64
}

// proven runs f with the proof that own is the password of by, or with nil when own is nil. It is an attempt like a sign-in's, with the
// same counters and places: a wrong one counts and is ErrWrongPassword, and f doesn't run. The other refusals are those of ChangePassword.
func (s *Service) proven(ctx context.Context, by core.Actor, own *OwnPassword, f func(*proof) error) error {
	if own == nil {
		return f(nil)
	}
	if own.Session == nil || by.Kind != core.ActorUser || by.Token != uuid.Nil || by.ID != own.Session.User {
		return core.ErrNotAdmin
	}
	if !s.o.Proxies.Set() {
		return ErrNoProxies
	}
	_, err := s.inTurn(ctx, own.Session.Email, own.Device, own.Address, own.RequestID, func() (SignedIn, error) {
		p, err := s.prove(ctx, own)
		if err != nil {
			return SignedIn{}, err
		}
		return SignedIn{}, f(p)
	})
	return err
}

func (s *Service) prove(ctx context.Context, own *OwnPassword) (*proof, error) {
	a, err := s.begin(ctx, own.Session.Email, own.Address, own.Device)
	if err != nil {
		return nil, s.refused(ctx, err, "", own.Address, own.RequestID)
	}
	ok, err := s.check(ctx, a, own.Password)
	if err == nil && (!ok || a.pw.User != own.Session.User || a.pw.TemporaryUntil != nil) {
		err = ErrWrongPassword
	}
	if err != nil {
		return nil, s.refused(ctx, err, a.reason, own.Address, own.RequestID)
	}
	// In a transaction of its own: the change may take the counters of somebody else, and two sets at once could end in a deadlock.
	s.takeBack(ctx, a, true)
	s.result(ctx, "ok", "", own.Address, own.RequestID)
	return &proof{email: own.Session.Email, version: a.pw.Version}, nil
}

// holds reports whether the password is still the one that was checked, and its user active. The caller holds the user's row.
func (p *proof) holds(ctx context.Context, tx *store.OrgTx) (bool, error) {
	pw, found, err := tx.Password(ctx, p.email)
	return found && pw.Active && pw.TemporaryUntil == nil && pw.Version == p.version, err
}

// reach is who can do what an administrator can: the active administrators, each with the end of a temporary password or nil for one of their
// own, and the live tokens that act as one.
type reach struct {
	users  map[uuid.UUID]*time.Time
	tokens map[uuid.UUID]bool
}

func reachOf(ctx context.Context, tx *store.OrgTx) (reach, error) {
	r := reach{users: map[uuid.UUID]*time.Time{}, tokens: map[uuid.UUID]bool{}}
	us, err := tx.Users(ctx)
	if err != nil {
		return r, err
	}
	until, err := tx.TemporaryPasswords(ctx)
	if err != nil {
		return r, err
	}
	for _, u := range us {
		if u.Active && u.Role == core.RoleAdmin {
			r.users[u.ID] = nil
			if t, ok := until[u.ID]; ok {
				r.users[u.ID] = &t
			}
		}
	}
	ts, err := tx.Tokens(ctx)
	for _, v := range ts {
		if v.State == core.TokenLive && v.EffectiveRole == core.RoleAdmin {
			r.tokens[v.ID] = true
		}
	}
	return r, err
}

// grewSince reports an administrator, or a token that acts as one, who wasn't there before, or one who got a new temporary password since. A password
// of somebody's own is no growth: people choose theirs at any time, beside this change.
func (r reach) grewSince(before reach) bool {
	for id, until := range r.users {
		was, there := before.users[id]
		if !there || until != nil && (was == nil || !was.Equal(*until)) {
			return true
		}
	}
	for id := range r.tokens {
		if !before.tokens[id] {
			return true
		}
	}
	return false
}

// changing is the one way to change users, service accounts and tokens: one at a time in the organisation, so that administrators who change
// each other don't end in a deadlock. The lock comes before all others.
//
// It holds the one rule of what needs the caller's own password: whatever leaves somebody else with an administrator's access who had none, or gives
// an administrator a new password (ErrPasswordRequired). It compares what f has done with what there was, so no caller has to remember it, and
// a new one can't forget it. Commands are free of it: whoever runs one has the database. With p the password has to be the same still
// when f has run, which holds the row of its user (admins, OrgTx.AddToken).
func (s *Service) changing(ctx context.Context, by core.Actor, p *proof, f func(context.Context, *store.OrgTx) error) error {
	return s.o.DB.Tx(ctx, s.o.Org, func(ctx context.Context, tx *store.OrgTx) error {
		if err := tx.LockUserChanges(ctx); err != nil {
			return err
		}
		if command(by) {
			return f(ctx, tx)
		}
		if p == nil {
			before, err := reachOf(ctx, tx)
			if err != nil {
				return err
			}
			if err := f(ctx, tx); err != nil {
				return err
			}
			after, err := reachOf(ctx, tx)
			if err == nil && after.grewSince(before) {
				err = ErrPasswordRequired
			}
			return err
		}
		if err := f(ctx, tx); err != nil {
			return err
		}
		if same, err := p.holds(ctx, tx); err != nil || same {
			return err
		}
		return ErrNoSession // it ended with the password
	})
}
