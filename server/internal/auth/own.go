package auth

import (
	"context"
	"errors"
	"net/netip"
	"slices"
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
		return nil, s.refused(ctx, err, own.Session.User, "", own.Address, own.RequestID)
	}
	ok, err := s.check(ctx, a, own.Password)
	if err == nil && (!ok || a.pw.User != own.Session.User || a.pw.TemporaryUntil != nil) {
		err = ErrWrongPassword
	}
	if err != nil {
		return nil, s.refused(ctx, err, own.Session.User, a.reason, own.Address, own.RequestID)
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

// access is what everybody may do: each person, and each live token, whose own role and its owner's count together.
type access struct {
	people map[uuid.UUID]person
	tokens map[uuid.UUID]int // by the lower role, as its place in core.Roles
}

type person struct {
	role   int // its place in core.Roles
	active bool
	until  *time.Time // of a temporary password
}

func accessOf(ctx context.Context, tx *store.OrgTx) (access, error) {
	x := access{people: map[uuid.UUID]person{}, tokens: map[uuid.UUID]int{}}
	us, err := tx.Users(ctx)
	if err != nil {
		return x, err
	}
	until, err := tx.TemporaryPasswords(ctx)
	if err != nil {
		return x, err
	}
	for _, u := range us {
		p := person{role: slices.Index(core.Roles, u.Role), active: u.Active}
		if t, ok := until[u.ID]; ok {
			p.until = &t
		}
		x.people[u.ID] = p
	}
	ts, err := tx.Tokens(ctx)
	for _, v := range ts {
		if v.State == core.TokenLive {
			x.tokens[v.ID] = slices.Index(core.Roles, v.EffectiveRole)
		}
	}
	return x, err
}

// asks is the rule: whether what was done since before gives somebody access or more of it, or takes an administrator's away.
//
// Taking it away counts, since whoever repairs that gives it back: with a stolen session somebody could disable an administrator, or lower them,
// and wait. A temporary password is a new one for somebody else, while an own one is what its owner chose, at any time, beside this change.
func (now access) asks(before access) bool {
	admin := slices.Index(core.Roles, core.RoleAdmin)
	for id, p := range now.people {
		was, there := before.people[id]
		switch {
		case !there, p.role > was.role, p.active && !was.active:
			return true
		case p.until != nil && (was.until == nil || !was.until.Equal(*p.until)):
			return true
		case was.role == admin && (p.role != admin || was.active && !p.active):
			return true
		}
	}
	for id, role := range now.tokens {
		if was, there := before.tokens[id]; !there || role > was {
			return true
		}
	}
	return false
}

// changing is the one way to change users, service accounts and tokens: one at a time in the organisation, so that administrators who change
// each other don't end in a deadlock. The lock comes before all others.
//
// It holds the one rule of what needs the caller's own password: whatever gives somebody else access or more of it, or takes an administrator's
// away (ErrPasswordRequired). It compares what f has done with what there was, so no caller has to remember it, and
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
			before, err := accessOf(ctx, tx)
			if err != nil {
				return err
			}
			if err := f(ctx, tx); err != nil {
				return err
			}
			after, err := accessOf(ctx, tx)
			if err == nil && after.asks(before) {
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
