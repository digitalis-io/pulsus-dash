package auth

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"

	"github.com/digitalis-io/pulsus-dash/server/internal/core"
)

// Session is a live session and its user.
type Session struct {
	User              uuid.UUID
	Name, Email, Role string
}

// Principal is the user as a request's caller; its id is the user's.
func (s *Session) Principal() core.Principal {
	return core.Principal{ID: s.User.String(), Name: s.Name, Email: s.Email, Role: s.Role}
}

// Actor is the user as the author of a write.
func (s *Session) Actor() core.Actor {
	return core.Actor{Kind: core.ActorUser, ID: s.User, Name: s.Name}
}

// switchEvery is how often Watch reads the switch.
const switchEvery = time.Second

// On reports whether sign-in is required, as last read by Watch. It never waits. While the database doesn't answer
// it stays what it was, and never falls back to off.
func (s *Service) On() bool { return s.on.Load() }

// SawOn is told when the database has refused the local principal: sign-in is on, before Watch has read it. So this server doesn't
// answer that it is off to the page it has just turned away. Watch goes on reading.
func (s *Service) SawOn() { s.on.Store(true) }

// Watch reads the switch every second until ctx ends, so that a change holds here within 2 s. It doesn't wait for
// requests to ask: the first one after a quiet night would else go by yesterday's answer.
func (s *Service) Watch(ctx context.Context) {
	t := time.NewTicker(switchEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.readSwitch(ctx)
		}
	}
}

func (s *Service) readSwitch(ctx context.Context) {
	qctx, cancel := context.WithTimeout(ctx, dbTimeout)
	defer cancel()
	on, err := s.o.DB.SignInOn(qctx)
	if err != nil {
		if ctx.Err() == nil {
			s.warn(ctx, "sign_in_switch", err)
		}
		return
	}
	s.on.Store(on)
}

func (s *Service) warn(ctx context.Context, what string, err error) {
	s.o.Logger.WarnContext(ctx, what, "error", err.Error())
}

// Session returns the live session of a cookie, ErrNoSession, or ErrUnavailable when the database doesn't answer
// and hasn't confirmed the session in the last minute, or when too many ask at once.
func (s *Service) Session(ctx context.Context, t Token) (*Session, error) {
	if !t.ok {
		return nil, ErrNoSession
	}
	x, err := s.sessions.get(ctx, t.hash, nil)
	switch {
	case errors.Is(err, errUnknown):
		return nil, ErrNoSession
	case err != nil:
		return nil, ErrUnavailable
	}
	return &x.Session, nil
}

// knownSession is a session as remembered.
type knownSession struct {
	Session
	touch bool // its idle expiry should be moved
}

func (s *Service) lookSession(ctx context.Context, hash [32]byte) (knownSession, time.Time, bool, error) {
	row, err := s.o.DB.LookupSession(ctx, hash)
	if err != nil || row == nil || row.Org != s.o.Org {
		return knownSession{}, time.Time{}, false, err
	}
	return knownSession{Session{User: row.User, Name: row.Name, Email: row.Email, Role: row.Role}, row.TouchDue}, row.AbsoluteExpiry, true, nil
}

func (s *Service) touchSession(ctx context.Context, hash [32]byte, x knownSession) {
	if !x.touch {
		return
	}
	if err := s.o.DB.TouchSession(ctx, hash); err != nil {
		s.warn(ctx, "session_touch", err)
	}
}

// dropUser forgets every session and every token of a user who was changed here.
func (s *Service) dropUser(user uuid.UUID) {
	s.sessions.dropIf(func(x knownSession) bool { return x.User == user })
	s.dropTokensOf(user)
}
